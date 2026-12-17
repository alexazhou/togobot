"""#617：`overwrite_team_agents` 对 `allow_tools` / `allow_skills` 的三元语义。

背景（既有行为）：
- `agent.allow_tools = data.allow_tools` 是**无条件赋值** ⇒ 请求省略（None）就把成员原来的
  授权面清成 None（None 的运行时含义是「默认授权」，不是「无权限」）——悄悄放宽/改写了权限；
- 整个函数**没有一行**赋 `agent.allow_skills` ⇒ 请求带 `allow_skills` 也写不进去。

本单把 `allow_tools` / `allow_skills` 与 #616 的 `i18n` 统一成同一口径：
- 已有成员：`None`（未提供）⇒ **保留库里原值**；显式 list（含 `[]`）⇒ 按请求值生效；
- 新建成员：没有原值可保留 ⇒ `None` 即列默认（`None`）。

注意 `[]` 是**显式空集（不授权任何工具/技能）**，与省略必须区分开。
"""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from constants import DriverType, EmployStatus
from model.dbModel.gtAgent import GtAgent
from service.agentService import core


@pytest.fixture(autouse=True)
def _fixed_language(monkeypatch):
    """`GtAgent.display_name` 解析 i18n 需要语言配置；单测里钉死 zh-CN，不依赖环境配置。"""
    monkeypatch.setattr(core.configUtil, "get_language", lambda: "zh-CN")


@asynccontextmanager
async def _noop_atomic():
    yield


def _make_existing(
    agent_id: int,
    name: str,
    allow_tools: list[str] | None = None,
    allow_skills: list[str] | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=agent_id,
        team_id=1,
        name=name,
        role_template_id=21,
        model="",
        driver=DriverType.NATIVE,
        employ_status=EmployStatus.ON_BOARD,
        i18n={},
        allow_tools=allow_tools,
        allow_skills=allow_skills,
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


def _data(
    agent_id: int | None,
    name: str,
    allow_tools: list[str] | None = None,
    allow_skills: list[str] | None = None,
) -> GtAgent:
    """构造一条入参：不传 ⇒ 显式 `None`（与 save.json / modify.json 的「未提供」一致）。

    `i18n` 必须**显式**传 `None`：`GtAgent(i18n 不传)` 的列默认是 `{}`，那是「显式清空」(#616)。
    """
    return GtAgent(
        id=agent_id,
        team_id=1,
        name=name,
        role_template_id=21,
        model="",
        driver=DriverType.NATIVE,
        i18n=None,
        allow_tools=allow_tools,
        allow_skills=allow_skills,
    )


# ── allow_tools ──────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_update_without_allow_tools_keeps_existing_value(monkeypatch):
    """入参 `allow_tools is None`（未提供）⇒ 已有成员的授权面保持原值（修前会被清成 None）。"""
    alice = _make_existing(11, "alice", allow_tools=["Category:Read", "Category:Write"])
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice")])

    assert alice.allow_tools == ["Category:Read", "Category:Write"]


@pytest.mark.asyncio
async def test_update_with_explicit_allow_tools_applies_request_value(monkeypatch):
    """显式给 list ⇒ 按请求值生效（覆盖原值，不是合并）。"""
    alice = _make_existing(11, "alice", allow_tools=["Category:Read"])
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", allow_tools=["Category:Execute"])])

    assert alice.allow_tools == ["Category:Execute"]


@pytest.mark.asyncio
async def test_update_with_explicit_empty_allow_tools_does_not_clear_to_none(monkeypatch):
    """显式 `[]` 是「空集」而不是「未提供」：写进 `[]`，不能退化成 None（默认授权）。"""
    alice = _make_existing(11, "alice", allow_tools=["Category:Read"])
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", allow_tools=[])])

    assert alice.allow_tools == []


# ── allow_skills（修前整个函数根本没赋这个字段）──────────────────────────────

@pytest.mark.asyncio
async def test_update_with_explicit_allow_skills_writes_request_value(monkeypatch):
    """显式给 allow_skills ⇒ 必须真的写进去（修前这一句是空操作）。"""
    alice = _make_existing(11, "alice", allow_skills=["frontend-design"])
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", allow_skills=["skill-creator"])])

    assert alice.allow_skills == ["skill-creator"]


@pytest.mark.asyncio
async def test_update_without_allow_skills_keeps_existing_value(monkeypatch):
    """入参未提供 allow_skills ⇒ 既有成员原值不变（不能被顺手清成 None = 全部技能）。"""
    alice = _make_existing(11, "alice", allow_skills=["skill-creator"])
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice")])

    assert alice.allow_skills == ["skill-creator"]


@pytest.mark.asyncio
async def test_update_with_explicit_empty_allow_skills_writes_empty_list(monkeypatch):
    """显式 `[]` = 不授权任何技能，与省略（保留）不是一回事。"""
    alice = _make_existing(11, "alice", allow_skills=["skill-creator"])
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", allow_skills=[])])

    assert alice.allow_skills == []


# ── 新建成员 ─────────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_new_agent_without_allow_fields_defaults_to_none(monkeypatch):
    """新建成员没有原值可保留 ⇒ 未提供就是列默认 `None`（默认授权 / 全部技能）。"""
    save = AsyncMock()
    _mock_managers(monkeypatch, [], save)

    await core.overwrite_team_agents(1, [_data(None, "carol")])

    saved = save.await_args.args[1][0]
    assert saved.allow_tools is None
    assert saved.allow_skills is None


@pytest.mark.asyncio
async def test_new_agent_with_explicit_allow_fields_keeps_them(monkeypatch):
    """新建成员显式带 allow_* ⇒ 照写入（新建路径此前没有 allow_skills）。"""
    save = AsyncMock()
    _mock_managers(monkeypatch, [], save)

    await core.overwrite_team_agents(1, [
        _data(None, "carol", allow_tools=["Category:Read"], allow_skills=[]),
    ])

    saved = save.await_args.args[1][0]
    assert saved.allow_tools == ["Category:Read"]
    assert saved.allow_skills == []


# ── 与 i18n 的三元语义互不串味 ───────────────────────────────────────────────

@pytest.mark.asyncio
async def test_i18n_and_allow_fields_are_independent(monkeypatch):
    """#616 的 i18n 三元语义不受本单影响：i18n 省略仍保留、allow_* 显式仍生效（反之亦然）。"""
    alice = _make_existing(11, "alice", allow_tools=["Category:Read"], allow_skills=["skill-creator"])
    alice.i18n = {"display_name": {"zh-CN": "张三"}}
    _mock_managers(monkeypatch, [alice], AsyncMock())

    await core.overwrite_team_agents(1, [_data(11, "alice", allow_tools=["Category:Execute"])])

    assert alice.i18n == {"display_name": {"zh-CN": "张三"}}
    assert alice.allow_tools == ["Category:Execute"]
    assert alice.allow_skills == ["skill-creator"]
