"""#612 display name 同队唯一的单元测试（服务层 `overwrite_team_agents` + 纯函数 `duplicate_agent_display_names`）。

背景：#608 把新建控制房的房间名改成了 `gt_agent.display_name`，而 `display_name`
此前没有任何唯一性校验（只有 agent 的 `name` 有 `duplicate_agent_name`）。同队两个
agent 的 display name 相同 ⇒ 建控制房时 `create_room` 抛 `room_exists`，该 agent
建不出控制房、私聊/supervise 直接报错。

这里钉三件事：
1. **口径等于 `GtAgent.display_name`**（i18n 解析 + 缺省回退 name），不另写一套解析；
2. 撞名**在任何写入之前**被拒（`batch_save_agents` 不被 await，内存对象不被改写）；
3. 存量行为 `duplicate_agent_name` 一字不改（两个检查并存，不互相顶替）。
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
    """`GtAgent.display_name` 走 `configUtil.get_language()`；单测里不加载 AppConfig，
    直接把当前语言钉成 zh-CN（与 i18nUtil.DEFAULT_LANG 一致），口径不受环境影响。"""
    monkeypatch.setattr(core.configUtil, "get_language", lambda: "zh-CN")


@asynccontextmanager
async def _noop_atomic():
    yield


def _make_agent(agent_id: int, name: str, i18n: dict | None = None) -> SimpleNamespace:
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
    )


def _mock_managers(monkeypatch, team, agents, save_agents):
    async def _get_team(_team_id: int):
        return team

    async def _get_agents(_team_id: int, status=None):
        return agents

    monkeypatch.setattr(core.gtTeamManager, "get_team_by_id", _get_team)
    monkeypatch.setattr(core.gtAgentManager, "get_team_all_agents", _get_agents)
    monkeypatch.setattr(core.gtAgentManager, "batch_save_agents", save_agents)
    monkeypatch.setattr(core.gtAgentManager, "batch_update_agent_status", AsyncMock())
    monkeypatch.setattr(core, "atomic", _noop_atomic)


def _team():
    return SimpleNamespace(id=1, name="demo", config={}, enabled=False)


def _payload(agent_id: int, name: str, i18n: dict | None = None) -> GtAgent:
    return GtAgent(
        id=agent_id,
        team_id=1,
        name=name,
        role_template_id=21,
        model="",
        driver=DriverType.NATIVE,
        i18n=i18n or {},
    )


# ── 纯函数口径 ──────────────────────────────────────────────────────────────

def test_duplicate_display_names_flags_i18n_collision():
    """两个 agent 的 i18n.display_name 取到同一个值时算撞名。"""
    i18n = {"display_name": {"zh-CN": "张三"}}
    agents = [_payload(1, "alice", i18n), _payload(2, "bob", i18n)]

    assert core.duplicate_agent_display_names(agents) == ["张三"]


def test_duplicate_display_names_uses_name_fallback_when_i18n_missing():
    """口径的「缺省回退 name」这一半：i18n 没设 display_name 时按 name 比。"""
    # bob 没设 i18n → display_name 回退成 "bob"；alice 显式把 display_name 设成 "bob"。
    agents = [
        _payload(1, "alice", {"display_name": {"zh-CN": "bob"}}),
        _payload(2, "bob"),
    ]

    assert core.duplicate_agent_display_names(agents) == ["bob"]


def test_duplicate_display_names_matches_model_property():
    """校验口径必须**等于** `GtAgent.display_name`（不另写解析），否则「校验过但建控制房仍撞名」。"""
    agents = [
        _payload(None, "alice", {"display_name": {"zh-CN": "张三"}}),
        _payload(None, "bob", {"display_name": {"zh-CN": "李四"}}),
        _payload(None, "carol"),
    ]

    assert core.duplicate_agent_display_names(agents) == []
    assert [agent.display_name for agent in agents] == ["张三", "李四", "carol"]


def test_duplicate_display_names_empty_when_all_distinct():
    """不撞名时返回空列表（避免恒真：这条把「总是报撞名」的实现挡住）。"""
    agents = [_payload(1, "alice"), _payload(2, "bob")]

    assert core.duplicate_agent_display_names(agents) == []


# ── 服务层写入口 ─────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_overwrite_rejects_duplicate_display_names_without_saving(monkeypatch):
    """撞 display name ⇒ 抛 `duplicate_agent_display_name`，且**不落库**。"""
    alice = _make_agent(11, "alice")
    bob = _make_agent(12, "bob")
    save_agents = AsyncMock()
    _mock_managers(monkeypatch, _team(), [alice, bob], save_agents)

    same = {"display_name": {"zh-CN": "张三"}}
    payload = [_payload(11, "alice", same), _payload(12, "bob", same)]

    with pytest.raises(TogoException) as excinfo:
        await core.overwrite_team_agents(1, payload)

    assert excinfo.value.error_code == "duplicate_agent_display_name"
    assert "张三" in excinfo.value.error_message
    save_agents.assert_not_awaited()
    assert alice.i18n == {} and bob.i18n == {}


@pytest.mark.asyncio
async def test_overwrite_rejects_display_name_collision_across_new_agents(monkeypatch):
    """新建分支同样被挡（入参里两个新成员撞 display name）。"""
    save_agents = AsyncMock()
    _mock_managers(monkeypatch, _team(), [], save_agents)

    payload = [
        _payload(None, "alice", {"display_name": {"zh-CN": "张三"}}),
        _payload(None, "bob", {"display_name": {"zh-CN": "张三"}}),
    ]

    with pytest.raises(TogoException) as excinfo:
        await core.overwrite_team_agents(1, payload)

    assert excinfo.value.error_code == "duplicate_agent_display_name"
    save_agents.assert_not_awaited()


@pytest.mark.asyncio
async def test_overwrite_rejects_rename_colliding_with_existing_display_name(monkeypatch):
    """更新路径：把 alice 改名成 bob 的 display name ⇒ 被挡。"""
    alice = _make_agent(11, "alice")
    bob = _make_agent(12, "bob", {"display_name": {"zh-CN": "李四"}})
    save_agents = AsyncMock()
    _mock_managers(monkeypatch, _team(), [alice, bob], save_agents)

    payload = [
        _payload(11, "alice", {"display_name": {"zh-CN": "李四"}}),
        _payload(12, "bob", {"display_name": {"zh-CN": "李四"}}),
    ]

    with pytest.raises(TogoException) as excinfo:
        await core.overwrite_team_agents(1, payload)

    assert excinfo.value.error_code == "duplicate_agent_display_name"
    assert save_agents.await_count == 0
    assert bob.i18n["display_name"]["zh-CN"] == "李四"  # 原值未被改写


@pytest.mark.asyncio
async def test_overwrite_allows_distinct_display_names(monkeypatch):
    """不撞名时正常落库（把「一律拒绝」的恒假实现挡住）。"""
    alice = _make_agent(11, "alice")
    bob = _make_agent(12, "bob")
    save_agents = AsyncMock()
    _mock_managers(monkeypatch, _team(), [alice, bob], save_agents)
    monkeypatch.setattr(core, "switch_agent_to_host", AsyncMock(return_value=True))
    monkeypatch.setattr(core.containerService, "delete_agent_containers_safely", AsyncMock(return_value=0))
    monkeypatch.setattr(core.workspaceUtil, "rename_agent_workdirs", lambda *a, **k: [])

    payload = [
        _payload(11, "alice", {"display_name": {"zh-CN": "张三"}}),
        _payload(12, "bob", {"display_name": {"zh-CN": "李四"}}),
    ]

    await core.overwrite_team_agents(1, payload)

    save_agents.assert_awaited_once()
    assert alice.i18n == {"display_name": {"zh-CN": "张三"}}


@pytest.mark.asyncio
async def test_duplicate_name_check_still_reports_duplicate_agent_name(monkeypatch):
    """存量检查未被顶替：两个 agent 同名（且无 i18n）仍报 `duplicate_agent_name`。

    这条防的是「把 name 检查改写成 display name 检查」——两者都在，报错码各自保持。
    """
    save_agents = AsyncMock()
    _mock_managers(monkeypatch, _team(), [], save_agents)

    payload = [_payload(None, "alice"), _payload(None, "alice")]

    with pytest.raises(TogoException) as excinfo:
        await core.overwrite_team_agents(1, payload)

    assert excinfo.value.error_code == "duplicate_agent_name"
    save_agents.assert_not_awaited()
