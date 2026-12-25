"""#732：角色模板删除逻辑下沉到 `roleTemplateService`（B 方案）——服务层单测。

**为什么不用数据库**：下沉的收益之一就是「业务规则脱离 ORM 可测」。这里把 DAL 的
三个入口全部换成桩（`get_role_template_by_name` / `get_agents_by_role_template` /
`delete_role_template`），因此：

- 既钉住四条业务规则（不存在 / SYSTEM / 被引用 / 可删）的返回体逐字段不变；
- 又钉住规则的**执行顺序**（SYSTEM 校验必须早于引用校验：两者都命中时对外该说
  「不允许删除」，而不是「正在被使用」）；
- 还钉住「哪条 DAL 调用没被发出去」（被引用时绝不执行删除）。
"""

from __future__ import annotations

import inspect
from types import SimpleNamespace

import pytest

import toolResult
from constants import RoleTemplateType
from dal.db import gtAgentManager, gtRoleTemplateManager
from service import roleTemplateService


class _DALStub:
    """替换三条 DAL 入口并记录调用序列（调用面即规则的执行顺序证据）。

    生效原理：`roleTemplateService` 每次调用都走 `gtAgentManager.X` /
    `gtRoleTemplateManager.X` 的属性查找，所以替换管理器模块上的同名属性就够了，
    不需要在 service 模块里再打补丁。
    """

    def __init__(self, *, template=None, agents=None, deleted: bool = True):
        self.template = template
        self.agents = list(agents or [])
        self.deleted = deleted
        self.calls: list[tuple] = []

    def install(self, monkeypatch) -> "_DALStub":
        async def get_role_template_by_name(template_name: str):
            self.calls.append(("get_role_template_by_name", template_name))
            return self.template

        async def get_agents_by_role_template(role_template_id: int):
            self.calls.append(("get_agents_by_role_template", role_template_id))
            return self.agents

        async def delete_role_template(template_id: int):
            self.calls.append(("delete_role_template", template_id))
            return self.deleted

        monkeypatch.setattr(gtRoleTemplateManager, "get_role_template_by_name", get_role_template_by_name)
        monkeypatch.setattr(gtAgentManager, "get_agents_by_role_template", get_agents_by_role_template)
        monkeypatch.setattr(gtRoleTemplateManager, "delete_role_template", delete_role_template)
        return self

    @property
    def call_names(self) -> list[str]:
        return [name for name, _ in self.calls]


def _template(template_id: int = 649, name: str = "X", type_: RoleTemplateType = RoleTemplateType.USER):
    return SimpleNamespace(id=template_id, name=name, type=type_)


def _agent(name: str, team_id: int):
    return SimpleNamespace(name=name, team_id=team_id)


async def test_missing_template_returns_not_found_and_stops(monkeypatch) -> None:
    """模板不存在 → NOT_FOUND，且不再查引用、不删。"""
    dal = _DALStub(template=None).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("ghost")

    assert result == {
        "success": False,
        "message": "未找到角色模板: ghost",
        "error_code": toolResult.NOT_FOUND,
    }, result
    assert dal.call_names == ["get_role_template_by_name"]


async def test_name_is_stripped_for_lookup_but_reported_verbatim(monkeypatch) -> None:
    """查库用 `.strip()` 后的名字，NOT_FOUND 文案仍回显入参原文（沿用下沉前口径）。"""
    dal = _DALStub(template=None).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("  ghost  ")

    assert dal.calls == [("get_role_template_by_name", "ghost")], dal.calls
    assert result["message"] == "未找到角色模板:   ghost  ", result


async def test_system_template_rejected_before_reference_check(monkeypatch) -> None:
    """SYSTEM 模板 → 拒绝，且**先于**引用校验：即使被引用，也不去查引用者。"""
    dal = _DALStub(
        template=_template(1, "built_in", RoleTemplateType.SYSTEM),
        agents=[_agent("alice", 1)],  # 故意给引用者：若顺序反了，文案会变成「正在被使用」
    ).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("built_in")

    assert result == {
        "success": False,
        "message": "SYSTEM 角色模板 built_in 不允许通过工具删除。",
        "error_code": toolResult.PERMISSION_DENIED,
    }, result
    assert dal.call_names == ["get_role_template_by_name"], dal.calls


async def test_referenced_template_rejected_with_referencers(monkeypatch) -> None:
    """被引用 → 拒绝并列出全部引用者（顺序沿用 DAL 返回），且**不执行删除**。"""
    dal = _DALStub(
        template=_template(649, "in_use"),
        agents=[_agent("alice", 1), _agent("bob", 2)],
    ).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("in_use")

    assert result == {
        "success": False,
        "message": "角色模板 in_use 正在被以下 Agent 使用，无法删除: alice, bob",
        "agents": [{"name": "alice", "team_id": 1}, {"name": "bob", "team_id": 2}],
    }, result
    assert "error_code" not in result, "被引用拒绝历来不带 error_code（对外结构兼容）"
    assert dal.call_names == ["get_role_template_by_name", "get_agents_by_role_template"], dal.calls


async def test_unreferenced_user_template_is_deleted(monkeypatch) -> None:
    """未被引用的 USER 模板 → 成功删除，返回体字段与下沉前完全一致。"""
    dal = _DALStub(template=_template(649, "deletable"), agents=[]).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("deletable")

    assert result == {
        "success": True,
        "message": "已删除角色模板 deletable。",
        "role_template": {"id": 649, "name": "deletable"},
    }, result
    assert dal.calls == [
        ("get_role_template_by_name", "deletable"),
        ("get_agents_by_role_template", 649),
        ("delete_role_template", 649),
    ], dal.calls


async def test_success_result_keys_are_exactly_the_legacy_contract(monkeypatch) -> None:
    """成功返回体的键集合 = 历史契约（`success` / `message` / `role_template` 三键，不多不少）。"""
    _DALStub(template=_template(7, "x"), agents=[]).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("x")

    assert set(result) == {"success", "message", "role_template"}, sorted(result)


def test_service_module_has_no_orm_query_of_its_own() -> None:
    """服务层不自己查 ORM：引用查询只经 `gtAgentManager.get_agents_by_role_template`。"""
    source = inspect.getsource(roleTemplateService)

    assert "GtAgent.select()" not in source
    assert "gtAgentManager.get_agents_by_role_template(" in source
    assert "gtRoleTemplateManager.delete_role_template(" in source


@pytest.mark.parametrize("role_type", [RoleTemplateType.USER, RoleTemplateType.SYSTEM])
async def test_every_template_type_is_classified(monkeypatch, role_type) -> None:
    """两种模板类型都被显式分流（不留「既非 USER 也非 SYSTEM 就误删」的缺口）。"""
    _DALStub(template=_template(11, "t", role_type), agents=[]).install(monkeypatch)

    result = await roleTemplateService.delete_role_template_by_name("t")

    assert result["success"] is (role_type is RoleTemplateType.USER), result
