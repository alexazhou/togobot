from __future__ import annotations

import logging
from datetime import datetime
from typing import Dict, List, Optional

from dal.db import gtRoomManager, gtRoomMessageManager, gtAgentManager, gtScheduleJobManager
from service import messageBus, scheduleJobService
from util import configUtil, i18nUtil
from util import assertUtil
from model.dbModel.gtRoomMessage import GtRoomMessage
from model.dbModel.gtTeam import GtTeam
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtRoom import GtRoom
from constants import (
    RoomState, MessageBusTopic, RoomType, SpecialAgent, OPERATOR_READ_INDEX_KEY, ScheduleJobType,
)
from .messageStore import RoomMessageStore
from .roomScheduler import RoomScheduler

logger = logging.getLogger("service.roomService")


class ChatRoom:
    """聊天室 — facade 角色。

    消息存储委托给 RoomMessageStore，调度逻辑委托给 RoomScheduler。
    """

    SYSTEM_MEMBER_ID = int(SpecialAgent.SYSTEM.value)
    OPERATOR_MEMBER_ID = int(SpecialAgent.OPERATOR.value)

    def __init__(self, team: GtTeam, room: GtRoom):
        self.gt_room: GtRoom = room
        self.gt_team: GtTeam = team
        # 内存运行时态（消息/读游标/_next_seq）是否已与 DB 对齐过。
        # 「读了但 DB 是空的」也算就绪；不能用 `if not self.messages` 代替。
        self._runtime_state_ready: bool = False
        # Operator（人类）的读游标：下一条待读的 seq；None = 尚无游标（新房间/未打开过）。
        #
        # **刻意不放进 `RoomMessageStore._agent_seq_read`**：那份字典是 Agent 排队/注入
        # 逻辑的输入，塞一个非 Agent 的负数键进去会污染「每个键都是一个房间 Agent」这个前提。
        # 这里做层内隔离，只在「导出给外部/持久化」时把两者合并到同一个
        # `agent_read_index` 字典里（#516 的存储口径）。
        self._operator_read_index: int | None = None
        self._store = RoomMessageStore(gt_room=room)
        self._scheduler = RoomScheduler(
            room_key=self.key,
            gt_room=room,
            # 持久化/广播用的是「房间读游标」整体（Agent + Operator），
            # 因此注入合并后的导出函数，而不是 store 的裸字典。
            get_read_index=self.export_agent_read_index,
        )

    # ─── 属性 delegation ─────────────────────────────────────

    @property
    def state(self) -> RoomState:
        return self._scheduler.state

    @property
    def current_turn_agent_id(self) -> int | None:
        """当前发言人 Agent ID；房间不在 SCHEDULING 时为 None。

        与 `to_dict()["current_turn_agent_id"]` 同源（同一 `_build_current_turn_agent_id`），
        单列一个属性是为了让「等房间空闲」这类高频探测不必每次构造整个 dict（#491）。
        """
        return self._build_current_turn_agent_id()

    @property
    def _state(self) -> RoomState:
        return self._scheduler.state

    @property
    def _current_speaker_index(self) -> int | None:
        return self._scheduler.current_speaker_index

    @property
    def _round_count(self) -> int:
        return self._scheduler._round_count

    @property
    def _round_skipped_set(self) -> set[int]:
        return self._scheduler._current_round_skipped_set

    @property
    def current_turn_has_content(self) -> bool:
        return self._scheduler.current_turn_has_content

    @current_turn_has_content.setter
    def current_turn_has_content(self, value: bool) -> None:
        self._scheduler.current_turn_has_content = value

    def has_spoken_in_turn(self, agent_id: int) -> bool:
        """本 agent 自上一次换人以来，是否在本房间写过消息（#307 判定源）。"""
        return self._scheduler.has_spoken(agent_id)

    async def wake_for_unread(self, agent_id: int) -> bool:
        """Turn 结束后，若私聊房间处于 IDLE 且该 agent 仍有未读消息，直接唤醒该 agent。"""
        if (
            self.room_type == RoomType.PRIVATE
            and self.state == RoomState.IDLE
            and agent_id > 0
            and agent_id in self._agent_ids
            and await self.has_unread_messages(agent_id)
        ):
            await self._scheduler.wake_for_unread(agent_id)
            return True
        return False

    async def peek_latest_other_message(self, agent_id: int) -> tuple[str, str, bool]:
        """只读预览本房间最新一条他人未读消息（不推进读游标），返回 `(sender, content, has_attachments)`。"""
        try:
            unread = await self.peek_unread_messages(agent_id)
        except Exception:  # noqa: BLE001 —— 预览失败降级为空，不影响队列展示
            return "", "", False
        others = [m for m in (unread or []) if m.sender_id != agent_id]
        if not others:
            return "", "", False
        latest = others[-1]
        sender = getattr(latest, "sender_display_name", "") or ""
        content = latest.content or ""
        has_attachments = bool(getattr(latest, "attachments", None))
        return sender, content, has_attachments

    @property
    def messages(self) -> List[GtRoomMessage]:
        return self._store.messages

    @property
    def room_id(self) -> int:
        return self.gt_room.id

    @property
    def team_id(self) -> int:
        return self.gt_team.id

    @property
    def name(self) -> str:
        return self.gt_room.name

    @property
    def team_name(self) -> str:
        return self.gt_team.name

    @property
    def room_type(self) -> RoomType:
        return self.gt_room.type

    @property
    def _max_rounds(self) -> int:
        if self.gt_room.max_rounds is not None:
            return self.gt_room.max_rounds
        return configUtil.get_app_config().setting.default_room_max_rounds

    @property
    def initial_topic(self) -> str:
        return self.gt_room.initial_topic

    @property
    def tags(self) -> List[str]:
        return self.gt_room.tags or []

    @property
    def key(self) -> str:
        return f"{self.name}@{self.team_name}"

    @property
    def _agent_ids(self) -> List[int]:
        return self.gt_room.agent_ids

    def get_agent_ids(self, include_system: bool = False) -> List[int]:
        if include_system:
            return list(self._agent_ids)
        return [aid for aid in self._agent_ids if aid != self.SYSTEM_MEMBER_ID]

    def can_post_message(self, sender_id: int) -> bool:
        return sender_id in self._agent_ids or sender_id == self.SYSTEM_MEMBER_ID

    # ─── 调度 delegation ─────────────────────────────────────

    def get_current_turn_agent_id(self) -> int:
        return self._scheduler.get_current_turn_agent_id()

    async def handle_finish_request(self, caller_agent_id: int) -> bool:
        assertUtil.assertNotNull(caller_agent_id, error_message=f"agent_id 不能为空, room={self.key}")
        return await self._scheduler.handle_finish_request(caller_agent_id)

    def cancel_current_turn(self) -> None:
        self._scheduler.cancel_current_turn()

    async def persist_state(self) -> None:
        await self._scheduler.persist_state()

    async def activate_scheduling(self) -> bool:
        if self._scheduler.state != RoomState.INIT:
            return False

        # 未装载就写初始消息，会把有历史的房间当新房间补写 seq=0（线上 bug 根因）
        assertUtil.assertTrue(
            self._runtime_state_ready,
            error_message=f"房间运行时状态未装载，拒绝 activate_scheduling: {self.key}",
            error_code="room_state_not_ready",
        )

        if not self.messages:
            self._scheduler.enter_idle_from_init()
            content = await self.build_initial_system_message()
            await self.add_message(self.SYSTEM_MEMBER_ID, content)
        else:
            await self._scheduler.activate()

        logger.info("[%s] 房间激活: INIT -> %s (agents=%d, max_rounds=%d)",
                     self.key, self._scheduler.state.name, len(self._agent_ids), self._max_rounds)
        return True

    # ─── 消息 ─────────────────────────────────────────────────

    async def get_unread_messages(self, agent_id: int) -> List[GtRoomMessage]:
        new_msgs = await self._store.get_unread(agent_id)
        if self._scheduler.state != RoomState.INIT:
            await self._scheduler.persist_state()
        return new_msgs

    async def peek_unread_messages(self, agent_id: int) -> List[GtRoomMessage]:
        """只读预览未读消息（不推进读游标，供队列摘要展示用）。"""
        return await self._store.peek_unread(agent_id)

    async def has_unread_immediate_messages(self, agent_id: int) -> bool:
        return await self._store.has_unread_immediate_messages(agent_id)

    async def has_unread_messages(self, agent_id: int) -> bool:
        return await self._store.has_unread_messages(agent_id)

    async def add_message(self, sender_id: int, content: str, send_time: datetime | None = None, *,
                          insert_immediately: bool = False,
                          attachments: list[dict] | None = None) -> None:
        """追加一条消息。

        `attachments` 是**服务端已校验并构造好**的附件元信息列表
        （`[{resource_id, filename, mime_type}]`）；调用方不得直接把前端传的
        path/mime 塞进来（校验在 `resourceService.build_chat_attachments`）。
        """
        await self._append_message(sender_id, content, send_time=send_time,
                                   insert_immediately=insert_immediately,
                                   attachments=attachments)

    async def _append_message(
        self, sender_id: int, content: str,
        send_time: datetime | None = None, *,
        update_turn_state: bool = True,
        insert_immediately: bool = False,
        attachments: list[dict] | None = None,
    ) -> None:
        assertUtil.assertTrue(
            self.can_post_message(sender_id),
            error_message=f"sender_id '{sender_id}' is not an agent of room '{self.key}'",
            error_code="sender_not_in_room",
        )
        # 未装载时 _next_seq=0，会从 0 发号与历史 seq 撞车
        assertUtil.assertTrue(
            self._runtime_state_ready,
            error_message=f"房间运行时状态未装载，拒绝写入: {self.key}",
            error_code="room_state_not_ready",
        )
        state = self._scheduler.state

        # insert_immediately 仅限私聊。注意：**不能**再按 state == IDLE 降级。
        # 旧实现在房间 IDLE 时把 immediate 降级成普通消息，导致「Agent 空闲时发督导指令
        # 不唤醒、要等下一次有人说话」的缺陷 —— 恰恰是最需要立即生效的时刻失效。
        if insert_immediately and self.room_type != RoomType.PRIVATE:
            logger.warning("房间 %s 不支持 immediately 消息 (room_type=%s)，降级为普通消息",
                           self.key, self.room_type)
            insert_immediately = False

        agent = await gtAgentManager.get_agent_by_id(sender_id)
        assert agent, f"agent_id '{sender_id}' not found"

        message = GtRoomMessage(room_id=self.room_id, sender_id=sender_id,
                                content=content, send_time=send_time or datetime.now(),
                                insert_immediately=insert_immediately)
        message.attachments = list(attachments) if attachments else None
        message.sender_display_name = agent.display_name

        # 唯一写入路径：插入即分配 seq，无论 insert_immediately 与房间状态。
        await self._store.append_and_assign_seq(message, publish=True)

        # #633：有消息落库 ⇒ 房间不再「不显示」。条件更新（`WHERE hidden = 1`）：
        # 非隐藏房零写入；只在真的清掉了行时才改运行时对象（列表接口读的是运行时快照
        # `gt_room.to_json()`，不同步的话界面会继续显示旧值）。
        # 位置在消息插入**之后** = 「隐藏提交之后落库的消息才算新消息」，以写库顺序为准。
        if await gtRoomManager.clear_room_hidden_on_new_message(self.room_id):
            self.gt_room.hidden = False

        next_agent_id = None
        # 调度推进不再区分 immediate / queued：两者走同一条 on_message。
        # - 房间 IDLE 时，on_message 会把状态切到 SCHEDULING 并返回下一位 AI
        #   ⇒ 普通消息和立即注入消息都能唤醒房间。
        # - 房间已在 SCHEDULING 且当前发言人是 AI 时，sender 是 OPERATOR，
        #   on_message 天然返回 None，不会打断当前 Turn。
        if state != RoomState.INIT and update_turn_state and self._agent_ids:
            next_agent_id = await self._scheduler.on_message(sender_id)

        # #307：消息一旦落地就记「该 agent 本轮在本房间发过言」——**必须在 on_message 之后**，
        # 因为 on_message 在「非 SCHEDULING / IDLE 唤醒」分支会清空本轮记录；否则此处会被它擦掉。
        # finish_job 的判定读这条记录，而不是 `current_turn_has_content`（后者是「调度器当前
        # turn 有没有内容」，房间不在该 agent 的 turn 上时会假 False，造成误报）。
        if sender_id != self.SYSTEM_MEMBER_ID:
            self._scheduler.mark_spoken(sender_id)

        if state == RoomState.INIT:
            return
        if next_agent_id is not None:
            await self._scheduler.persist_state()
            self._scheduler.publish_status(next_agent_id, need_scheduling=True)

    async def escalate_message_to_immediate(self, db_id: int) -> None:
        msg = await self._store.escalate_to_immediate(db_id)
        await gtRoomMessageManager.escalate_message_to_immediate(db_id)
        messageBus.publish(MessageBusTopic.ROOM_MSG_CHANGED, gt_room=self.gt_room, gt_message=msg)
        logger.info("消息升级为 immediately: room=%s, db_id=%d", self.key, db_id)

    async def recall_message(self, db_id: int) -> dict:
        """撤回一条尚未被任何 AI 接收方读取的 Operator 消息（控制房能力）。

        互斥与「先删 DB 再删内存」由 `RoomMessageStore.recall_message` 负责；本方法负责
        调度联动、跨 await 后的未读复检，以及 `ROOM_MSG_REMOVED` 广播。

        返回响应体（不含 `status`），与 WS `message_removed` 载荷同源（后者另加 `gt_room`/`event`）。
        """
        msg = await self._store.recall_message(db_id)

        # 调度联动：仅对「撤回后已无任何未读」的 AI 接收方收敛；仍有未读则保持现有调度
        ai_receivers = [aid for aid in self._agent_ids if aid > 0 and aid != msg.sender_id]
        for agent_id in ai_receivers:
            if await self.has_unread_messages(agent_id):
                continue
            await self._converge_after_recall(agent_id)

        latest_message = await self._latest_message_for_event()
        operator_read_index = self._effective_operator_read_index()
        operator_unread = (
            await gtRoomMessageManager.count_room_messages_since(self.room_id, operator_read_index)
            if operator_read_index is not None else 0
        )
        result = {
            "room_id": self.room_id,
            "message_id": msg.id,
            "seq": msg.seq,
            "latest_message": latest_message,
            "operator_unread": operator_unread,
            "operator_read_index": operator_read_index,
            "agent_read_index": self.export_agent_read_index_str(),
            "state": self.state.name,
            "current_turn_agent_id": self._build_current_turn_agent_id(),
            "need_scheduling": self.state == RoomState.SCHEDULING,
        }
        messageBus.publish(MessageBusTopic.ROOM_MSG_REMOVED, gt_room=self.gt_room, **result)
        return result

    async def _converge_after_recall(self, agent_id: int) -> None:
        """撤回后该 Agent 已无未读：CAS 取消未认领 room job，并把房间收敛回 IDLE。

        判据与取消集合自洽：先 CAS 取消 `PENDING`/`NOTIFIED`/`FAILED`（`CLAIMABLE_JOB_STATUSES`），
        再用同一个未完成口径（`PENDING`/`NOTIFIED`/`RUNNING`/`FAILED`）的 `find_unfinished_job`
        确认只剩 `RUNNING` —— **不直接用 `has_unfinished_room_job()` 当判据**（含 `FAILED`，
        取消完仍拿它判会卡在「不回 IDLE」）。
        若 job 已被 `claim_job` 迁入 `RUNNING`（CAS 取消不到），放弃 IDLE 回退，
        交给 `agentTurnRunner` 的 `ROOM_EMPTY` 分支安全收尾。
        """
        await scheduleJobService.cancel_room_jobs(
            agent_id, self.room_id, reason="control room message recalled",
        )
        still_running = await gtScheduleJobManager.find_unfinished_job(
            agent_id, ScheduleJobType.ROOM_MESSAGE, self.room_id,
        )
        if still_running is not None:
            logger.info(
                "撤回：room job 仍处于 %s，放弃 IDLE 回退交给 consumer 收尾: room=%s, agent_id=%s, job_id=%s",
                still_running.status.name, self.key, agent_id, still_running.id,
            )
            return

        converged = await self._scheduler.converge_after_recall(agent_id)
        if converged:
            # 显式落库：否则热重载后 activate() 按旧 speaker_index 误恢复成 SCHEDULING
            await self.persist_state()

        # 跨 await 复检（load-bearing）：`enqueue_room_job` 按未完成 job 去重，
        # 撤回期间并发写入的新消息可能复用了刚被 CAS 取消的那条 PENDING job ⇒
        # 概率上此时既无 job 也无调度；发现未读必须立即 wake_for_unread 重新拉起。
        if await self.has_unread_messages(agent_id):
            woke = await self.wake_for_unread(agent_id)
            logger.info(
                "撤回后复检发现新未读，重新拉起调度: room=%s, agent_id=%s, woken=%s",
                self.key, agent_id, woke,
            )

    async def _latest_message_for_event(self) -> dict | None:
        """删除后房间内 seq 最大的消息（与 `/rooms/last_messages.json` 元素同形）；无消息时 None。"""
        rows = await gtRoomMessageManager.get_last_messages_by_room_ids([self.room_id])
        if not rows:
            return None
        return rows[0].to_json()

    def _effective_operator_read_index(self) -> int | None:
        """Operator 读游标：运行时内存优先，其次持久化值（与 controller 侧解析口径一致）。"""
        if self._operator_read_index is not None:
            return self._operator_read_index
        persisted = (self.gt_room.agent_read_index or {}).get(OPERATOR_READ_INDEX_KEY)
        if isinstance(persisted, int) and persisted >= 0:
            return persisted
        return None

    def publish_read_status(self) -> None:
        """广播最新读游标，供前端把「已读」消息从浮动待读区移入主流。

        显式传当前发言人而不是 None：`publish_status` 的
        `current_turn_agent_id` 参数缺省即 None，直接调用会把前端正在工作的
        指示器（workingAgent）冲掉，看起来像 Agent 突然停了。
        """
        self._scheduler.publish_status(self._build_current_turn_agent_id(), need_scheduling=False)


    # ─── 运行时状态注入与导出 ─────────────────────────────────

    @property
    def runtime_state_ready(self) -> bool:
        """内存运行时态（消息列表 / 读游标 / `_next_seq`）是否已与 DB 对齐过一次。"""
        return self._runtime_state_ready

    def mark_runtime_state_ready(self) -> None:
        self._runtime_state_ready = True

    def inject_runtime_state(
        self,
        messages: List[GtRoomMessage] | None = None,
        agent_read_index: Dict[str, int] | None = None,
        speaker_index: int | None = None,
    ) -> None:
        # 持久化字典里 `"-1"` 是 Operator 游标，其余键才是 Agent 游标：
        # 拆开后分别注入，store 里保持「只有 Agent 读游标」这条不变量。
        agent_only_index: Dict[str, int] | None = None
        if agent_read_index is not None:
            agent_only_index = {}
            for key, value in agent_read_index.items():
                if str(key) == OPERATOR_READ_INDEX_KEY:
                    try:
                        self._operator_read_index = int(value)
                    except (TypeError, ValueError):
                        # 脏数据（null / 非数字）按「没有游标」处理，不能让它把房间装载打挂
                        self._operator_read_index = None
                else:
                    agent_only_index[str(key)] = value
        # 删除尾部消息后重启：`max(seq) + 1` 可能低于已持久化的 Operator 读游标，
        # 以 `operator_read_index ?? 0` 作为 `_next_seq` 的下界传进 store（与剩余消息
        # 最大值、Agent 读游标取 max），避免新消息拿到已被读过/更小的 seq。
        self._store.inject(
            messages=messages,
            agent_read_index=agent_only_index,
            next_seq_floor=self._operator_read_index if self._operator_read_index is not None else 0,
        )
        if speaker_index is not None:
            self._scheduler._current_speaker_index = speaker_index

    @property
    def operator_read_index(self) -> int | None:
        """Operator 的读游标（下一条待读的 seq）；None = 尚无游标。"""
        return self._operator_read_index

    def mark_operator_read(self, next_seq: int) -> bool:
        """推进 Operator 读游标到 `next_seq`，返回是否真的前进了。

        **只增不减**：并发/乱序到达的「标记已读」请求（多端、或请求晚于切房间到达）
        不会把游标写回旧值 —— 否则已清掉的未读会被重新点亮。
        """
        if not isinstance(next_seq, int) or next_seq < 0:
            return False
        if self._operator_read_index is not None and self._operator_read_index >= next_seq:
            return False
        self._operator_read_index = next_seq
        return True

    def export_agent_read_index(self) -> Dict[int, int]:
        """房间读游标的内部形态（int key）：Agent 游标 + Operator 游标（`-1`）。"""
        index: Dict[int, int] = dict(self._store.get_read_index().items())
        if self._operator_read_index is not None:
            index[int(SpecialAgent.OPERATOR.value)] = self._operator_read_index
        return index

    def export_agent_read_index_str(self) -> Dict[str, int]:
        """读游标的对外形态：key 统一为 str，供 API / WS 事件透传给前端。"""
        return {str(k): v for k, v in self.export_agent_read_index().items()}

    def mark_all_messages_read(self) -> None:
        self._store.mark_all_read()

    def rebuild_state_from_history(self, persisted_speaker_index: int | None = None) -> None:
        if not self._agent_ids:
            return
        self._scheduler.set_current_speaker_index(persisted_speaker_index)

    # ─── 辅助 ─────────────────────────────────────────────────

    def format_log(self) -> str:
        """格式化内存中的聊天记录。

        ⚠️ 内存窗口化后这里**只有最近 WINDOW_SIZE 条**，不是完整历史；
        标题行显式标注，避免看日志的人误以为是全部记录。完整历史走 DB 分页。
        """
        lines = [
            f"=== {self.key} 聊天记录（仅内存最近 {len(self.messages)} 条，"
            f"窗口上限 {RoomMessageStore.WINDOW_SIZE}；完整历史请查 DB 分页）==="
        ]
        for msg in self.messages:
            lines.append(f"[{msg.send_time}] {msg.sender_display_name}: {msg.content}")
        return "\n".join(lines)

    async def build_initial_system_message(self) -> str:
        room_display_name = i18nUtil.extract_i18n_str(
            self.gt_room.i18n.get("display_name") if self.gt_room.i18n else None,
            default=self.name,
        ) or self.name

        agent_ids = [aid for aid in self._agent_ids if aid != self.SYSTEM_MEMBER_ID]
        agents = await gtAgentManager.get_agents_by_ids(agent_ids)
        agent_display_names = [agent.display_name for agent in agents]

        lang = configUtil.get_language()
        separator = "、" if lang == "zh-CN" else ", "
        agent_list_str = separator.join(agent_display_names)
        msg = i18nUtil.t("room_created_msg", room_name=room_display_name, agent_list=agent_list_str)
        initial_topic_text = self._get_room_initial_topic_display_text()
        if initial_topic_text:
            msg += f"\n{i18nUtil.t('room_initial_topic', topic=initial_topic_text)}"
        return msg

    def _get_room_initial_topic_display_text(self) -> str:
        return i18nUtil.extract_i18n_str(
            self.gt_room.i18n.get("initial_topic") if self.gt_room.i18n else None,
            default=self.initial_topic,
        ) or self.initial_topic

    def _build_current_turn_agent_id(self) -> int | None:
        if self._scheduler.state != RoomState.SCHEDULING or not self._agent_ids:
            return None
        return self._scheduler.get_current_turn_agent_id()

    def to_dict(self) -> dict:
        return {
            "gt_room": self.gt_room.to_json(),
            "team_name": self.team_name,
            "state": self._scheduler.state.name,
            "need_scheduling": self._scheduler.state == RoomState.SCHEDULING,
            "current_turn_agent_id": self._build_current_turn_agent_id(),
            "agents": list(self.get_agent_ids()),
            "agent_read_index": self.export_agent_read_index_str(),
        }
