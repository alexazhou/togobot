"""离职（OFF_BOARD）Agent 轮次跳过、遗留调度任务清理与看板事件过滤的单元测试。"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from constants import (
    EmployStatus,
    RoomState,
    RoomType,
    ScheduleJobType,
    SpecialAgent,
    TaskStatus,
)
from service import schedulerService
from service.agentService import core as agent_core
from service.roomService import chatRoom as chat_room_mod
from service.roomService import roomScheduler as rs_mod
from service.roomService.chatRoom import ChatRoom

OP = int(SpecialAgent.OPERATOR.value)


def _fake_gt_room(agent_ids: list[int], room_type: RoomType = RoomType.PRIVATE) -> MagicMock:
    room = MagicMock()
    room.id = 13
    room.name = "私聊测试房"
    room.agent_ids = list(agent_ids)
    room.type = room_type
    room.max_rounds = None
    return room


def _make_agent_stub(agent_id: int, status: EmployStatus) -> SimpleNamespace:
    return SimpleNamespace(id=agent_id, name=f"agent{agent_id}", display_name=f"Agent{agent_id}", employ_status=status)


def _make_room(agent_ids: list[int], speaker_index: int | None, room_type: RoomType = RoomType.PRIVATE) -> ChatRoom:
    room = ChatRoom(team=MagicMock(name="team1"), room=_fake_gt_room(agent_ids, room_type))
    room._runtime_state_ready = True
    room._store._messages = [SimpleNamespace(seq=0, sender_id=int(SpecialAgent.SYSTEM.value))]  # 非空历史，走 activate() 分支
    room._store.get_read_index = MagicMock(return_value={})
    room.rebuild_state_from_history(speaker_index)
    return room


@pytest.mark.asyncio
async def test_activate_scheduling_skips_offboard_member() -> None:
    """激活时 turn_pos 指向 OFF_BOARD 成员：自动跳过到下一个在职成员。"""
    agents_map = {
        1: _make_agent_stub(1, EmployStatus.ON_BOARD),
        18: _make_agent_stub(18, EmployStatus.OFF_BOARD),
    }
    room = _make_room([1, 18], speaker_index=1, room_type=RoomType.PRIVATE)

    with (
        patch.object(rs_mod, "gtAgentManager") as rs_agent_mgr,
        patch.object(rs_mod, "messageBus"),
        patch.object(rs_mod, "configUtil") as rs_cfg,
        patch.object(chat_room_mod, "configUtil") as cr_cfg,
    ):
        rs_agent_mgr.get_agent_by_id = AsyncMock(side_effect=lambda aid: agents_map.get(aid))
        rs_agent_mgr.get_agent_name = MagicMock(side_effect=lambda aid: f"agent{aid}")
        rs_cfg.get_app_config.return_value.setting.default_room_max_rounds = 10
        cr_cfg.get_app_config.return_value.setting.default_room_max_rounds = 10

        activated = await room.activate_scheduling()

    assert activated is True
    assert room.state == RoomState.SCHEDULING
    assert room._scheduler.current_speaker_index == 0
    assert room.get_current_turn_agent_id() == 1


@pytest.mark.asyncio
async def test_activate_scheduling_control_room_with_offboard_ai_falls_back_to_idle() -> None:
    """控制房 [-1, 18] 中唯一 AI 已 OFF_BOARD：平滑进入 IDLE。"""
    agents_map = {
        OP: _make_agent_stub(OP, EmployStatus.ON_BOARD),
        18: _make_agent_stub(18, EmployStatus.OFF_BOARD),
    }
    room = _make_room([OP, 18], speaker_index=1, room_type=RoomType.PRIVATE)

    with (
        patch.object(rs_mod, "gtAgentManager") as rs_agent_mgr,
        patch.object(rs_mod, "messageBus"),
        patch.object(rs_mod, "configUtil") as rs_cfg,
        patch.object(chat_room_mod, "configUtil") as cr_cfg,
    ):
        rs_agent_mgr.get_agent_by_id = AsyncMock(side_effect=lambda aid: agents_map.get(aid))
        rs_agent_mgr.get_agent_name = MagicMock(side_effect=lambda aid: f"agent{aid}")
        rs_cfg.get_app_config.return_value.setting.default_room_max_rounds = 10
        cr_cfg.get_app_config.return_value.setting.default_room_max_rounds = 10

        await room.activate_scheduling()

    assert room.state == RoomState.IDLE
    assert room._scheduler.current_speaker_index is None


@pytest.mark.asyncio
async def test_should_skip_does_not_swallow_missing_agent_id() -> None:
    """Fail-fast：库里不存在的非法 agent_id（get_agent_by_id 返回 None）不得被跳过。"""
    room = _make_room([999, 1], speaker_index=0, room_type=RoomType.GROUP)

    with (
        patch.object(rs_mod, "gtAgentManager") as rs_agent_mgr,
        patch.object(rs_mod, "messageBus"),
        patch.object(rs_mod, "configUtil") as rs_cfg,
    ):
        rs_agent_mgr.get_agent_by_id = AsyncMock(return_value=None)
        rs_cfg.get_app_config.return_value.setting.default_room_max_rounds = 10

        await room._scheduler.activate()

    assert room.state == RoomState.SCHEDULING
    assert room.get_current_turn_agent_id() == 999


@pytest.mark.asyncio
async def test_overwrite_employ_status_cancels_offboard_unfinished_jobs() -> None:
    """同步团队在职状态时，对所有 OFF_BOARD 成员取消未完成调度任务。"""
    all_agents = [
        _make_agent_stub(1, EmployStatus.ON_BOARD),
        _make_agent_stub(18, EmployStatus.ON_BOARD),
        _make_agent_stub(19, EmployStatus.OFF_BOARD),
    ]

    with (
        patch.object(agent_core, "gtAgentManager") as agent_mgr,
        patch.object(agent_core.scheduleJobService, "transition_agent_jobs_status", AsyncMock(return_value=2)) as mock_cancel,
    ):
        agent_mgr.get_team_all_agents = AsyncMock(return_value=all_agents)
        agent_mgr.batch_update_agent_status = AsyncMock()

        on_count, off_count = await agent_core.overwrite_team_agent_employ_status(1, [1])

    assert (on_count, off_count) == (1, 2)
    mock_cancel.assert_awaited_once_with(
        [18, 19],
        agent_core.scheduleJobService.UNFINISHED_JOB_STATUSES,
        agent_core.ScheduleJobStatus.CANCELLED,
        error_message="agent off-boarded",
    )


@pytest.mark.asyncio
async def test_schedule_for_task_change_skips_offboard_owner() -> None:
    """看板任务变更时，持棒人已 OFF_BOARD 则精确跳过，不创建调度任务。"""
    task = SimpleNamespace(id=101, status=TaskStatus.TODO, current_owner_id=18)

    with (
        patch.object(schedulerService, "gtAgentManager") as agent_mgr,
        patch.object(schedulerService, "ensure_job", new=AsyncMock()) as mock_ensure_job,
    ):
        agent_mgr.get_agent_by_id = AsyncMock(return_value=_make_agent_stub(18, EmployStatus.OFF_BOARD))

        await schedulerService._schedule_for_task_change(
            task,
            SimpleNamespace(id=1, actor_id=1, action_type=None, from_status=None, to_status=None, content="请看一下"),
        )

    mock_ensure_job.assert_not_awaited()


@pytest.mark.asyncio
async def test_schedule_for_task_change_still_dispatches_onboard_owner() -> None:
    """Fail-fast：在职持棒人仍正常调用 ensure_job（若未加载将由 get_agent 报错）。"""
    task = SimpleNamespace(id=102, status=TaskStatus.TODO, current_owner_id=1)

    with (
        patch.object(schedulerService, "gtAgentManager") as agent_mgr,
        patch.object(schedulerService, "ensure_job", new=AsyncMock()) as mock_ensure_job,
    ):
        agent_mgr.get_agent_by_id = AsyncMock(return_value=_make_agent_stub(1, EmployStatus.ON_BOARD))

        await schedulerService._schedule_for_task_change(
            task,
            SimpleNamespace(id=2, actor_id=2, action_type=None, from_status=None, to_status=None, content="请看一下"),
        )

    mock_ensure_job.assert_awaited_once()
    args = mock_ensure_job.call_args.args
    assert args[0] == 1
    assert args[1] == ScheduleJobType.TODO_TASK
