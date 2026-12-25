"""基于第一性原理简化房间调度（RoomScheduler & SchedulerService）核心回归测试。

覆盖设计文档 §5.2 的 5 项核心验收判据：
1. 状态与 Job 同步不变量（add_message / finish_job / recall_message / cancel_current_turn）
2. Stop / max_rounds 保留未读与重启 reconcile() 不自启
3. 发言后加急插话不冲刷本回合发言门禁
4. 行动中交错发言的完整读取与自身消息前 20 字压缩（且纯自身消息不唤醒自己）
5. 私聊连续多轮不闪断（全程无 IDLE 广播、新 PENDING job 同步创建）
"""

from __future__ import annotations

import os
import sys
from unittest.mock import AsyncMock, MagicMock, patch

from constants import (
    MessageBusTopic,
    RoomState,
    RoomType,
    ScheduleJobStatus,
    ScheduleJobType,
    ScheduleState,
)
from dal.db import gtAgentManager, gtRoomManager, gtScheduleJobManager, gtTeamManager
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtTeam import GtTeam
from service import (
    agentService,
    messageBus,
    ormService,
    persistenceService,
    roomService,
    scheduleJobService,
    schedulerService,
)
from service.agentService import promptBuilder
from service.funcToolService.tools import finish_job
from service.roomService.core import ToolCallContext
from ...base import ServiceTestCase

TEAM = "sched_simplify_team"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


class TestRoomSchedulerSimplified(ServiceTestCase):
    """简化房间调度状态机与同步调度钩子的端到端回归测试。"""

    @classmethod
    async def async_setup_class(cls):
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await agentService.startup()
        await roomService.startup()
        await schedulerService.startup()

        team = await gtTeamManager.save_team(GtTeam(name=TEAM))
        await gtAgentManager.batch_save_agents(
            team.id,
            [
                GtAgent(team_id=team.id, name="alice", role_template_id=0),
                GtAgent(team_id=team.id, name="bob", role_template_id=0),
            ],
        )
        cls.team_id = team.id

    @classmethod
    async def async_teardown_class(cls):
        schedulerService.shutdown()
        roomService.shutdown()
        await agentService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    async def _agent_id(self, name: str) -> int:
        agent = await gtAgentManager.get_agent(self.team_id, name)
        assert agent is not None and agent.id is not None
        return agent.id

    async def _assert_room_job_invariants(self, room: roomService.ChatRoom) -> None:
        """断言状态与 schedule_jobs 同步不变量。"""
        _, db_speaker_index = await gtRoomManager.get_room_state(room.room_id)
        if room.state == RoomState.SCHEDULING:
            turn_aid = room.current_turn_agent_id
            assert turn_aid is not None
            assert db_speaker_index is not None
            job = await gtScheduleJobManager.find_unfinished_job(
                turn_aid, ScheduleJobType.ROOM_MESSAGE, room.room_id,
            )
            assert job is not None, (
                f"SCHEDULING 房间 {room.key} 缺少 ({turn_aid}, {room.room_id}) 的未完成 ROOM_MESSAGE job"
            )
        elif room.state == RoomState.IDLE:
            assert room._current_speaker_index is None
            assert db_speaker_index is None
            for aid in room.get_agent_ids():
                if aid <= 0:
                    continue
                unclaimed = await gtScheduleJobManager.find_unfinished_job(
                    aid, ScheduleJobType.ROOM_MESSAGE, room.room_id,
                )
                if unclaimed is not None:
                    assert unclaimed.status == ScheduleJobStatus.RUNNING, (
                        f"IDLE 房间 {room.key} 存在未认领 job: {unclaimed.id} ({unclaimed.status})"
                    )

    async def test_state_and_job_sync_invariants_across_lifecycle(self):
        """判据 1：add_message / finish_job / recall_message / cancel_current_turn 后不变量恒成立。"""
        alice_id = await self._agent_id("alice")
        mock_agent = MagicMock()
        mock_agent.status = MagicMock()
        mock_agent._aio_consumer_task = None

        with patch("service.schedulerService.agentService.get_agent", return_value=mock_agent):
            room, _ = await roomService.get_or_create_control_room(self.team_id, alice_id)
            # 注册同步钩子时消费掉初始系统消息并推到 IDLE
            await scheduleJobService.cancel_room_jobs(alice_id, room.room_id, reason="test init")
            await room.get_unread_messages(alice_id)
            assert await room.handle_finish_request(alice_id) is True
            await self._assert_room_job_invariants(room)
            assert room.state == RoomState.IDLE

            # 1) add_message 唤醒：同步落库 SCHEDULING + PENDING job
            await room.add_message(room.OPERATOR_MEMBER_ID, "任务 1")
            assert room.state == RoomState.SCHEDULING
            await self._assert_room_job_invariants(room)

            # 2) recall_message 撤回最后一条未读：自动取消 job 并回到 IDLE
            msg_id = room.messages[-1].id
            await room.recall_message(msg_id)
            assert room.state == RoomState.IDLE
            await self._assert_room_job_invariants(room)

            # 3) 再次发消息唤醒 → 认领 → 发言 → finish_job 正常收敛回 IDLE
            await room.add_message(room.OPERATOR_MEMBER_ID, "任务 2")
            await self._assert_room_job_invariants(room)
            job = await gtScheduleJobManager.find_unfinished_job(
                alice_id, ScheduleJobType.ROOM_MESSAGE, room.room_id,
            )
            assert job is not None
            claimed = await scheduleJobService.claim_job(job)
            assert claimed is not None
            await room.get_unread_messages(alice_id)
            room.mark_turn_baseline(alice_id)
            await room.add_message(alice_id, "收到任务 2")

            res = await finish_job(
                job_id=claimed.id,
                _context=ToolCallContext(agent_id=alice_id, team_id=self.team_id),
            )
            assert res["success"] is True, res
            assert room.state == RoomState.IDLE
            await self._assert_room_job_invariants(room)

            # 4) 再次唤醒 → cancel_current_turn 人工停止
            await room.add_message(room.OPERATOR_MEMBER_ID, "任务 3")
            await self._assert_room_job_invariants(room)
            await scheduleJobService.cancel_room_jobs(alice_id, room.room_id, reason="user stop")
            room.cancel_current_turn()
            await room.persist_state()
            assert room.state == RoomState.IDLE
            await self._assert_room_job_invariants(room)

    async def test_stop_preserves_unread_and_reconcile_stays_idle(self):
        """判据 2：控制房连发 2 条排队消息 → Stop → 未读保留、可撤回与升级、reconcile 后保持 IDLE。"""
        bob_id = await self._agent_id("bob")
        mock_agent = MagicMock()
        mock_agent._aio_consumer_task = None

        with patch("service.schedulerService.agentService.get_agent", return_value=mock_agent):
            room, _ = await roomService.get_or_create_control_room(self.team_id, bob_id)
            await scheduleJobService.cancel_room_jobs(bob_id, room.room_id, reason="test init")
            await room.get_unread_messages(bob_id)
            await room.handle_finish_request(bob_id)
            assert room.state == RoomState.IDLE

            read_before = room._store.get_read_index().get(bob_id, 0)
            await room.add_message(room.OPERATOR_MEMBER_ID, "排队消息 1")
            m1_id = room.messages[-1].id
            await room.add_message(room.OPERATOR_MEMBER_ID, "排队消息 2")
            m2_id = room.messages[-1].id

            # 模拟人工点击 Stop
            await scheduleJobService.cancel_room_jobs(bob_id, room.room_id, reason="user stop")
            room.cancel_current_turn()
            await room.persist_state()
            assert room.state == RoomState.IDLE

            # 1) 读游标未被推进，两条消息仍在待读列表
            assert room._store.get_read_index().get(bob_id, 0) == read_before
            unread = await room.peek_unread_messages(bob_id)
            assert [m.id for m in unread] == [m1_id, m2_id]

            # 2) 升级与撤回均成功
            await room.escalate_message_to_immediate(m1_id)
            assert await room.has_unread_immediate_messages_from_other(bob_id) is True
            recalled = await room.recall_message(m2_id)
            assert recalled["message_id"] == m2_id

            # 3) reconcile() 后房间保持 IDLE，不给 IDLE 房间补建 job
            schedulerService._schedule_state = ScheduleState.STOPPED
            await schedulerService.reconcile(team_name=TEAM)
            assert room.state == RoomState.IDLE
            assert await gtScheduleJobManager.find_unfinished_job(
                bob_id, ScheduleJobType.ROOM_MESSAGE, room.room_id,
            ) is None

    async def test_immediate_inject_after_speaking_does_not_clear_turn_gate(self):
        """判据 3：Agent 发言后同回合安全边界注入加急消息，has_spoken_in_turn 仍为 True，finish_job 正常结单。"""
        alice_id = await self._agent_id("alice")
        mock_agent = MagicMock()
        mock_agent._aio_consumer_task = None

        await self.create_room(
            TEAM, "gate_imm_room", ["OPERATOR", "alice"],
            room_type=RoomType.PRIVATE, max_rounds=-1,
        )
        room = roomService.get_room_by_key(f"gate_imm_room@{TEAM}")
        with patch("service.schedulerService.agentService.get_agent", return_value=mock_agent):
            await room.activate_scheduling()
            job = await gtScheduleJobManager.find_unfinished_job(
                alice_id, ScheduleJobType.ROOM_MESSAGE, room.room_id,
            )
            assert job is not None
            claimed = await scheduleJobService.claim_job(job)
            assert claimed is not None

            # 认领读取并设回合基准线
            await room.get_unread_messages(alice_id)
            room.mark_turn_baseline(alice_id)
            assert room.has_spoken_in_turn(alice_id) is False

            # Agent 发言
            await room.add_message(alice_id, "我已开始处理")
            assert room.has_spoken_in_turn(alice_id) is True

            # 同回合中 Operator 发加急插话，安全边界调用 get_unread_messages（不改基准线）
            await room.add_message(room.OPERATOR_MEMBER_ID, "补充一点要求", insert_immediately=True)
            assert await room.has_unread_immediate_messages_from_other(alice_id) is True
            injected = await room.get_unread_messages(alice_id)
            assert any(m.content == "补充一点要求" for m in injected)

            # 发言门禁仍为 True，finish_job(confirm_no_need_talk=False) 放行
            assert room.has_spoken_in_turn(alice_id) is True
            res = await finish_job(
                job_id=claimed.id,
                confirm_no_need_talk=False,
                _context=ToolCallContext(agent_id=alice_id, team_id=self.team_id),
            )
            assert res["success"] is True, res

    async def test_interleaved_messages_preserve_order_and_compress_own_message(self):
        """判据 4：行动中 B 与 A 交错发言不改读游标；下一轮完整读取并压缩自身消息为前 20 字；纯自身消息不唤醒自己。"""
        alice_id = await self._agent_id("alice")
        bob_id = await self._agent_id("bob")
        mock_agent = MagicMock()
        mock_agent._aio_consumer_task = None

        await self.create_room(
            TEAM, "interleave_room", ["alice", "bob"],
            room_type=RoomType.PRIVATE, max_rounds=-1,
        )
        room = roomService.get_room_by_key(f"interleave_room@{TEAM}")
        with patch("service.schedulerService.agentService.get_agent", return_value=mock_agent):
            await room.activate_scheduling()
            # Alice 读完初始消息（read_seq[alice] = 1）
            await room.get_unread_messages(alice_id)
            assert room._store.get_read_index()[alice_id] == 1

            # 场景 A：只有 Alice 自己发言（seq=1），无他人消息 → has_unread_messages_from_other(alice) == False
            await room.add_message(alice_id, "这是我自己发的一条超过二十个字的测试消息内容用来验证截断")
            assert room._store.get_read_index()[alice_id] == 1, "写入消息不得修改读游标"
            assert await room.has_unread_messages_from_other(alice_id) is False

            # 先推进一轮清理掉纯自身消息测试
            await room.get_unread_messages(alice_id)
            read_after_clean = room._store.get_read_index()[alice_id]

            # 场景 B：行动期间 Bob 先发言，随后 Alice 发言
            await room.add_message(bob_id, "Bob 的完整消息内容")
            own_long = "一二三四五六七八九十一二三四五六七八九十多余尾部"
            await room.add_message(alice_id, own_long)
            assert room._store.get_read_index()[alice_id] == read_after_clean
            assert await room.has_unread_messages_from_other(alice_id) is True

            # 下一轮 Alice 读取未读：按 seq 顺序包含 Bob 完整消息 + Alice 压缩消息
            unread = await room.get_unread_messages(alice_id)
            assert len(unread) == 2
            assert unread[0].sender_id == bob_id
            assert unread[1].sender_id == alice_id

            yaml_text = promptBuilder.build_room_messages_yaml(room.name, unread, alice_id)
            bob_pos = yaml_text.find("Bob 的完整消息内容")
            own_compressed = f"{own_long[:20]}...（自己的消息，已省略）"
            own_pos = yaml_text.find(own_compressed)
            assert bob_pos >= 0 and own_pos > bob_pos, yaml_text
            assert "多余尾部" not in yaml_text

    async def test_private_room_continuous_turns_without_idle_flicker(self):
        """判据 5：私聊运行期间 Operator 发新普通消息 → finish_job 全程无 IDLE 广播，新 PENDING job 同步创建。"""
        alice_id = await self._agent_id("alice")
        mock_agent = MagicMock()
        mock_agent._aio_consumer_task = None

        await self.create_room(
            TEAM, "no_flicker_room", ["OPERATOR", "alice"],
            room_type=RoomType.PRIVATE, max_rounds=-1,
        )
        room = roomService.get_room_by_key(f"no_flicker_room@{TEAM}")
        with patch("service.schedulerService.agentService.get_agent", return_value=mock_agent):
            await room.activate_scheduling()
            first_job = await gtScheduleJobManager.find_unfinished_job(
                alice_id, ScheduleJobType.ROOM_MESSAGE, room.room_id,
            )
            assert first_job is not None
            claimed = await scheduleJobService.claim_job(first_job)
            assert claimed is not None

            await room.get_unread_messages(alice_id)
            room.mark_turn_baseline(alice_id)
            await room.add_message(alice_id, "第一轮回复")

            # Agent 尚未 finish_job 期间，Operator 又发了一条普通消息
            await room.add_message(room.OPERATOR_MEMBER_ID, "追加一个新问题")

            status_events: list[dict] = []

            def _capture(msg):
                if msg.payload.get("gt_room") is room.gt_room:
                    status_events.append(dict(msg.payload))

            messageBus.subscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _capture)
            try:
                res = await finish_job(
                    job_id=claimed.id,
                    _context=ToolCallContext(agent_id=alice_id, team_id=self.team_id),
                )
            finally:
                messageBus.unsubscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _capture)

            assert res["success"] is True, res
            assert room.state == RoomState.SCHEDULING
            assert room.current_turn_agent_id == alice_id
            # 全程未出现 state == IDLE 的闪烁广播
            assert all(ev.get("state") != RoomState.IDLE for ev in status_events), status_events
            # 新的 PENDING job 已同步创建（且 id 不同于刚结单的 first_job）
            next_job = await gtScheduleJobManager.find_unfinished_job(
                alice_id, ScheduleJobType.ROOM_MESSAGE, room.room_id,
            )
            assert next_job is not None
            assert next_job.id != first_job.id
            assert next_job.status == ScheduleJobStatus.PENDING
