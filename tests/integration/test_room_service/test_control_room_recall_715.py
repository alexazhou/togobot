"""#715 控制房间待读消息撤回 — ChatRoom 编排层集成测试（真实 DB）。

覆盖：撤回成功后 CAS 取消 PENDING/NOTIFIED/FAILED job、skipped 收敛回 IDLE + persist_state、
RUNNING 抢跑不回退、仍有未读保持调度、跨 await 未读复检重新拉起、
窗口外 DB 兜底与 room_id 自校验、`_next_seq` 跨重启下界。
"""
from __future__ import annotations

import asyncio
import os
import sys
from datetime import datetime
from unittest.mock import patch

import pytest

import service.agentService as agentService
import service.ormService as ormService
import service.persistenceService as persistenceService
import service.roomService as roomService
import service.roomService.chatRoom as chat_room_module
import service.scheduleJobService as scheduleJobService
from service import messageBus
from constants import (
    MessageBusTopic,
    RoomState,
    RoomTag,
    ScheduleJobStatus,
    ScheduleJobType,
    SpecialAgent,
)
from dal.db import (
    gtAgentManager,
    gtRoomManager,
    gtRoomMessageManager,
    gtScheduleJobManager,
    gtTeamManager,
)
from exception import TogoException
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtRoomMessage import GtRoomMessage
from model.dbModel.gtScheduleJob import ScheduleJobData
from model.dbModel.gtTeam import GtTeam
from ...base import ServiceTestCase

TEAM = "test_team_recall_715"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")

_AGENT_NAMES = [f"recall_agent_{i}" for i in range(1, 9)]


class TestControlRoomRecall(ServiceTestCase):
    @classmethod
    async def async_setup_class(cls):
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await agentService.startup()  # 确保 SpecialAgent（OPERATOR/SYSTEM）记录存在
        await roomService.startup()

        team = await gtTeamManager.save_team(GtTeam(name=TEAM))
        await gtAgentManager.batch_save_agents(
            team.id,
            [GtAgent(team_id=team.id, name=name, role_template_id=0) for name in _AGENT_NAMES],
        )
        cls.team_id = team.id

    @classmethod
    async def async_teardown_class(cls):
        roomService.shutdown()
        await agentService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    # ─── 夹具 ────────────────────────────────────────────────────────────

    async def _new_control_room(self, agent_name: str):
        agent = await gtAgentManager.get_agent(self.team_id, agent_name)
        assert agent is not None
        room, created = await roomService.get_or_create_control_room(self.team_id, agent.id)
        assert created is True, f"每个用例要用独立 agent，{agent_name} 的控制房已存在"
        return room, agent.id

    async def _drain_room(self, room, agent_id: int) -> None:
        """模拟 Agent 已读完既有消息并结束本轮（房间回到 IDLE、读游标越过历史）。"""
        await room.get_unread_messages(agent_id)
        if room.state == RoomState.SCHEDULING:
            assert await room.handle_finish_request(agent_id) is True
        assert room.state == RoomState.IDLE

    async def _send_from_operator(self, room, content: str):
        await room.add_message(room.OPERATOR_MEMBER_ID, content)
        return room.messages[-1]

    # ─── 1. 成功路径：契约 + 收敛 + 落库 ────────────────────────────────

    async def test_recall_success_payload_db_and_convergence(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[0])
        assert RoomTag.CONTROL.value in room.tags
        await self._drain_room(room, agent_id)
        # Operator 已读到 seq 0（系统消息），尚未读到待撤消息
        room.mark_operator_read(1)
        await room.persist_state()

        target = await self._send_from_operator(room, "待读消息")
        assert room.state == RoomState.SCHEDULING
        job = await scheduleJobService.enqueue_room_job(agent_id, room.room_id)
        assert job is not None and job.status == ScheduleJobStatus.PENDING

        with patch("service.messageBus.publish") as mock_publish:
            result = await room.recall_message(target.id)

        # DB 行物理删除 + 内存窗口移除
        assert await gtRoomMessageManager.get_room_message_by_id(target.id) is None
        assert target.id not in [m.id for m in room.messages]

        # 未认领 job 被 CAS 取消；房间收敛回 IDLE 并落库
        reloaded_job = await scheduleJobService.get_job(job.id)
        assert reloaded_job is not None and reloaded_job.status == ScheduleJobStatus.CANCELLED
        assert room.state == RoomState.IDLE
        assert room.current_turn_agent_id is None
        _, persisted_speaker = await gtRoomManager.get_room_state(room.room_id)
        assert persisted_speaker is None, "收敛回 IDLE 后 speaker_index 必须落库为 None"

        # 响应体字段契约（#716 前端消费）
        assert set(result) == {
            "room_id", "message_id", "seq", "latest_message", "operator_unread",
            "operator_read_index", "agent_read_index", "state",
            "current_turn_agent_id", "need_scheduling",
        }
        assert result["room_id"] == room.room_id
        assert result["message_id"] == target.id
        assert result["seq"] == target.seq
        assert result["operator_unread"] == 0
        assert result["operator_read_index"] == 1
        assert result["state"] == "IDLE"
        assert result["current_turn_agent_id"] is None
        assert result["need_scheduling"] is False
        assert str(agent_id) in result["agent_read_index"]
        latest = result["latest_message"]
        assert latest is not None
        assert latest["seq"] == 0  # 删除后最新一条 = 系统开场消息
        assert latest["attachments"] == []

        # WS 广播：ROOM_MSG_REMOVED，载荷与响应体同源 + gt_room
        removed_calls = [c for c in mock_publish.call_args_list if c.args[0] == MessageBusTopic.ROOM_MSG_REMOVED]
        assert len(removed_calls) == 1
        kwargs = removed_calls[0].kwargs
        assert kwargs["gt_room"] is room.gt_room
        assert kwargs["message_id"] == target.id
        assert kwargs["seq"] == target.seq
        assert kwargs["latest_message"]["seq"] == 0
        assert kwargs["operator_unread"] == 0
        assert kwargs["state"] == "IDLE"

    # ─── 2. CAS 取消 PENDING / NOTIFIED / FAILED ───────────────────────

    async def test_recall_cancels_pending_notified_failed_jobs(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[1])
        await self._drain_room(room, agent_id)
        target = await self._send_from_operator(room, "待读")

        async def _make(status: ScheduleJobStatus):
            job = await gtScheduleJobManager.create_job(
                agent_id, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=room.room_id),
            )
            if status != ScheduleJobStatus.PENDING:
                moved = await gtScheduleJobManager.transition_job_status(
                    job.id, ScheduleJobStatus.PENDING, status,
                )
                assert moved is not None
            return job

        pending = await _make(ScheduleJobStatus.PENDING)
        notified = await _make(ScheduleJobStatus.NOTIFIED)
        failed = await _make(ScheduleJobStatus.FAILED)

        with patch("service.messageBus.publish"):
            await room.recall_message(target.id)

        for job in (pending, notified, failed):
            reloaded = await scheduleJobService.get_job(job.id)
            assert reloaded is not None and reloaded.status == ScheduleJobStatus.CANCELLED, (
                f"job {job.id} 原状态未被 CAS 取消"
            )
        assert room.state == RoomState.IDLE

        # 端到端判据（与 `wait_idle.json` 的 `_probe_room_idle` 同一探测）：
        # 只有 FAILED 也被真取消，`has_unfinished_job` 才为 False ⇒ idle=True。
        from controller import roomController
        probe = await roomController._probe_room_idle(room.room_id, 0)
        assert probe["has_unfinished_job"] is False, probe
        assert probe["state"] == "IDLE", probe
        assert probe["idle"] is True, probe

    async def test_recall_does_not_rollback_when_job_already_running(self):
        """抢跑：job 已被 claim_job 迁入 RUNNING ⇒ 放弃 IDLE 回退，交给 consumer 收尾。"""
        room, agent_id = await self._new_control_room(_AGENT_NAMES[2])
        await self._drain_room(room, agent_id)
        target = await self._send_from_operator(room, "待读")
        job = await gtScheduleJobManager.create_job(
            agent_id, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=room.room_id),
        )
        claimed = await gtScheduleJobManager.transition_job_status(
            job.id, ScheduleJobStatus.PENDING, ScheduleJobStatus.RUNNING,
        )
        assert claimed is not None

        with patch("service.messageBus.publish"):
            result = await room.recall_message(target.id)

        reloaded = await scheduleJobService.get_job(job.id)
        assert reloaded is not None and reloaded.status == ScheduleJobStatus.RUNNING
        assert room.state == RoomState.SCHEDULING
        assert room.current_turn_agent_id == agent_id
        assert result["state"] == "SCHEDULING"
        assert result["current_turn_agent_id"] == agent_id

    # ─── 3. 仍有未读：保持调度不动 ─────────────────────────────────────

    async def test_recall_with_remaining_unread_keeps_job_and_scheduling(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[3])
        await self._drain_room(room, agent_id)
        room.mark_operator_read(1)
        await room.persist_state()

        first = await self._send_from_operator(room, "m1")
        second = await self._send_from_operator(room, "m2")
        job = await scheduleJobService.enqueue_room_job(agent_id, room.room_id)
        assert job is not None

        with patch("service.messageBus.publish"):
            result = await room.recall_message(first.id)

        reloaded = await scheduleJobService.get_job(job.id)
        assert reloaded is not None and reloaded.status == ScheduleJobStatus.PENDING
        assert room.state == RoomState.SCHEDULING
        assert room.current_turn_agent_id == agent_id
        # 权威读数：m2 仍未被 Operator 读到 ⇒ 1 条未读；最新消息是 m2
        assert result["operator_unread"] == 1
        assert result["latest_message"]["id"] == second.id
        assert result["state"] == "SCHEDULING"
        assert result["need_scheduling"] is True

    # ─── 4. 跨 await 复检：并发新消息仍被重新拉起 ─────────────────────

    async def test_recall_recheck_wakes_when_new_message_arrives_during_cancel(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[4])
        await self._drain_room(room, agent_id)
        target = await self._send_from_operator(room, "待撤回")
        job = await scheduleJobService.enqueue_room_job(agent_id, room.room_id)
        assert job is not None

        real_cancel = scheduleJobService.cancel_room_jobs
        injected: dict = {}

        async def _cancel_then_new_message(aid, rid, **kwargs):
            cancelled = await real_cancel(aid, rid, **kwargs)
            # 撤回期间并发写入新消息
            await room.add_message(room.OPERATOR_MEMBER_ID, "并发新消息")
            injected["msg"] = room.messages[-1]
            return cancelled

        # 真实订阅者（`schedulerService._on_room_status_changed` → `ensure_job` 的落库段）：
        # need_scheduling=True ⇒ `enqueue_room_job`，去重口径 = 未完成 job（真实 DB 去重）。
        async def _ensure_job_on_status(msg):
            if msg.payload.get("need_scheduling") is not True:
                return
            await scheduleJobService.enqueue_room_job(
                msg.payload["current_turn_agent_id"], msg.payload["gt_room"].id,
            )

        seen: list[tuple] = []

        def _record(msg):
            seen.append((msg.topic, msg.payload))

        messageBus.subscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _ensure_job_on_status)
        messageBus.subscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _record)
        messageBus.subscribe(MessageBusTopic.ROOM_MSG_REMOVED, _record)
        new_job = None
        try:
            with patch.object(
                chat_room_module.scheduleJobService, "cancel_room_jobs", new=_cancel_then_new_message,
            ):
                result = await room.recall_message(target.id)
            # 消息总线回调经 call_soon 投递 ⇒ 等新 job 真实落库
            for _ in range(300):
                new_job = await gtScheduleJobManager.find_unfinished_job(
                    agent_id, ScheduleJobType.ROOM_MESSAGE, room.room_id,
                )
                if new_job is not None:
                    break
                await asyncio.sleep(0.01)
        finally:
            messageBus.unsubscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _ensure_job_on_status)
            messageBus.unsubscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _record)
            messageBus.unsubscribe(MessageBusTopic.ROOM_MSG_REMOVED, _record)

        # 旧 job 已被 CAS 取消
        reloaded = await scheduleJobService.get_job(job.id)
        assert reloaded is not None and reloaded.status == ScheduleJobStatus.CANCELLED
        # 复检发现新未读 → wake_for_unread → ROOM_STATUS_CHANGED(need_scheduling=True)
        #   → 去重未命中（旧 job 已 CANCELLED）⇒ 真实新建一条 PENDING job
        assert new_job is not None, "复检未重新拉起调度：缺 need_scheduling=True 的新 job"
        assert new_job.id != job.id and new_job.status == ScheduleJobStatus.PENDING
        assert room.state == RoomState.SCHEDULING
        assert room.current_turn_agent_id == agent_id
        assert result["state"] == "SCHEDULING"
        assert result["need_scheduling"] is True
        assert result["latest_message"]["id"] == injected["msg"].id

        status_events = [p for t, p in seen if t == MessageBusTopic.ROOM_STATUS_CHANGED
                         and p.get("need_scheduling") is True
                         and p.get("current_turn_agent_id") == agent_id]
        assert status_events, "撤回后复检未发布 need_scheduling=True 的房间状态"
        removed_events = [p for t, p in seen if t == MessageBusTopic.ROOM_MSG_REMOVED]
        assert len(removed_events) == 1
        assert removed_events[0]["need_scheduling"] is True
        assert removed_events[0]["latest_message"]["id"] == injected["msg"].id
        # 新消息确实未读
        assert await room.has_unread_messages(agent_id) is True

    # ─── 5. 窗口外 DB 兜底 + 跨房自校验 ─────────────────────────────────

    async def test_recall_db_fallback_for_message_outside_memory_window(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[5])
        await self._drain_room(room, agent_id)
        # 直接落库一条不在内存窗口里的消息（模拟窗口淘汰）
        ghost = await gtRoomMessageManager.append_room_message(
            room_id=room.room_id,
            sender_id=room.OPERATOR_MEMBER_ID,
            content="窗口外消息",
            send_time=datetime.now(),
            seq=1,
        )
        assert ghost.id not in [m.id for m in room.messages]

        with patch("service.messageBus.publish"):
            result = await room.recall_message(ghost.id)

        assert result["message_id"] == ghost.id
        assert result["seq"] == 1
        assert await gtRoomMessageManager.get_room_message_by_id(ghost.id) is None
        # 内存窗口未被塞回（仍是系统消息一条）
        assert [m.seq for m in room.messages] == [0]

    async def test_recall_rejects_message_of_another_room(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[6])
        await self._drain_room(room, agent_id)

        other_agent = await gtAgentManager.get_agent(self.team_id, _AGENT_NAMES[0])
        other_room = roomService.get_room(
            (await gtRoomManager.get_operator_control_room(self.team_id, other_agent.id)).id
        )
        other_msg = other_room.messages[-1]

        with pytest.raises(TogoException) as exc:
            await room.recall_message(other_msg.id)

        assert exc.value.error_code == "message_not_found"
        assert await gtRoomMessageManager.get_room_message_by_id(other_msg.id) is not None

    # ─── 6. _next_seq 跨重启下界 ────────────────────────────────────────

    async def test_next_seq_floor_survives_restart_after_tail_recall(self):
        room, agent_id = await self._new_control_room(_AGENT_NAMES[7])
        await self._drain_room(room, agent_id)  # agent 游标 = 1
        room.mark_operator_read(1)
        await room.persist_state()

        await self._send_from_operator(room, "m1")  # seq 1
        tail = await self._send_from_operator(room, "m2")  # seq 2
        room.mark_operator_read(3)  # Operator 已读到 seq 2 之后
        await room.persist_state()

        with patch("service.messageBus.publish"):
            await room.recall_message(tail.id)  # 删掉尾部 seq=2；剩余 max(seq)=1

        gt_team = await gtTeamManager.get_team_by_id(self.team_id)
        gt_room = await gtRoomManager.get_room_by_id(room.room_id)
        reloaded = await roomService.load_room_with_state(gt_team=gt_team, gt_room=gt_room)

        assert [m.seq for m in reloaded.messages] == [0, 1]
        assert reloaded.operator_read_index == 3
        assert reloaded.runtime_state_ready is True

        await reloaded.add_message(reloaded.OPERATOR_MEMBER_ID, "重启后的新消息")
        assert reloaded.messages[-1].seq == 3, (
            "删除尾部消息后重启，新消息 seq 不得低于已持久化的 Operator 读游标（3）"
        )
