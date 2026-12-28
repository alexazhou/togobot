"""integration tests for service.schedulerService"""
import asyncio
import logging
import os
from types import SimpleNamespace
import pytest
import sys
from unittest.mock import AsyncMock, MagicMock, patch

import service.roomService as roomService
import service.agentService as agentService
import service.messageBus as messageBus
import service.ormService as ormService
import service.persistenceService as persistenceService
import service.presetService as presetService
import service.funcToolService as funcToolService
import service.schedulerService as scheduler
import service.taskService as taskService
from dal.db import (
    gtAgentManager, gtAgentTaskEventManager, gtAgentTaskManager,
    gtScheduleJobManager, gtTaskFolderManager, gtTeamManager,
)
from model.dbModel.gtTaskFolder import GtTaskFolder
from util import configUtil
from service.agentService import Agent
from service.messageBus import EventBusMessage
from model.dbModel.gtScheduleJob import GtScheduleJob, ScheduleJobData
from model.dbModel.gtRoom import GtRoom
from model.dbModel.gtTeam import GtTeam
from model.dbModel.gtAgent import GtAgent
from constants import (
    MessageBusTopic,
    AgentStatus,
    RoomState,
    ScheduleJobType,
    ScheduleJobStatus,
    ScheduleState,
    SpecialAgent,
    TaskEventAction,
    TaskStatus,
)
from dal.db.gtScheduleJobManager import UNFINISHED_JOB_STATUSES
from util.configUtil.configTypes import TeamPreset
from ...base import ServiceTestCase

TEAM = "test_team"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


def _make_mock_agent(name: str, team_name: str = TEAM, agent_id: int = 1) -> Agent:
    """构造最小可运行的 Agent mock，用于观察 scheduler 调度行为。"""
    agent = MagicMock(spec=Agent)
    agent.gt_agent = SimpleNamespace(id=agent_id, team_id=1, name=name, model="mock")
    agent.status = AgentStatus.IDLE
    agent.current_db_task = None
    agent._aio_consumer_task = None
    agent.consume_task = AsyncMock()
    return agent


def _force_schedule_running() -> None:
    """强制将调度状态设为 RUNNING，供需要闸门打开的测试使用。"""
    scheduler._schedule_state = ScheduleState.RUNNING


def _room_sched_msg(agent_id: int, room_id: int) -> EventBusMessage:
    return EventBusMessage(
        topic=MessageBusTopic.ROOM_TURN_SCHEDULED,
        payload={"agent_id": agent_id, "room_id": room_id},
    )


def _make_team_config() -> TeamPreset:
    return TeamPreset.model_validate({
        "name": TEAM,
        "agents": [{"name": "alice", "role_template": "alice"}],
        "preset_rooms": [{"name": "r1", "agents": ["alice"], "max_rounds": 1}],
    })


def _patch_scheduler_teams(monkeypatch, teams: list[SimpleNamespace] | None = None) -> None:
    return None


def _patch_scheduler_rooms(monkeypatch, *rooms: roomService.ChatRoom) -> None:
    room_map = {room.room_id: room for room in rooms}
    monkeypatch.setattr(scheduler.chat_room, "get_room", lambda room_id: room_map.get(room_id))


def _make_scheduling_payload(room: roomService.ChatRoom, agent_id: int) -> dict:
    """构建 need_scheduling=True 的标准事件 payload。"""
    return {
        "gt_room": room.gt_room,
        "need_scheduling": True,
        "current_turn_agent_id": agent_id,
    }


def _make_scheduling_room(room_id: int, agent_id: int, *, max_rounds: int = 5) -> roomService.ChatRoom:
    """构造一个「已处于 SCHEDULING、发言棒停在 agent_id 身上」的房间对象。

    B318 窄窗口用例需要的是房间状态本身，不需要走过消息落库链路：
    直接把调度器置为 SCHEDULING 并指定发言位，避免用例依赖 `add_message` 的副作用。
    """
    room = roomService.ChatRoom(
        team=GtTeam(id=1, name=TEAM),
        room=GtRoom(
            id=room_id,
            team_id=1,
            name=f"r{room_id}",
            type=roomService.RoomType.GROUP,
            initial_topic="",
            max_rounds=max_rounds,
            agent_read_index=None,
            updated_at=GtRoom._now(),
            agent_ids=[agent_id],
        ),
    )
    room._scheduler.set_current_speaker_index(0)
    room._scheduler._state = RoomState.SCHEDULING
    return room


class TestSchedulerRun(ServiceTestCase):
    def setup_method(self):
        # 清理可能残留的 scheduler 状态，避免测试间污染
        scheduler.shutdown()

    def teardown_method(self):
        # 用例内会启动 roomService，用例结束负责关闭，避免房间注册表残留
        roomService.shutdown()

    async def test_scheduler_shutdown_stops_all_agent_consumer_tasks(self, monkeypatch):
        """调用 scheduler.shutdown() 后，应停止所有运行中的调度协程。"""
        t1 = asyncio.create_task(asyncio.sleep(60))
        t2 = asyncio.create_task(asyncio.sleep(60))
        await roomService.startup()
        _patch_scheduler_teams(monkeypatch)
        await scheduler.startup()
        scheduler._agent_workers[1] = t1
        scheduler._agent_workers[2] = t2

        scheduler.shutdown()
        await asyncio.gather(t1, t2, return_exceptions=True)

        assert t1.cancelled()
        assert t2.cancelled()
        assert scheduler._agent_workers == {}

    async def test_scheduler_runs_agent_on_turn_event(self, monkeypatch):
        """收到房间调度钩子后，scheduler 应入队并触发 start_agent_worker。"""
        alice = _make_mock_agent("alice")
        room = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )

        _patch_scheduler_teams(monkeypatch, [SimpleNamespace(name=TEAM, max_function_calls=5)])
        _patch_scheduler_rooms(monkeypatch, room)
        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch.object(scheduler, "start_agent_worker") as mock_start, \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.create_job = AsyncMock(return_value=GtScheduleJob(
                id=1,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": room.room_id},
            ))
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=None)
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))

            mock_start.assert_called_once_with(alice.gt_agent.id, allow_failed=False)

    async def test_agent_is_active_based_on_status_and_current_db_task(self):
        """验证 Agent 活跃状态：基于只读 status。"""
        alice = Agent(GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="model"), "prompt")

        assert alice.is_active is False

        alice._restore_initial_status(AgentStatus.ACTIVE)
        assert alice.is_active is True

        alice._restore_initial_status(AgentStatus.IDLE)
        assert alice.is_active is False

    async def test_handle_event_error_logged_in_agent(self):
        """验证 _run_agent_worker 执行出错后 Agent 进入 FAILED 状态。"""
        real_agent = Agent(GtAgent(id=1, team_id=1, name="test", role_template_id=1, model="model"), "prompt")
        fake_job = GtScheduleJob(
            id=1, agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE,
            job_data={"room_id": 1}, status=ScheduleJobStatus.RUNNING,
        )

        with patch("service.schedulerService.agentService.get_agent", return_value=real_agent), \
             patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=fake_job)), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager, \
             patch("service.agentService.agent.agentActivityService") as mock_activity_svc:
            mock_activity_svc.add_activity = AsyncMock()
            mock_task_manager.has_unfinished_job = AsyncMock(return_value=True)
            mock_task_manager.transition_job_status = AsyncMock(return_value=fake_job)

            with patch("service.schedulerService.gtScheduleJobManager", mock_task_manager), \
                 patch.object(real_agent._turn_runner, "process_job", side_effect=RuntimeError("boom")):
                await scheduler._run_agent_worker(real_agent.gt_agent.id)

        assert real_agent.status == AgentStatus.FAILED

    async def test_failed_agent_does_not_restart_consumer_when_pending_tasks_remain(self):
        """任务失败后，即使仍有 pending task，也不应自动续起调度。"""
        real_agent = Agent(GtAgent(id=1, team_id=1, name="test", role_template_id=1, model="model"), "prompt")
        fake_job = GtScheduleJob(
            id=1, agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE,
            job_data={"room_id": 1}, status=ScheduleJobStatus.RUNNING,
        )

        with patch("service.schedulerService.agentService.get_agent", return_value=real_agent), \
             patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=fake_job)), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager, \
             patch("service.agentService.agent.agentActivityService") as mock_activity_svc, \
             patch.object(scheduler, "start_agent_worker") as restart_spy:
            mock_activity_svc.add_activity = AsyncMock()
            mock_task_manager.has_unfinished_job = AsyncMock(return_value=True)
            mock_task_manager.transition_job_status = AsyncMock(return_value=fake_job)

            with patch("service.schedulerService.gtScheduleJobManager", mock_task_manager), \
                 patch.object(real_agent._turn_runner, "process_job", side_effect=RuntimeError("boom")):
                await scheduler._run_agent_worker(real_agent.gt_agent.id)

        assert real_agent.status == AgentStatus.FAILED
        restart_spy.assert_not_called()

    async def test_on_agent_turn_creates_task(self, monkeypatch):
        """收到 need_scheduling=True 消息后，创建任务并触发消费协程启动。"""
        alice = _make_mock_agent("alice")
        room = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )
        _patch_scheduler_teams(monkeypatch, [SimpleNamespace(name=TEAM, max_function_calls=5)])
        _patch_scheduler_rooms(monkeypatch, room)
        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch.object(scheduler, "start_agent_worker") as mock_start, \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.create_job = AsyncMock(return_value=GtScheduleJob(
                id=1,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": room.room_id},
            ))
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=None)
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))

        mock_start.assert_called_once_with(alice.gt_agent.id, allow_failed=False)

    async def test_on_room_schedule_rejects_special_agent(self, monkeypatch):
        """特殊成员（如 OPERATOR）不得进入房间同步调度事件。"""
        await scheduler.startup()

        with pytest.raises(AssertionError, match="special agents"):
            await scheduler._on_room_turn_scheduled(_room_sched_msg(int(SpecialAgent.OPERATOR.value), 1))

    async def test_duplicate_room_event_is_skipped(self, monkeypatch):
        """同一房间连续触发两次调度事件，第二次应被跳过。"""
        alice = _make_mock_agent("alice")
        room = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )
        _patch_scheduler_teams(monkeypatch, [SimpleNamespace(name=TEAM, max_function_calls=5)])
        _patch_scheduler_rooms(monkeypatch, room)
        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.create_job = AsyncMock(return_value=GtScheduleJob(
                id=1,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": room.room_id},
            ))
            # 已有同房未完成 job（NOTIFIED：已通知待认领）⇒ 去重命中，不新建、也不重复拉起/通知
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=GtScheduleJob(
                id=7,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": room.room_id},
                status=ScheduleJobStatus.NOTIFIED,
            ))
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))

            # 已存在同房间未完成 job 时，create_job 不应被调用
            create_call_count = mock_task_manager.create_job.call_count
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))

            assert mock_task_manager.create_job.call_count == create_call_count
            # 房间来源没有 updated_at / latest_event 可刷新 ⇒ 不写 job_data，也不重复拉起
            mock_task_manager.update_job_data.assert_not_called()
            assert alice.gt_agent.id not in scheduler._agent_workers

    async def test_running_room_job_absorbs_new_room_event(self, monkeypatch):
        """已认领处理中（RUNNING）的房间 job 也是去重命中：同房间再来的事件不再另建 job。

        守的是 step2_technical.md §3.1 的「未完成 job」**唯一**口径——去重集合固定为
        (PENDING, NOTIFIED, RUNNING, FAILED) 四态，房间事件不再被单独收窄成未认领三态
        （曾经的 `_ROOM_EVENT_DEDUPE_STATUSES` 已注销，防第二套口径再漂移）。

        含 `RUNNING` 不会吞掉新房间轮次：房间 job 的结束点只有 `confirm_job`，它先 CAS 迁
        `COMPLETED` 再推进房间轮次 / 私聊未读尾唤醒，所以轮次推进发出的下一条
        `need_scheduling=True` 一定落在 `COMPLETED` 之后 ⇒ 不命中未完成口径 ⇒ 自然落新 job
        （回归证据见 `_on_room_status_changed` docstring）。

        判据自足：`_jobs_by_status` 忠实按传入 statuses 过滤，若口径被改回三态，查不到这条
        RUNNING job ⇒ 走到 `create_job` ⇒ 下面三条断言同时变红。
        """
        alice = _make_mock_agent("alice")
        room = _make_scheduling_room(room_id=13, agent_id=1)
        await scheduler.startup()
        _force_schedule_running()

        running_job = GtScheduleJob(
            id=31,
            agent_id=1,
            job_type=ScheduleJobType.ROOM_MESSAGE,
            job_data={"room_id": 13},
            status=ScheduleJobStatus.RUNNING,
        )

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=running_job)
            mock_task_manager.create_job = AsyncMock(return_value=GtScheduleJob(
                id=32,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": 13},
            ))
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))

        mock_task_manager.find_unfinished_job.assert_awaited_once_with(
            1, ScheduleJobType.ROOM_MESSAGE, 13,
        )
        # 命中 RUNNING ⇒ 不新建、不刷新（房间来源没有 updated_at / latest_event）、不重复拉起
        mock_task_manager.create_job.assert_not_called()
        mock_task_manager.update_job_data.assert_not_called()
        assert alice.gt_agent.id not in scheduler._agent_workers

    async def test_different_rooms_not_deduplicated(self, monkeypatch):
        """不同房间的事件不应被去重，各自独立创建任务。"""
        alice = _make_mock_agent("alice")
        r1 = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )
        r2 = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=2,
                team_id=1,
                name="r2",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )
        _patch_scheduler_teams(monkeypatch, [SimpleNamespace(name=TEAM, max_function_calls=5)])
        _patch_scheduler_rooms(monkeypatch, r1, r2)
        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.create_job = AsyncMock(side_effect=[
                GtScheduleJob(id=1, agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": r1.room_id}),
                GtScheduleJob(id=2, agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": r2.room_id}),
            ])
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=None)
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, r1.room_id))
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, r2.room_id))

        assert mock_task_manager.create_job.call_count == 2

    async def test_stop_scheduler_team(self, monkeypatch):
        """验证停止特定团队的调度。"""
        alice = _make_mock_agent("alice")
        worker_task = asyncio.create_task(asyncio.sleep(60))
        _patch_scheduler_teams(monkeypatch, [SimpleNamespace(name=TEAM, max_function_calls=5)])
        await scheduler.startup()
        scheduler._agent_workers[alice.gt_agent.id] = worker_task

        with patch("service.schedulerService.agentService.get_team_agents", return_value=[alice]):
            scheduler.stop_scheduler_team(1)
        await asyncio.gather(worker_task, return_exceptions=True)

        assert worker_task.cancelled()
        assert alice.gt_agent.id not in scheduler._agent_workers

    async def test_on_agent_turn_agent_not_found(self, monkeypatch):
        """验证 Agent 找不到时会直接抛出异常。"""
        _patch_scheduler_teams(monkeypatch)
        room = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )
        _patch_scheduler_rooms(monkeypatch, room)
        await scheduler.startup()
        _force_schedule_running()
        with patch("service.schedulerService.agentService.get_agent", side_effect=KeyError("not found")):
            with pytest.raises(KeyError, match="not found"):
                await scheduler._on_room_turn_scheduled(_room_sched_msg(1, room.room_id))

    async def test_on_agent_turn_general_exception(self, monkeypatch):
        """验证获取 Agent 发生通用异常时会直接抛出。"""
        _patch_scheduler_teams(monkeypatch)
        room = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                            agent_ids=[1],
),
            )
        _patch_scheduler_rooms(monkeypatch, room)
        await scheduler.startup()
        _force_schedule_running()
        with patch("service.schedulerService.agentService.get_agent", side_effect=RuntimeError("unexpected")):
            with pytest.raises(RuntimeError, match="unexpected"):
                await scheduler._on_room_turn_scheduled(_room_sched_msg(1, room.room_id))

    async def test_stop_agent_worker_non_existent(self):
        """停止不存在的 agent worker 不应报错。"""
        scheduler.stop_agent_worker(-1)
        # No exception means success

    async def test_stop_agent_worker_cancels_task(self):
        """stop_agent_worker 应取消调度协程并移除登记。"""
        worker_task = asyncio.create_task(asyncio.sleep(60))
        scheduler._agent_workers[1] = worker_task
        scheduler.stop_agent_worker(1)
        await asyncio.gather(worker_task, return_exceptions=True)
        assert worker_task.cancelled()
        assert 1 not in scheduler._agent_workers


class TestScheduleGate(ServiceTestCase):
    """调度闸门（ScheduleState）相关测试。"""

    def setup_method(self):
        scheduler.shutdown()

    def teardown_method(self):
        # 闸门是模块级全局：本类用例会把状态置为 RUNNING（start_schedule / _force_schedule_running），
        # 不复位会漏到同进程的下一个模块——后续模块若假定「闸门未开」，reconcile 会真的拉起后台 Worker。
        scheduler.shutdown()

    async def test_initial_state_is_stopped(self):
        """scheduler 初始化后状态应为 STOPPED。"""
        assert scheduler.get_schedule_state() == ScheduleState.STOPPED
        assert scheduler.get_schedule_state() != ScheduleState.RUNNING

    async def test_start_schedule_sets_running_when_initialized(self):
        """LLM 已配置时，start_schedule 应切到 RUNNING。"""
        await scheduler.startup()
        with patch("service.schedulerService.configUtil.is_initialized", return_value=True), \
             patch("service.schedulerService.chat_room.activate_rooms", new_callable=AsyncMock), \
             patch("service.schedulerService.reconcile", new_callable=AsyncMock):
            await scheduler.start_schedule()

        assert scheduler.get_schedule_state() == ScheduleState.RUNNING
        assert scheduler.get_schedule_state() == ScheduleState.RUNNING

    async def test_start_schedule_sets_blocked_when_not_initialized(self):
        """LLM 未配置时，start_schedule 应切到 BLOCKED。"""
        await scheduler.startup()
        with patch("service.schedulerService.configUtil.is_initialized", return_value=False):
            await scheduler.start_schedule()

        assert scheduler.get_schedule_state() == ScheduleState.BLOCKED
        assert scheduler.get_schedule_state() != ScheduleState.RUNNING

    async def test_start_schedule_activates_rooms(self):
        """start_schedule 进入 RUNNING 后应调用 activate_rooms(None)。"""
        await scheduler.startup()
        with patch("service.schedulerService.configUtil.is_initialized", return_value=True), \
             patch("service.schedulerService.chat_room.activate_rooms", new_callable=AsyncMock) as mock_activate, \
             patch("service.schedulerService.reconcile", new_callable=AsyncMock) as mock_reconcile:
            await scheduler.start_schedule()

        mock_activate.assert_awaited_once_with(None)
        mock_reconcile.assert_awaited_once_with(None)

    async def test_stop_schedule_resets_to_stopped(self):
        """stop_schedule 应将状态重置为 STOPPED。"""
        _force_schedule_running()
        assert scheduler.get_schedule_state() == ScheduleState.RUNNING

        scheduler.stop_schedule()

        assert scheduler.get_schedule_state() == ScheduleState.STOPPED
        assert scheduler.get_schedule_state() != ScheduleState.RUNNING

    async def test_event_blocked_when_not_running(self, monkeypatch):
        """调度未 RUNNING 时，事件照常幂等落库 PENDING，但只控闸门不拉起 consumer。"""
        await scheduler.startup()
        # startup 后状态为 STOPPED
        assert scheduler.get_schedule_state() == ScheduleState.STOPPED
        alice = _make_mock_agent("alice", agent_id=1)

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=None)
            mock_task_manager.create_job = AsyncMock(return_value=GtScheduleJob(
                id=1, agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": 1}, status=ScheduleJobStatus.PENDING,
            ))
            await scheduler._on_room_turn_scheduled(_room_sched_msg(1, 1))

        mock_task_manager.create_job.assert_awaited_once()
        assert 1 not in scheduler._agent_workers

    async def test_start_scheduling_skips_when_not_running(self):
        """start_scheduling 在非 RUNNING 状态下应跳过。"""
        await scheduler.startup()
        with patch("service.schedulerService.chat_room.activate_rooms", new_callable=AsyncMock) as mock_activate:
            await scheduler.start_scheduling(team_name="some_team")

        mock_activate.assert_not_called()

    async def test_shutdown_resets_state(self):
        """shutdown 应将状态重置为 STOPPED。"""
        await scheduler.startup()
        _force_schedule_running()
        scheduler.shutdown()
        assert scheduler.get_schedule_state() == ScheduleState.STOPPED

    async def test_on_room_status_changed_skips_consumer_start_for_failed_agent(self):
        """FAILED 状态的 Agent 收到房间调度事件时，只按需排队任务，不自动拉起消费协程重跑失败任务。"""
        alice = _make_mock_agent("alice")
        alice.status = AgentStatus.FAILED
        room = roomService.ChatRoom(
            team=GtTeam(id=1, name=TEAM),
            room=GtRoom(
                id=1,
                team_id=1,
                name="r1",
                type=roomService.RoomType.GROUP,
                initial_topic="",
                max_rounds=0,
                agent_read_index=None,
                updated_at=GtRoom._now(),
                agent_ids=[1],
            ),
        )
        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.agentService.get_agent", return_value=alice), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.find_unfinished_job = AsyncMock(side_effect=[
                # 1) 已有同房 FAILED 任务（被打断待重跑）⇒ 去重命中
                GtScheduleJob(
                    id=9,
                    agent_id=1,
                    job_type=ScheduleJobType.ROOM_MESSAGE,
                    job_data={"room_id": room.room_id},
                    status=ScheduleJobStatus.FAILED,
                ),
                # 2) 其他房间新来的任务：未命中 ⇒ 新建 PENDING job
                None,
            ])
            mock_task_manager.create_job = AsyncMock(return_value=GtScheduleJob(
                id=10,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": room.room_id},
            ))
            # 1) 已有同房未完成任务时：不重复创建，也不拉起 worker
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))
            mock_task_manager.create_job.assert_not_called()
            assert alice.gt_agent.id not in scheduler._agent_workers

            # 2) 新来的房间任务：正常落库排队（PENDING），但仍不拉起 FAILED agent 的 worker
            await scheduler._on_room_turn_scheduled(_room_sched_msg(alice.gt_agent.id, room.room_id))
            mock_task_manager.create_job.assert_awaited_once()
            assert alice.gt_agent.id not in scheduler._agent_workers

    async def test_start_scheduling_starts_agents_with_unfinished_jobs_including_failed(self):
        """阶段 2：有未完成任务（PENDING / FAILED）的 Agent 都要拉起，含 FAILED；纯空闲 Agent 不拉起。

        B318：启动/重载期的 FAILED 主要是进程重启打断的在飞任务，必须自动续跑；
        与运行期 `_on_room_status_changed` 不拉起 FAILED 的契约互不冲突（两条各自有用例）。
        """
        alice = _make_mock_agent("alice", agent_id=1)  # IDLE + PENDING job
        alice.status = AgentStatus.IDLE
        bob = _make_mock_agent("bob", agent_id=2)  # FAILED + 中断的 FAILED job
        bob.status = AgentStatus.FAILED
        charlie = _make_mock_agent("charlie", agent_id=3)  # 无未完成任务
        charlie.status = AgentStatus.IDLE

        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.chat_room.activate_rooms", new_callable=AsyncMock) as mock_activate, \
             patch("service.schedulerService.chat_room.get_all_rooms", return_value=[]), \
             patch("service.schedulerService.gtAgentTaskManager.list_active_tasks", new_callable=AsyncMock, return_value=[]), \
             patch("service.schedulerService.agentService.get_all_agents", return_value=[alice, bob, charlie]), \
             patch.object(scheduler, "start_agent_worker") as mock_start, \
             patch(
                 "service.schedulerService.gtScheduleJobManager.get_agent_ids_with_unfinished_jobs",
                 new_callable=AsyncMock,
                 return_value={1, 2},
             ) as mock_unfinished:
            await scheduler.start_scheduling(team_name=None)

        from unittest.mock import call

        mock_activate.assert_awaited_once_with(None)
        # 一次批量查询覆盖全部 Agent（不是 n 次单 Agent 往返）
        mock_unfinished.assert_awaited_once_with([1, 2, 3])
        assert mock_start.call_args_list == [
            call(1, allow_failed=True),
            call(2, allow_failed=True),
        ]

    async def test_start_scheduling_backfills_missing_room_job_and_starts_turn_agent(self):
        """窄窗口：房间已 SCHEDULING 但 schedule_jobs 无对应记录时，启动期要补建任务并拉起该 Agent。"""
        alice = _make_mock_agent("alice", agent_id=1)
        room = _make_scheduling_room(room_id=11, agent_id=1)

        await scheduler.startup()
        _force_schedule_running()

        with patch("service.schedulerService.chat_room.activate_rooms", new_callable=AsyncMock), \
             patch("service.schedulerService.chat_room.get_all_rooms", return_value=[room]), \
             patch("service.schedulerService.gtAgentTaskManager.list_active_tasks", new_callable=AsyncMock, return_value=[]), \
             patch("service.schedulerService.agentService.get_all_agents", return_value=[alice]), \
             patch.object(scheduler, "start_agent_worker") as mock_start, \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=None)
            mock_task_manager.create_job = AsyncMock()
            mock_task_manager.get_agent_ids_with_unfinished_jobs = AsyncMock(return_value={1})

            with patch("service.schedulerService.gtScheduleJobManager", mock_task_manager):
                await scheduler.start_scheduling(team_name=None)

        mock_task_manager.find_unfinished_job.assert_awaited_once_with(
            1, ScheduleJobType.ROOM_MESSAGE, 11,
        )
        mock_task_manager.create_job.assert_awaited_once_with(
            1, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=11),
        )
        mock_start.assert_called_once_with(1, allow_failed=True)

    async def test_ensure_scheduling_room_jobs_does_not_duplicate_existing_job(self):
        """幂等：房间已有同房未完成任务（含已认领 RUNNING / 已通知 NOTIFIED）时不得重复补建。"""
        room = _make_scheduling_room(room_id=12, agent_id=1)

        await scheduler.startup()

        with patch("service.schedulerService.chat_room.get_all_rooms", return_value=[room]), \
             patch("service.schedulerService.gtAgentTaskManager.list_active_tasks", new_callable=AsyncMock, return_value=[]), \
             patch("service.schedulerService.agentService.get_all_agents", return_value=[]), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=GtScheduleJob(
                id=21,
                agent_id=1,
                job_type=ScheduleJobType.ROOM_MESSAGE,
                job_data={"room_id": 12},
                status=ScheduleJobStatus.RUNNING,
            ))
            mock_task_manager.create_job = AsyncMock()

            await scheduler.reconcile(team_name=None)

        mock_task_manager.find_unfinished_job.assert_awaited_once_with(
            1, ScheduleJobType.ROOM_MESSAGE, 12,
        )
        mock_task_manager.create_job.assert_not_called()

    async def test_ensure_scheduling_room_jobs_skips_idle_room_and_special_agent_turn(self):
        """只处理 SCHEDULING 房间；发言棒停在特殊 Agent（OPERATOR/SYSTEM）时也不补单。"""
        idle_room = _make_scheduling_room(room_id=13, agent_id=1)
        idle_room._scheduler._state = RoomState.IDLE
        operator_room = _make_scheduling_room(room_id=14, agent_id=int(SpecialAgent.OPERATOR.value))

        await scheduler.startup()

        with patch(
            "service.schedulerService.chat_room.get_all_rooms",
            return_value=[idle_room, operator_room],
        ), patch("service.schedulerService.gtAgentTaskManager.list_active_tasks", new_callable=AsyncMock, return_value=[]), \
             patch("service.schedulerService.agentService.get_all_agents", return_value=[]), \
             patch("service.scheduleJobService.gtScheduleJobManager") as mock_task_manager:
            mock_task_manager.find_unfinished_job = AsyncMock(return_value=None)
            mock_task_manager.create_job = AsyncMock()

            await scheduler.reconcile(team_name=None)

        mock_task_manager.find_unfinished_job.assert_not_called()
        mock_task_manager.create_job.assert_not_called()


# ─── §4.2 调度事件链路（真库 + 真 taskService）─────────────────────

_TASK_EVENT_CONFIG_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "test_collaboration_task_flow",
    "config",
)


class _FakeRunningConsumerTask:
    """「仍在运行」的消费协程替身：只让 `_is_worker_running` 判为 True。

    需要像真 `asyncio.Task` 一样能过 `asyncUtil.cancel_task_safely`
    （读 `get_loop().is_closed()` 后 `cancel()`）——否则 `scheduler.shutdown()` 的
    清理会在这一句抛 AttributeError，`_reset()` 中途中断、闸门留在 RUNNING 漏给下一个模块。
    """

    def __init__(self) -> None:
        self.cancel_called = False

    def done(self) -> bool:
        return False

    def get_loop(self):
        class _Loop:
            @staticmethod
            def is_closed() -> bool:
                return False

        return _Loop()

    def cancel(self) -> bool:
        self.cancel_called = True
        return True


def _make_scripted_agent(agent_id: int) -> Agent:
    """可观测的 Agent 替身：记录拉起次数，且「拉起之后」视为消费协程运行中。

    后者是真实 `JobConsumer.start()` 的语义（协程存活期间持有 `_aio_consumer_task`）：
    没有这层语义时，后续事件会看到「协程未运行」而再次拉起，就测不出「不重复拉起」。
    """
    agent = MagicMock(spec=Agent)
    agent.gt_agent = SimpleNamespace(id=agent_id, team_id=1, name=f"agent{agent_id}", model="mock")
    agent.status = AgentStatus.IDLE
    agent.current_db_task = None
    agent._aio_consumer_task = None

    def _start() -> None:
        agent._aio_consumer_task = _FakeRunningConsumerTask()

    agent.start_consumer_task = MagicMock(side_effect=_start)
    return agent


class TestTaskEventScheduling(ServiceTestCase):
    """§4.2「调度事件链路」：任务变化经 `ensure_job` 产生 job 并唤醒空闲 Agent。

    真库 + 真 `taskService` 入口（create_task / update_task / claim_task / move_task_folder），
    只把 `agentService.get_agent` 换成可观测替身（避免真消费协程去调 LLM）。
    """

    @classmethod
    async def async_setup_class(cls):
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await roomService.startup()
        await presetService._import_role_templates_from_app_config()
        await funcToolService.startup()
        cfg = configUtil.load(_TASK_EVENT_CONFIG_DIR, preset_dir=_TASK_EVENT_CONFIG_DIR, force_reload=True)
        await presetService._import_team_from_config(cfg.teams_preset[0])
        await agentService.startup()
        await agentService.load_all_team_agents()
        await roomService.load_all_rooms()

    @classmethod
    async def async_teardown_class(cls):
        await agentService.shutdown()
        funcToolService.shutdown()
        roomService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    def setup_method(self):
        # 前一个用例可能留下运行中的调度器（另一个测试类），先复位（幂等）
        scheduler.shutdown()

    def teardown_method(self):
        scheduler.shutdown()

    # ---- 夹具 ----------------------------------------------------------

    async def _agents_ids(self) -> tuple[int, int, int]:
        """返回 (team_id, alice_id, bob_id)：alice 是部门主管，bob 是其下属。"""
        team = await gtTeamManager.get_team(TEAM)
        alice = await gtAgentManager.get_agent(team.id, "alice")
        bob = await gtAgentManager.get_agent(team.id, "bob")
        assert alice is not None and bob is not None, "测试配置缺 alice / bob"
        return team.id, alice.id, bob.id

    async def _enable_scheduler(self, monkeypatch) -> dict[int, Agent]:
        """开启调度闸门（RUNNING）并订阅事件，返回 agent_id → Agent 替身。"""
        team_id, alice, bob = await self._agents_ids()
        agents = {
            alice: _make_scripted_agent(alice),
            bob: _make_scripted_agent(bob),
        }
        monkeypatch.setattr(
            scheduler.agentService, "get_agent", lambda agent_id: agents[agent_id],
        )

        real_start = scheduler.start_agent_worker

        def _spy_start(agent_id: int, *, allow_failed: bool = False) -> None:
            agent = agents[agent_id]
            if agent.status == AgentStatus.CLOSED:
                return
            if not allow_failed and agent.status == AgentStatus.FAILED:
                return
            if scheduler._is_worker_running(agent_id):
                return
            scheduler._agent_workers[agent_id] = _FakeRunningConsumerTask()
            agent.start_consumer_task()

        monkeypatch.setattr(scheduler, "start_agent_worker", _spy_start)
        await scheduler.startup()
        scheduler._schedule_state = ScheduleState.RUNNING
        # 用例间隔离：清掉上一条用例留下的任务与调度任务（同一测试库跨用例复用）
        await self._drain_bus()
        await GtScheduleJob.delete().aio_execute()
        return agents

    def _reset_agents(self, agents: dict[int, Agent]) -> None:
        """清空替身的拉起记录并回到「调度协程未运行」态（每步独立观察是否被拉起）。"""
        scheduler._agent_workers.clear()
        for agent in agents.values():
            agent.start_consumer_task.reset_mock()

    async def _drain_bus(self, max_rounds: int = 200) -> None:
        """等 messageBus 投递出去的回调 task 真正跑完（条件式等待，不依赖固定时长）。

        `messageBus.publish` 先用 `loop.call_soon(_invoke_callback, cb, msg)` 把订阅者回调排进
        事件循环，回调返回的 coroutine 再被 `asyncio.create_task(..., name=f"mb-{event_id}-{cb_name}")`
        起成独立 task（见 src/service/messageBus.py 的 publish / _invoke_callback）。这些 task 不在
        当前协程的 await 链上，所以「睡固定一段时间」只是赌它们在预算内跑完：只要某个 handler 的落库
        被拖慢（新建 sqlite 连接、fsync、线程切换……）就会漏，后面断言看到的是「job 还没出现」或
        「job 还没清掉」。

        这里改为等到它们真的结束：反复「让出事件循环 ⇒ 收集存活中的 mb-* task ⇒ 全部 await 到完成」，
        连续两轮既没有活着的 mb-* task、也没有新的总线回调被放出来才算排空。等的是 task 完成这一事实
        （与 handler 内部耗时无关），慢机器上也不会假红。
        """
        idle_rounds = 0
        for _ in range(max_rounds):
            # 让出事件循环：loop.call_soon 排队的订阅者回调在这里执行（它们在此创建 mb-* task）
            await asyncio.sleep(0)
            current = asyncio.current_task()
            pending = [
                task for task in asyncio.all_tasks()
                if task is not current and not task.done() and task.get_name().startswith("mb-")
            ]
            if pending:
                idle_rounds = 0
                results = await asyncio.gather(*pending, return_exceptions=True)
                for result in results:
                    if isinstance(result, BaseException):
                        logging.getLogger(__name__).warning("messageBus 回调 task 异常: %r", result)
            else:
                idle_rounds += 1
                if idle_rounds >= 2:
                    return
        raise AssertionError(f"messageBus 回调链在 {max_rounds} 轮内未排空（疑似事件风暴）")

    async def _all_jobs(self) -> list[GtScheduleJob]:
        rows = await (
            GtScheduleJob.select()
            .order_by(GtScheduleJob.id.asc())
            .aio_execute()
        )
        return list(rows)

    async def _unfinished_jobs(self, agent_id: int) -> list[GtScheduleJob]:
        return [
            job for job in await self._all_jobs()
            if job.agent_id == agent_id and job.status in UNFINISHED_JOB_STATUSES
        ]

    async def _clear_jobs(self) -> None:
        """清空 schedule_jobs（每步只观察「这一步是否产生 job」）。先排空事件避免并发落库。"""
        await self._drain_bus()
        await GtScheduleJob.delete().aio_execute()

    # ---- 7 类任务变化 ---------------------------------------------------

    async def test_create_assigned_task_produces_job_and_wakes_idle_owner(self, monkeypatch):
        """创建并指派（首棒 = bob）⇒ bob 得一条 TODO_TASK job 且被拉起；创建人不得 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()

        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-创建", stages=[bob])
        assert result["success"] is True, result
        task_id = result["task_id"]

        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert len(bob_jobs) == 1
        job = bob_jobs[0]
        assert job.job_type == ScheduleJobType.TODO_TASK
        assert job.status == ScheduleJobStatus.PENDING
        assert job.job_data.agent_task_id == task_id
        assert job.job_data.task_event_id is not None
        assert await self._unfinished_jobs(alice) == []
        agents[bob].start_consumer_task.assert_called_once_with()
        agents[alice].start_consumer_task.assert_not_called()

    async def test_advance_handoff_produces_job_for_next_holder(self, monkeypatch):
        """交棒：bob 交棒给审核节点 alice ⇒ 新持棒人 alice 得 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-交棒",
            stages=[bob, {"owner_id": alice, "node_type": "REVIEW", "name": "初审"}],
        )
        task_id = result["task_id"]
        await self._clear_jobs()
        self._reset_agents(agents)

        advanced = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="advance", note="做完了",
        )
        assert advanced["success"] is True, advanced
        await self._drain_bus()

        alice_jobs = await self._unfinished_jobs(alice)
        assert [j.job_data.agent_task_id for j in alice_jobs] == [task_id]
        assert await self._unfinished_jobs(bob) == []
        agents[alice].start_consumer_task.assert_called_once_with()

    async def test_reject_produces_job_for_rejected_owner(self, monkeypatch):
        """打回：alice 打回给 bob（节点 0）⇒ 被打回的 bob 得 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-打回",
            stages=[bob, {"owner_id": alice, "node_type": "REVIEW", "name": "初审"}],
        )
        task_id = result["task_id"]
        advanced = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="advance", note="请验收",
        )
        assert advanced["success"] is True, advanced
        await self._clear_jobs()
        self._reset_agents(agents)

        rejected = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id,
            action="reject", note="要补测试", target_stage=0,
        )
        assert rejected["success"] is True, rejected
        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert [j.job_data.agent_task_id for j in bob_jobs] == [task_id]
        assert await self._unfinished_jobs(alice) == []
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_comment_produces_job_via_task_event_appended_only(self, monkeypatch):
        """评论只发 TASK_EVENT_APPENDED（不发 TASK_CHANGED）⇒ 仍为当前持棒人产生 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-评论", stages=[bob])
        task_id = result["task_id"]
        await self._clear_jobs()
        self._reset_agents(agents)

        commented = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id, action="comment", note="请补充复现步骤",
        )
        assert commented["success"] is True, commented
        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert [j.job_data.agent_task_id for j in bob_jobs] == [task_id]
        ev = await gtAgentTaskEventManager.get_event(bob_jobs[0].job_data.task_event_id)
        assert ev is not None and "请补充复现步骤" in ev.content
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_hold_produces_job_for_owner(self, monkeypatch):
        """搁置：创建人搁置（任务未认领）⇒ 当前持棒人 bob 得 job（搁置也是触发源）。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-搁置", stages=[bob])
        task_id = result["task_id"]
        await self._clear_jobs()
        self._reset_agents(agents)

        held = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id, action="hold", note="等上游接口就绪",
        )
        assert held["success"] is True, held
        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert [j.job_data.agent_task_id for j in bob_jobs] == [task_id]
        ev = await gtAgentTaskEventManager.get_event(bob_jobs[0].job_data.task_event_id)
        assert ev is not None and "等上游接口就绪" in ev.content
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_resume_produces_job_for_owner(self, monkeypatch):
        """恢复：创建人把搁置的任务恢复 ⇒ 当前持棒人 bob 得 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-恢复", stages=[bob])
        task_id = result["task_id"]
        held = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id, action="hold", note="先搁置",
        )
        assert held["success"] is True, held
        await self._clear_jobs()
        self._reset_agents(agents)

        resumed = await taskService.update_task(team_id=team_id, caller_id=alice, task_id=task_id, action="resume", note="继续")
        assert resumed["success"] is True, resumed
        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert [j.job_data.agent_task_id for j in bob_jobs] == [task_id]
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_dependency_fulfilled_produces_job_for_dependent_owner(self, monkeypatch):
        """依赖满足：PENDING 期间不派发 job；前置完成自动转 TODO 后为 bob 产生 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        upstream = await taskService.create_task(team_id=team_id, creator_id=alice, title="前置任务", stages=[alice])
        assert upstream["success"] is True, upstream
        upstream_id = upstream["task_id"]
        dependent = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="依赖任务", stages=[bob], depends_on=[upstream_id],
        )
        assert dependent["success"] is True, dependent
        dependent_id = dependent["task_id"]

        await self._drain_bus()
        # 前置依赖未满足的任务是 PENDING ⇒ 不派发 job（否则 create_task 带依赖时会误唤醒）
        assert await self._unfinished_jobs(bob) == []
        agents[bob].start_consumer_task.assert_not_called()
        await self._clear_jobs()
        self._reset_agents(agents)

        advanced = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=upstream_id, action="advance", note="前置完成",
        )
        assert advanced["success"] is True, advanced
        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert [j.job_data.agent_task_id for j in bob_jobs] == [dependent_id]
        assert await self._unfinished_jobs(alice) == []
        agents[bob].start_consumer_task.assert_called_once_with()

    # ---- 不堆叠 / 过滤 / 终态 / 退订 ------------------------------------

    async def test_repeated_changes_do_not_stack_and_only_update_job_data(self, monkeypatch):
        """同一任务连续变化不堆叠：仍是同一条 job，只刷新 updated_at / latest_event。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-不堆叠", stages=[bob])
        task_id = result["task_id"]
        await self._drain_bus()

        first_jobs = await self._unfinished_jobs(bob)
        assert len(first_jobs) == 1
        first = first_jobs[0]
        first_event_id = first.job_data.task_event_id

        for note in ("第一条评论", "第二条评论"):
            res = await taskService.update_task(
                team_id=team_id, caller_id=alice, task_id=task_id, action="comment", note=note,
            )
            assert res["success"] is True, res
        held = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id, action="hold", note="先搁置",
        )
        assert held["success"] is True, held
        await self._drain_bus()

        jobs = await self._all_jobs()
        assert [j.id for j in jobs] == [first.id]          # 同一条 job，没堆叠出新行
        refreshed = jobs[0]
        assert refreshed.job_data.agent_task_id == task_id
        assert refreshed.job_data.task_event_id != first_event_id
        ev = await gtAgentTaskEventManager.get_event(refreshed.job_data.task_event_id)
        assert ev is not None and "先搁置" in ev.content
        # 消费协程已在运行（首次拉起后）⇒ 后续变化不再重复拉起
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_self_operations_do_not_produce_job(self, monkeypatch):
        """`actor_id == current_owner_id` 的自操作（自己评论 / 自己搁置）不产生 job。

        自己搁置同时发 TASK_EVENT_APPENDED 与 TASK_CHANGED，两条路径都必须被自操作过滤挡住
        （TASK_CHANGED 不带 actor，取该任务最新事件补足口径）；否则异步事件晚于 confirm_job
        到达就会自触发死循环。
        """
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-自操作", stages=[bob])
        task_id = result["task_id"]
        await self._clear_jobs()
        self._reset_agents(agents)

        commented = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="comment", note="我自己备注一句",
        )
        assert commented["success"] is True, commented
        held = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="hold", note="我自己搁置",
        )
        assert held["success"] is True, held
        await self._drain_bus()

        assert await self._all_jobs() == []
        agents[bob].start_consumer_task.assert_not_called()

    async def test_self_resume_produces_todo_task_job(self, monkeypatch):
        """自己将 ON_HOLD 任务 RESUME 后，必须入队 TODO_TASK job，防止在 ROOM_MESSAGE 轮次里恢复后任务悬空。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-自恢复", stages=[bob])
        task_id = result["task_id"]
        await self._drain_bus()

        held = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="hold", note="先搁置",
        )
        assert held["success"] is True, held
        await self._clear_jobs()
        self._reset_agents(agents)

        resumed = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="resume", note="自己恢复继续做",
        )
        assert resumed["success"] is True, resumed
        await self._drain_bus()

        jobs = await self._unfinished_jobs(bob)
        assert len(jobs) == 1
        assert jobs[0].job_type == ScheduleJobType.TODO_TASK
        assert jobs[0].job_data.agent_task_id == task_id
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_self_create_produces_todo_task_job(self, monkeypatch):
        """自己创建任务并指派给自己（CREATED, actor_id == owner_id）时，必须入队 TODO_TASK job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, _alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=bob, title="事件-自建单", stages=[bob])
        task_id = result["task_id"]
        await self._drain_bus()

        jobs = await self._unfinished_jobs(bob)
        assert len(jobs) == 1
        assert jobs[0].job_type == ScheduleJobType.TODO_TASK
        assert jobs[0].job_data.agent_task_id == task_id
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_self_create_on_hold_does_not_produce_job(self, monkeypatch):
        """自建自接但创建即搁置（`hold_on_create=True`）⇒ ON_HOLD 不是持棒态，不派 TODO_TASK job。

        钉住 `_schedule_for_task_change` 里 `not taskService.needs_task_attention(task, owner_id)`
        这一子句（d093ca60）：`CREATED` 属「非 comment/hold 的自操作」，只有持棒态才放行入队；
        ON_HOLD 不在 `needs_task_attention` 的四个持棒态里，必须被该子句挡回，否则自己的一条
        CREATED 事件会把搁置中的任务入队、把 Agent 误拉起（消费端随后还会按同一门禁取消它）。
        """
        agents = await self._enable_scheduler(monkeypatch)
        team_id, _alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=bob, title="事件-自建即搁置",
            stages=[bob], hold_on_create=True,
        )
        assert result["success"] is True, result
        task_id = result["task_id"]
        await self._drain_bus()

        task = await gtAgentTaskManager.get_task(task_id)
        assert task.status == TaskStatus.ON_HOLD
        assert task.current_owner_id == bob
        created_event = await gtAgentTaskEventManager.get_latest_event(task_id)
        assert created_event is not None and created_event.actor_id == bob
        assert created_event.action_type == TaskEventAction.CREATED
        assert await self._all_jobs() == []
        agents[bob].start_consumer_task.assert_not_called()

    async def test_cross_create_on_hold_does_not_produce_job(self, monkeypatch):
        """跨人 ON_HOLD 建单（creator ≠ 持棒人）⇒ 不派 TODO_TASK job、不拉起持棒人 worker（#750）。

        #745 验收探针 E/F 实测：这类建单会先入 1 个 `TODO_TASK` job 并把持棒人 bob 的 worker
        拉起来，随后消费侧领取校验判 `task no longer needs attention (status=ON_HOLD)` 取消——
        一次无谓唤醒 + 一条 CANCELLED job。根因：`resolve_schedule_decision` 的
        `needs_task_attention` 门禁只在 `event.actor_id == owner_id`（自建自派）分支生效，
        跨人分支照样返回 `schedule_agent_id`。判据对改前代码必红。
        """
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-跨人建单即搁置",
            stages=[bob], hold_on_create=True, note="等 Operator 授权",
        )
        assert result["success"] is True, result
        task_id = result["task_id"]
        await self._drain_bus()

        task = await gtAgentTaskManager.get_task(task_id)
        assert task.status == TaskStatus.ON_HOLD
        assert task.current_owner_id == bob
        assert await self._all_jobs() == [], "跨人 ON_HOLD 建单不该入 job"
        agents[bob].start_consumer_task.assert_not_called()

    async def test_cross_create_on_hold_with_unfinished_dependency_does_not_produce_job(self, monkeypatch):
        """跨人 ON_HOLD + 依赖未满足（探针 F 形态）⇒ 同样不派 job、不拉起 worker（#750）。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        upstream = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="前置-750", stages=[alice],
        )
        assert upstream["success"] is True, upstream
        # 前置任务本身（TODO，自建自派）会派 job ⇒ 清干净再观察「这一步」
        await self._clear_jobs()
        self._reset_agents(agents)

        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-跨人搁置+依赖",
            stages=[bob], hold_on_create=True, depends_on=[upstream["task_id"]],
        )
        assert result["success"] is True, result
        await self._drain_bus()

        task = await gtAgentTaskManager.get_task(result["task_id"])
        assert task.status == TaskStatus.ON_HOLD
        assert task.current_owner_id == bob
        assert await self._unfinished_jobs(bob) == [], "跨人 ON_HOLD（含依赖）不该给持棒人入 job"
        assert await self._all_jobs() == []
        agents[bob].start_consumer_task.assert_not_called()

    async def test_on_hold_self_stage_add_does_not_produce_job(self, monkeypatch):
        """ON_HOLD 任务被持棒人自己做节点编排（STAGE_ADD，actor == owner）⇒ 不入队 job。

        同上子句的另一条真实路径：`append_stages` 写 `to_status = task.status = ON_HOLD` 的
        同态事件；缺了 `needs_task_attention` 子句，这条自操作会被当成「活跃自操作」入队 job。
        """
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-搁置中加签", stages=[alice],
        )
        assert result["success"] is True, result
        task_id = result["task_id"]
        await self._drain_bus()

        held = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id, action="hold", note="先搁置",
        )
        assert held["success"] is True, held
        await self._drain_bus()
        await self._clear_jobs()
        self._reset_agents(agents)

        added = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id,
            append_stages=[{"owner_id": bob, "node_type": "REVIEW", "name": "复核"}],
        )
        assert added["success"] is True, added
        await self._drain_bus()

        task = await gtAgentTaskManager.get_task(task_id)
        assert task.status == TaskStatus.ON_HOLD
        assert task.current_owner_id == alice
        assert await self._all_jobs() == []
        agents[alice].start_consumer_task.assert_not_called()
        agents[bob].start_consumer_task.assert_not_called()

    async def test_claim_does_not_produce_job(self, monkeypatch):
        """认领事件（显式 claim / 系统 claim_task）不产生 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-认领", stages=[bob])
        task_id = result["task_id"]
        await self._clear_jobs()
        self._reset_agents(agents)

        # 1) 显式 claim（actor = bob，同时命中 CLAIM 与自操作两条过滤）
        claimed = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="claim", note="开始处理",
        )
        assert claimed["success"] is True, claimed
        await self._drain_bus()
        assert await self._all_jobs() == []

        # 2) 系统认领入口（claim_job 走的 claim_task，actor = SYSTEM）
        other = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-系统认领", stages=[bob])
        await self._clear_jobs()
        self._reset_agents(agents)
        await taskService.claim_task(bob, other["task_id"])
        await self._drain_bus()
        assert await self._all_jobs() == []
        agents[bob].start_consumer_task.assert_not_called()

    async def test_folder_move_does_not_produce_job(self, monkeypatch):
        """纯文件夹移动（只有 TASK_CHANGED、old_status 与当前状态相同）不产生 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-目录移动", stages=[bob])
        task_id = result["task_id"]
        await self._clear_jobs()
        self._reset_agents(agents)

        folder = await gtTaskFolderManager.save_folder(
            GtTaskFolder(team_id=team_id, name="归档"), force_insert=True,
        )
        moved = await taskService.move_task_folder(team_id, task_id, folder.id)
        assert moved["success"] is True, moved
        await self._drain_bus()

        assert await self._all_jobs() == []
        agents[bob].start_consumer_task.assert_not_called()

    async def test_terminal_done_cancels_unclaimed_jobs(self, monkeypatch):
        """任务走完（DONE）⇒ 该任务名下未认领的 job 自动置 CANCELLED；并给创建人 alice 入终态通知 job。

        #709：末棒（bob）结单而创建人（alice）不是末棒 ⇒ 创建人必须收到一条 TODO_TASK 通知。
        """
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-完成", stages=[bob])
        task_id = result["task_id"]
        await self._drain_bus()

        bob_jobs = await self._unfinished_jobs(bob)
        assert len(bob_jobs) == 1
        job_id = bob_jobs[0].id
        self._reset_agents(agents)

        claimed = await taskService.update_task(team_id=team_id, caller_id=bob, task_id=task_id, action="claim")
        assert claimed["success"] is True, claimed
        await self._drain_bus()
        assert [j.id for j in await self._all_jobs()] == [job_id]   # 认领不产生新 job
        assert agents[bob].start_consumer_task.call_count == 0

        advanced = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="advance", note="做完了",
        )
        assert advanced["success"] is True, advanced
        await self._drain_bus()

        job = await gtScheduleJobManager.get_job(job_id)
        assert job.status == ScheduleJobStatus.CANCELLED
        assert job.error_message
        assert await self._unfinished_jobs(bob) == []
        # #709：创建人 alice 收到一条新的 TODO_TASK 通知 job（指向触发终态的事件）
        alice_jobs = await self._unfinished_jobs(alice)
        assert [j.job_data.agent_task_id for j in alice_jobs] == [task_id]
        assert alice_jobs[0].job_type == ScheduleJobType.TODO_TASK
        assert alice_jobs[0].status == ScheduleJobStatus.PENDING
        assert alice_jobs[0].id != job_id
        notice_event = await gtAgentTaskEventManager.get_event(alice_jobs[0].job_data.task_event_id)
        assert notice_event is not None and notice_event.to_status == TaskStatus.DONE
        assert len(await self._all_jobs()) == 2
        agents[bob].start_consumer_task.assert_not_called()
        agents[alice].start_consumer_task.assert_called_once_with()

    async def test_terminal_cancel_by_non_creator_notifies_creator(self, monkeypatch):
        """#709：末棒（bob）取消任务 ⇒ 创建人 alice 收到终态通知 job（CANCELLED）。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-取消通知", stages=[bob])
        task_id = result["task_id"]
        await self._drain_bus()
        claimed = await taskService.update_task(team_id=team_id, caller_id=bob, task_id=task_id, action="claim")
        assert claimed["success"] is True, claimed
        await self._clear_jobs()
        self._reset_agents(agents)

        cancelled = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="cancel", note="不做了",
        )
        assert cancelled["success"] is True, cancelled
        await self._drain_bus()

        alice_jobs = await self._unfinished_jobs(alice)
        assert [j.job_data.agent_task_id for j in alice_jobs] == [task_id]
        notice_event = await gtAgentTaskEventManager.get_event(alice_jobs[0].job_data.task_event_id)
        assert notice_event is not None and notice_event.to_status == TaskStatus.CANCELLED
        assert await self._unfinished_jobs(bob) == []
        agents[alice].start_consumer_task.assert_called_once_with()

    async def test_terminal_done_by_creator_self_does_not_notify(self, monkeypatch):
        """#709 反例 1：创建人自己作为末棒结单 ⇒ 不给自己再发终态通知 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-创建人自己结单",
            stages=[bob, {"owner_id": alice, "node_type": "REVIEW", "name": "自审"}],
        )
        task_id = result["task_id"]
        advanced = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="advance", note="请验收",
        )
        assert advanced["success"] is True, advanced
        claimed = await taskService.update_task(team_id=team_id, caller_id=alice, task_id=task_id, action="claim")
        assert claimed["success"] is True, claimed
        await self._clear_jobs()
        self._reset_agents(agents)

        done = await taskService.update_task(
            team_id=team_id, caller_id=alice, task_id=task_id, action="advance", note="通过",
        )
        assert done["success"] is True, done
        await self._drain_bus()

        assert await self._all_jobs() == []
        agents[alice].start_consumer_task.assert_not_called()
        agents[bob].start_consumer_task.assert_not_called()

    async def test_terminal_cancel_cancels_unclaimed_jobs_but_keeps_running_job(self, monkeypatch):
        """任务取消（CANCELLED）：未认领 job 置 CANCELLED；已认领（RUNNING）的保持不动。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        a = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-终态取消A", stages=[bob])
        b = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-终态取消B", stages=[bob])
        await self._drain_bus()

        jobs_by_task = {j.job_data.agent_task_id: j for j in await self._unfinished_jobs(bob)}
        assert set(jobs_by_task) == {a["task_id"], b["task_id"]}
        claimed = await gtScheduleJobManager.transition_job_status(
            jobs_by_task[b["task_id"]].id, ScheduleJobStatus.PENDING, ScheduleJobStatus.RUNNING,
        )
        assert claimed is not None
        self._reset_agents(agents)

        for task_id in (a["task_id"], b["task_id"]):
            res = await taskService.update_task(
                team_id=team_id, caller_id=alice, task_id=task_id, action="cancel", note="不做了",
            )
            assert res["success"] is True, res
        await self._drain_bus()

        job_a = await gtScheduleJobManager.get_job(jobs_by_task[a["task_id"]].id)
        job_b = await gtScheduleJobManager.get_job(jobs_by_task[b["task_id"]].id)
        assert job_a.status == ScheduleJobStatus.CANCELLED
        assert job_a.error_message
        assert job_b.status == ScheduleJobStatus.RUNNING      # 已认领：留给 Agent confirm_job 收尾
        assert len(await self._all_jobs()) == 2               # 创建人自己取消 ⇒ 不产生终态通知 job（#709）
        assert await self._unfinished_jobs(alice) == []
        agents[bob].start_consumer_task.assert_not_called()

    @pytest.mark.parametrize(
        "commenter",
        ["bob", "operator", "creator"],
        ids=["末棒评论", "Operator评论", "创建人评论"],
    )
    async def test_terminal_comment_does_not_renotify_creator(self, monkeypatch, commenter):
        """#709 返工 BUG-709-1：终态任务被追加评论（`to_status=None`）⇒ 不得再给创建人入终态通知 job。

        终态（DONE / CANCELLED）后仍允许 `update_task(action="comment")`（唯一可对终态任务
        执行的动作）。评论不改变任务状态，不属 §3「任务状态进入终态」的触发边界；否则创建人
        的 Agent 会被反复误唤醒，提示词还被渲染成「任务已完成」。
        """
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title=f"事件-终态评论-{commenter}", stages=[bob],
        )
        task_id = result["task_id"]
        await self._drain_bus()
        claimed = await taskService.update_task(team_id=team_id, caller_id=bob, task_id=task_id, action="claim")
        assert claimed["success"] is True, claimed
        done = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="advance", note="做完了",
        )
        assert done["success"] is True, done
        await self._drain_bus()

        # 终态通知 job 就位：创建人 alice 一条 PENDING
        alice_jobs = await self._unfinished_jobs(alice)
        assert len(alice_jobs) == 1
        notice_job_id = alice_jobs[0].id
        jobs_before = {j.id: j.status for j in await self._all_jobs()}
        self._reset_agents(agents)

        caller_id = {"bob": bob, "creator": alice, "operator": int(SpecialAgent.OPERATOR.value)}[commenter]
        commented = await taskService.update_task(
            team_id=team_id, caller_id=caller_id, task_id=task_id,
            action="comment", note="补一句补充说明",
        )
        assert commented["success"] is True, commented
        await self._drain_bus()

        # 关键判据：不多出 job、旧通知 job 不被取消重建、创建人不被再次拉起
        jobs_after = {j.id: j.status for j in await self._all_jobs()}
        assert jobs_after == jobs_before, jobs_after
        assert [j.id for j in await self._unfinished_jobs(alice)] == [notice_job_id]
        agents[alice].start_consumer_task.assert_not_called()
        agents[bob].start_consumer_task.assert_not_called()

    async def test_terminal_comment_after_notice_consumed_creates_no_job(self, monkeypatch):
        """#709 返工 BUG-709-1：创建人已消费完通知 job 后再被评论 ⇒ alice 无新增未完成 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        result = await taskService.create_task(
            team_id=team_id, creator_id=alice, title="事件-通知消费后评论", stages=[bob],
        )
        task_id = result["task_id"]
        await self._drain_bus()
        claimed = await taskService.update_task(team_id=team_id, caller_id=bob, task_id=task_id, action="claim")
        assert claimed["success"] is True, claimed
        done = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id, action="advance", note="做完了",
        )
        assert done["success"] is True, done
        await self._drain_bus()

        alice_jobs = await self._unfinished_jobs(alice)
        assert len(alice_jobs) == 1
        notice_job_id = alice_jobs[0].id
        # 模拟创建人 Agent 消费完该通知 job（PENDING → RUNNING → COMPLETED）
        running = await gtScheduleJobManager.transition_job_status(
            notice_job_id, ScheduleJobStatus.PENDING, ScheduleJobStatus.RUNNING,
        )
        assert running is not None
        completed = await gtScheduleJobManager.transition_job_status(
            notice_job_id, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
        )
        assert completed is not None
        total_before = len(await self._all_jobs())
        self._reset_agents(agents)

        commented = await taskService.update_task(
            team_id=team_id, caller_id=bob, task_id=task_id,
            action="comment", note="补一句补充说明",
        )
        assert commented["success"] is True, commented
        await self._drain_bus()

        assert await self._unfinished_jobs(alice) == []
        assert len(await self._all_jobs()) == total_before
        agents[alice].start_consumer_task.assert_not_called()

    async def test_concurrent_ensure_job_same_source_creates_single_job(self, monkeypatch):
        """同一来源两路并发调 `ensure_job`（TASK_EVENT_APPENDED 与 TASK_CHANGED 同时到达）只落一条 job。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()
        payload = ScheduleJobData(agent_task_id=424242)

        results = await asyncio.gather(
            scheduler.ensure_job(bob, ScheduleJobType.TODO_TASK, payload),
            scheduler.ensure_job(bob, ScheduleJobType.TODO_TASK, payload),
        )

        assert all(r is not None for r in results)
        jobs = await self._unfinished_jobs(bob)
        assert len(jobs) == 1
        assert jobs[0].id == results[0].id == results[1].id
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_task_events_enqueued_but_not_started_when_schedule_not_running(self, monkeypatch):
        """调度未 RUNNING（闸门关闭）时，任务事件照常落库 PENDING，但不拉起 consumer；解封 reconcile 后拉起。"""
        agents = await self._enable_scheduler(monkeypatch)
        scheduler._schedule_state = ScheduleState.STOPPED
        team_id, alice, bob = await self._agents_ids()

        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-闸门关闭", stages=[bob])
        assert result["success"] is True, result
        await self._drain_bus()

        jobs = await self._unfinished_jobs(bob)
        assert len(jobs) == 1
        assert jobs[0].status == ScheduleJobStatus.PENDING
        agents[bob].start_consumer_task.assert_not_called()

        scheduler._schedule_state = ScheduleState.RUNNING
        await scheduler.reconcile()
        agents[bob].start_consumer_task.assert_called_once_with()

    async def test_unsubscribe_and_reset_unsubscribe_all_topics(self, monkeypatch):
        """`_unsubscribe` / `_reset` 退订干净（无残留、无重复订阅），重新 startup 后恢复且只投递一次。"""
        agents = await self._enable_scheduler(monkeypatch)
        team_id, alice, bob = await self._agents_ids()

        subscribed = (
            (MessageBusTopic.ROOM_TURN_SCHEDULED, scheduler._on_room_turn_scheduled),
            (MessageBusTopic.TASK_EVENT_APPENDED, scheduler._on_task_event_appended),
        )
        for topic, cb in subscribed:
            assert messageBus._subscribers.get(topic, []).count(cb) == 1

        scheduler._unsubscribe()
        for topic, cb in subscribed:
            assert cb not in messageBus._subscribers.get(topic, [])

        # 退订之后任务事件不再被处理：不产生 job
        result = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-退订后", stages=[bob])
        assert result["success"] is True, result
        await self._drain_bus()
        assert await self._all_jobs() == []
        agents[bob].start_consumer_task.assert_not_called()

        # `_reset()`（shutdown 清理体）同样退订干净
        scheduler.shutdown()
        for topic, cb in subscribed:
            assert cb not in messageBus._subscribers.get(topic, [])

        # 重新 startup：恢复订阅且每个主题只注册一次（无重复投递）
        await scheduler.startup()
        scheduler._schedule_state = ScheduleState.RUNNING
        for topic, cb in subscribed:
            assert messageBus._subscribers.get(topic, []).count(cb) == 1

        result2 = await taskService.create_task(team_id=team_id, creator_id=alice, title="事件-重订阅", stages=[bob])
        assert result2["success"] is True, result2
        await self._drain_bus()
        bob_jobs = await self._unfinished_jobs(bob)
        assert [j.job_data.agent_task_id for j in bob_jobs] == [result2["task_id"]]
        agents[bob].start_consumer_task.assert_called_once_with()
