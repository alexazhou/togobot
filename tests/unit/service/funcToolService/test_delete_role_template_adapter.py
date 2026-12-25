"""#732：`tools.delete_role_template` 退化为薄适配器 + 「工具层不再直查 ORM」的结构保护。

行为面在 `tests/integration/test_funcToolService/test_role_template_tools.py` 与
`tests/unit/service/test_role_template_service_delete.py` 里已各钉一遍；本文件钉的是
**分层结构**本身——这类东西没有运行期症状，只能靠源码/调用面断言咬住。

背景：下沉前工具层直接写 `GtAgent.select().where(GtAgent.role_template_id == ...)`，
将来 Agent↔角色模板的关系一变（改多对多、加历史表），这条查询最容易漏改。
"""

from __future__ import annotations

import inspect

from dal.db import gtAgentManager
from service import roleTemplateService
from service.funcToolService import tools
from service.funcToolService.tools import delete_role_template


async def test_tool_is_a_thin_adapter_that_forwards_name_untouched(monkeypatch) -> None:
    """工具层只转发：入参原样交给 service，service 的返回体**同一对象**直接返回。

    「不改写入参」是刻意的：归一化（`.strip()`）只该有一处实现，放在 service 里；
    工具层若再 strip 一遍，两层各一套口径，将来很容易一边改一边忘。
    """
    seen: list[str] = []
    sentinel = {
        "success": True,
        "message": "已删除角色模板 X。",
        "role_template": {"id": 1, "name": "X"},
    }

    async def fake_delete(role_name: str):
        seen.append(role_name)
        return sentinel

    monkeypatch.setattr(roleTemplateService, "delete_role_template_by_name", fake_delete)

    result = await delete_role_template("  X  ")

    assert result is sentinel, "工具层不得二次加工返回体（字段/文案都要与 service 逐字一致）"
    assert seen == ["  X  "], seen


def test_tool_body_has_no_orm_query_left() -> None:
    """`delete_role_template` 函数体里不再出现 ORM 查询，只出现 service 调用。"""
    source = inspect.getsource(delete_role_template)

    assert "roleTemplateService.delete_role_template_by_name(" in source, "工具层必须委托给 service"
    for forbidden in ("GtAgent", ".select(", ".where(", "gtRoleTemplateManager", "aio_execute"):
        assert forbidden not in source, f"工具层仍出现 `{forbidden}`：业务/数据访问没下沉干净"


def test_tools_module_never_queries_agents_by_role_template() -> None:
    """整个 `tools.py` 里都不该再按 `role_template_id` 直接查 `GtAgent`（唯一出口在 DAL）。"""
    source = inspect.getsource(tools)

    assert "GtAgent.select()" not in source
    assert "role_template_id ==" not in source


def test_reference_rule_text_lives_only_in_the_service() -> None:
    """「正在被使用，无法删除」这条业务规则文案只有 service 一份实现（不再在工具层重写）。"""
    rule_text = "正在被以下 Agent 使用，无法删除"

    assert rule_text not in inspect.getsource(tools)
    assert rule_text in inspect.getsource(roleTemplateService)


def test_dal_owns_the_reference_query() -> None:
    """引用查询的唯一实现在 DAL：`gtAgentManager.get_agents_by_role_template`。"""
    source = inspect.getsource(gtAgentManager.get_agents_by_role_template)

    assert "GtAgent.role_template_id ==" in source
    assert "order_by(GtAgent.team_id, GtAgent.name)" in source, "引用者顺序决定提示文案，需固定"
    # 不看在职/离岗：一旦有人给它加上 employ_status 过滤条件，离岗 Agent 的孤儿引用就漏了。
    assert "employ_status ==" not in source
