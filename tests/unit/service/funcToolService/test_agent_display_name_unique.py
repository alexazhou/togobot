"""#612：工具面（`create_agent` / `update_agent`）也要挡 display name 同队重名。

为什么单独一组：`overwrite_team_agents`（`agents/save.json`、`team modify`、团队创建、
preset 导入）是「全量覆盖」语义 —— 入参就是最终在职集合，批内互相比即可。而工具面是
**单条 upsert**，入参不是全集，必须拿同队其它成员来比；两条路径共用同一个判重函数
（`agentService.core.duplicate_agent_display_names`），否则会出现「页面改不进去、
模型一句话就改进去」的口径裂缝。

钉住的点：
- 新建撞同队已有 display name ⇒ `success=False` + `error_code=duplicate_agent_display_name`
  且**不落库**（`batch_save_agents` 不被 await）；
- 更新（改名 / 改 i18n）撞名同样被挡；
- **同一 agent 自己不算撞名**（按 id PATCH 且给的是现值时不该自锁）；
- 只改 model 这类与显示名无关的 PATCH **不查重**（不多一次全量读）；
- 不撞名时照常成功（挡住「一律拒绝」的假实现）。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from constants import DriverType, EmployStatus
from model.dbModel.gtAgent import GtAgent
from service.funcToolService import tools
from service.roomService import ToolCallContext

TEAM_ID = 1


@pytest.fixture(autouse=True)
def _language_stub(monkeypatch):
    """`GtAgent.display_name` 走 `configUtil.get_language()`；单测固定 zh-CN。"""
    monkeypatch.setattr(tools.configUtil, "get_language", lambda: "zh-CN")
    yield


def _ctx() -> ToolCallContext:
    return ToolCallContext(agent_id=1, team_id=TEAM_ID, tool_name="t")


def _agent(
    agent_id: int | None,
    name: str,
    *,
    i18n: dict | None = None,
    model: str = "",
) -> GtAgent:
    return GtAgent(
        id=agent_id,
        team_id=TEAM_ID,
        name=name,
        role_template_id=21,
        model=model,
        driver=DriverType.NATIVE,
        employ_status=EmployStatus.ON_BOARD,
        i18n=i18n or {},
    )


def _patch_world(monkeypatch, existing_agent: GtAgent, peers: list[GtAgent]) -> dict:
    """把 `_upsert_agent` 的下游换成替身：`existing_agent` 是本次要改的那条（新建时 None），
    `peers` 是同队其它成员（`get_team_all_agents` 返回全集）。"""
    save = AsyncMock()
    monkeypatch.setattr(tools.gtAgentManager, "batch_save_agents", save)
    monkeypatch.setattr(
        tools.gtAgentManager,
        "get_team_all_agents",
        AsyncMock(return_value=[*peers, *([existing_agent] if existing_agent else [])]),
    )
    monkeypatch.setattr(
        tools.gtAgentManager,
        "get_agent_by_id",
        AsyncMock(return_value=existing_agent),
    )
    # `get_agent` 两次：先按名定位（→ existing，新建时 None），落库后回读（→ saved）。
    saved = existing_agent or _agent(99, "carol")
    monkeypatch.setattr(
        tools.gtAgentManager,
        "get_agent",
        AsyncMock(side_effect=[existing_agent, saved]),
    )
    monkeypatch.setattr(
        tools.gtAgentManager,
        "get_team_agents_by_names",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        tools.gtRoleTemplateManager,
        "get_role_template_by_name",
        AsyncMock(return_value=SimpleNamespace(id=21, name="worker")),
    )
    monkeypatch.setattr(
        tools.gtRoleTemplateManager,
        "get_role_template_by_id",
        AsyncMock(return_value=SimpleNamespace(id=21, name="worker")),
    )
    monkeypatch.setattr(
        tools.containerService,
        "delete_agent_containers_safely",
        AsyncMock(return_value=0),
    )
    return {"save": save}


@pytest.mark.asyncio
async def test_create_agent_rejects_display_name_collision(monkeypatch) -> None:
    """新建时 display name 与同队已有成员相同 ⇒ 拒绝且不落库。"""
    peer = _agent(12, "bob", i18n={"display_name": {"zh-CN": "张三"}})
    world = _patch_world(monkeypatch, None, [peer])

    result = await tools.create_agent(
        name="carol",
        role_template_name="worker",
        i18n={"display_name": {"zh-CN": "张三"}},
        _context=_ctx(),
    )

    assert result["success"] is False, result
    assert result["error_code"] == "duplicate_agent_display_name"
    assert "张三" in result["message"]
    world["save"].assert_not_awaited()


@pytest.mark.asyncio
async def test_create_agent_rejects_collision_with_peer_name_fallback(monkeypatch) -> None:
    """撞的判据要按 `GtAgent.display_name` 的**回退**口径：对端没设 i18n 时 display_name=name。"""
    peer = _agent(12, "bob")
    world = _patch_world(monkeypatch, None, [peer])

    result = await tools.create_agent(
        name="carol",
        role_template_name="worker",
        i18n={"display_name": {"zh-CN": "bob"}},
        _context=_ctx(),
    )

    assert result["success"] is False, result
    assert result["error_code"] == "duplicate_agent_display_name"
    world["save"].assert_not_awaited()


@pytest.mark.asyncio
async def test_update_agent_rejects_display_name_collision(monkeypatch) -> None:
    """更新路径（改 i18n.display_name）撞同队成员 ⇒ 拒绝且不落库。"""
    target = _agent(11, "alice")
    peer = _agent(12, "bob", i18n={"display_name": {"zh-CN": "张三"}})
    world = _patch_world(monkeypatch, target, [peer])

    result = await tools.update_agent(
        agent_id=11,
        i18n={"display_name": {"zh-CN": "张三"}},
        _context=_ctx(),
    )

    assert result["success"] is False, result
    assert result["error_code"] == "duplicate_agent_display_name"
    world["save"].assert_not_awaited()
    assert target.i18n == {}  # 内存对象也没被就地改脏


@pytest.mark.asyncio
async def test_update_agent_allows_keeping_its_own_display_name(monkeypatch) -> None:
    """同一 agent 自己不算撞名：把自己 i18n 设成现值应放行。"""
    target = _agent(11, "alice", i18n={"display_name": {"zh-CN": "张三"}})
    peer = _agent(12, "bob", i18n={"display_name": {"zh-CN": "李四"}})
    world = _patch_world(monkeypatch, target, [peer])

    result = await tools.update_agent(
        agent_id=11,
        i18n={"display_name": {"zh-CN": "张三"}},
        _context=_ctx(),
    )

    assert result["success"] is True, result
    world["save"].assert_awaited()


@pytest.mark.asyncio
async def test_update_agent_patch_without_display_name_change_does_not_query_peers(monkeypatch) -> None:
    """只改 model（与显示名无关）⇒ 不做查重（这一路完全不读同队全量）。"""
    # 造一个「同队里有两个同名 display」的存量世界：只改 model 不该被它拦住。
    target = _agent(11, "alice", i18n={"display_name": {"zh-CN": "张三"}})
    peer = _agent(12, "bob", i18n={"display_name": {"zh-CN": "张三"}})
    world = _patch_world(monkeypatch, target, [peer])

    result = await tools.update_agent(agent_id=11, model="gpt-4o", _context=_ctx())

    assert result["success"] is True, result
    world["save"].assert_awaited()
    assert target.model == "gpt-4o"


@pytest.mark.asyncio
async def test_create_agent_allows_distinct_display_name(monkeypatch) -> None:
    """不撞名时照常成功（把「一律拒绝」的恒假实现挡住）。"""
    peer = _agent(12, "bob", i18n={"display_name": {"zh-CN": "李四"}})
    _patch_world(monkeypatch, None, [peer])

    result = await tools.create_agent(
        name="carol",
        role_template_name="worker",
        i18n={"display_name": {"zh-CN": "张三"}},
        _context=_ctx(),
    )

    assert result["success"] is True, result


@pytest.mark.asyncio
async def test_create_agent_ignores_offboard_peer_display_name(monkeypatch) -> None:
    """判重只比在职成员：离职成员的显示名不占位（存量离职同名不再阻塞新建）。"""
    offboard = _agent(44, "首席工程师")
    offboard.employ_status = EmployStatus.OFF_BOARD
    current = _agent(46, "首席工程师")
    world = _patch_world(monkeypatch, None, [offboard, current])

    async def _get_team_all_agents(team_id, status=None):
        agents = [offboard, current]
        if status is not None:
            agents = [agent for agent in agents if agent.employ_status == status]
        return agents

    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", _get_team_all_agents)

    result = await tools.create_agent(
        name="开发工程师甲",
        role_template_name="worker",
        i18n={"display_name": {"zh-CN": "开发工程师甲"}},
        _context=_ctx(),
    )

    assert result["success"] is True, result
    world["save"].assert_awaited()


@pytest.mark.asyncio
async def test_create_agent_collision_reports_conflicting_agent(monkeypatch) -> None:
    """撞名时告知具体是哪个在职成员（name + id），不只是显示名列表。"""
    peer = _agent(12, "bob", i18n={"display_name": {"zh-CN": "张三"}})
    world = _patch_world(monkeypatch, None, [peer])

    result = await tools.create_agent(
        name="carol",
        role_template_name="worker",
        i18n={"display_name": {"zh-CN": "张三"}},
        _context=_ctx(),
    )

    assert result["success"] is False, result
    assert result["error_code"] == "duplicate_agent_display_name"
    assert "张三" in result["message"]
    assert "bob" in result["message"]
    assert "12" in result["message"]
    assert result["conflicts"] == [{"id": 12, "name": "bob", "display_name": "张三"}]
    world["save"].assert_not_awaited()
