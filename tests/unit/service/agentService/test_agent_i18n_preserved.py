"""#616：`overwrite_team_agents` 的 i18n 三元语义 + 与 #612 display name 校验的联动。

背景（实跑复现）：`PUT /teams/<id>/agents/save.json` 的请求模型 `AgentSaveItem` 没有
`i18n` 字段，控制器构造 `GtAgent(...)` 时未传 i18n ⇒ 默认 `{}`，`overwrite_team_agents`
里 `agent.i18n = data.i18n or {}` 把它写回空 ⇒ **团队所有成员的 i18n（含 display_name）
在页面保存成员列表后被清空**。

本单把 `i18n is None` 定义成「未提供 ⇒ 保留原值」（`{}` 仍是「显式清空」，保持可表达）：
- 已有成员：`None` ⇒ 保持原值；显式 dict（含 `{}`）⇒ 按请求值生效；
- 新建成员：`None` ⇒ `{}`（没有原值可保留）；
- #612 的 display name 唯一校验必须比**有效值**（`None` 时取库里 existing 的 i18n），
  否则会「假拒」（入参按 name 比、与实际保留值不符）与「漏拒」（新建 name 撞既有保留的
  display_name 看不出来）。
"""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from constants import DriverType, EmployStatus
from exception import TogoException
from model.dbModel.gtAgent import GtAgent
from service.agentService import core


@pytest.fixture(autouse=True)
def _fixed_language(monkeypatch):
    monkeypatch.setattr(core.configUtil, "get_language", lambda: "zh-CN")


@asynccontextmanager
async def _noop_atomic():
    yield


def _make_existing(agent_id: int, name: str, i18n: dict | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        id=agent_id,
        team_id=1,
        name=name,
        role_template_id=21,
        model="",
        driver=DriverType.NATIVE,
        employ_status=EmployStatus.ON_BOARD,
        i18n=i18n or {},
        allow_tools=None,
        employee_number=agent_id,
    )


def _mock_managers(monkeypatch, agents, save_agents):
    team = SimpleNamespace(id=1, name="demo", config={}, enabled=False)
    monkeypatch.setattr(core.gtTeamManager, "get_team_by_id", AsyncMock(return_value=team))
    monkeypatch.setattr(core.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=agents))
    monkeypatch.setattr(core.gtAgentManager, "batch_save_agents", save_agents)
    monkeypatch.setattr(core.gtAgentManager, "batch_update_agent_status", AsyncMock())
    monkeypatch.setattr(core, "atomic", _noop_atomic)
    monkeypatch.setattr(core, "switch_agent_to_host", AsyncMock(return_value=True))
    monkeypatch.setattr(core.containerService, "delete_agent_containers_safely", AsyncMock(return_value=0))
    monkeypatch.setattr(core.workspaceUtil, "rename_agent_workdirs", lambda *a, **k: [])
    monkeypatch.setattr(core.workspaceUtil, "remove_agent_workdirs", lambda *a, **k: None)


def _data(agent_id: int | None, name: str, i18n: dict | None = None) -> GtAgent:
    """构造一条入参：不传 `i18n` ⇒ 显式 `i18n=None`（与 save.json 的新口径「未提供」一致）。"""
    return GtAgent(
        id=agent_id,
        team_id=1,
        name=name,
        role_template_id=21,
        model="",
        driver=DriverType.NATIVE,
        i18n=i18n,
    )


@pytest.mark.asyncio
async def test_update_without_i18n_keeps_existing_value(monkeypatch):
    """入参 `i18n is None`（未提供）⇒ 已有成员的原 i18n 保持不变。"""
    alice = _make_existing(11, "alice", {"display_name": {"zh-CN": "张三"}})
    save = AsyncMock()
    _mock_managers(monkeypatch, [alice], save)

    await core.overwrite_team_agents(1, [_data(11, "alice")])

    save.assert_awaited_once()
    assert alice.i18n == {"display_name": {"zh-CN": "张三"}}


@pytest.mark.asyncio
async def test_update_with_explicit_i18n_applies_request_value(monkeypatch):
    """显式给 dict ⇒ 按请求值生效。"""
    alice = _make_existing(11, "alice", {"display_name": {"zh-CN": "张三"}})
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", {"display_name": {"zh-CN": "李四"}})])

    assert alice.i18n == {"display_name": {"zh-CN": "李四"}}


@pytest.mark.asyncio
async def test_update_with_explicit_empty_i18n_clears(monkeypatch):
    """显式 `{}` 仍是「清空」——三元语义的另一半，别把空 dict 也当「未提供」。"""
    alice = _make_existing(11, "alice", {"display_name": {"zh-CN": "张三"}})
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", {})])

    assert alice.i18n == {}


@pytest.mark.asyncio
async def test_new_agent_without_i18n_defaults_to_empty(monkeypatch):
    """新建成员没有原值可保留 ⇒ 未提供就是 `{}`。"""
    save = AsyncMock()
    _mock_managers(monkeypatch, [], save)

    await core.overwrite_team_agents(1, [_data(None, "carol")])

    saved = save.await_args.args[1][0]
    assert saved.i18n == {}


# ── 与 #612 的联动：display name 校验必须比「有效值」 ────────────────────────

@pytest.mark.asyncio
async def test_display_name_check_sees_preserved_i18n_and_rejects_new_name_collision(monkeypatch):
    """漏拒的堵法：alice 保留 display_name「张三」，新建成员 name 直接叫「张三」⇒ 必须拒。

    若校验仍拿入参字面值（i18n 为 None ⇒ 回退 name = alice），这条会漏过去，写库后
    同队两条 display_name 都是「张三」。
    """
    alice = _make_existing(11, "alice", {"display_name": {"zh-CN": "张三"}})
    save = AsyncMock()
    _mock_managers(monkeypatch, [alice], save)

    with pytest.raises(TogoException) as excinfo:
        await core.overwrite_team_agents(1, [_data(11, "alice"), _data(None, "张三")])

    assert excinfo.value.error_code == "duplicate_agent_display_name"
    save.assert_not_awaited()


@pytest.mark.asyncio
async def test_display_name_check_does_not_false_reject_when_i18n_preserved(monkeypatch):
    """假拒的堵法：alice 未带 i18n（保留「张三」），bob 显式把 display_name 设成「alice」。

    有效值 = 「张三」「alice」→ 不撞，应当通过；若校验拿入参字面值（alice 的 i18n 为 None
    ⇒ 回退 name ⇒「alice」）比，就会和 bob 的「alice」假撞而拒绝。
    """
    alice = _make_existing(11, "alice", {"display_name": {"zh-CN": "张三"}})
    bob = _make_existing(12, "bob", {})
    save = AsyncMock()
    _mock_managers(monkeypatch, [alice, bob], save)

    await core.overwrite_team_agents(1, [
        _data(11, "alice"),
        _data(12, "bob", {"display_name": {"zh-CN": "alice"}}),
    ])

    save.assert_awaited_once()
    assert alice.i18n == {"display_name": {"zh-CN": "张三"}}
    assert bob.i18n == {"display_name": {"zh-CN": "alice"}}


@pytest.mark.asyncio
async def test_612_explicit_duplicate_display_names_still_rejected(monkeypatch):
    """#612 的正面判据不受本单影响：两条显式 i18n 撞成同名 ⇒ 仍拒。"""
    alice = _make_existing(11, "alice", {})
    bob = _make_existing(12, "bob", {})
    save = AsyncMock()
    _mock_managers(monkeypatch, [alice, bob], save)

    same = {"display_name": {"zh-CN": "张三"}}
    with pytest.raises(TogoException) as excinfo:
        await core.overwrite_team_agents(1, [
            _data(11, "alice", same),
            _data(12, "bob", same),
        ])

    assert excinfo.value.error_code == "duplicate_agent_display_name"
    save.assert_not_awaited()
