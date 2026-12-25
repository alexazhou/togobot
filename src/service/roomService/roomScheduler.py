"""房间调度状态机：基于他人未读消息游标与持棒指针的精简状态机。"""

from __future__ import annotations

import logging
from typing import Awaitable, Callable, Dict, Optional

from constants import EmployStatus, MessageBusTopic, RoomState, RoomType, SpecialAgent
from dal.db import gtAgentManager, gtRoomManager
from model.dbModel.gtRoom import GtRoom
from service import messageBus
from util import configUtil

logger = logging.getLogger("service.roomService")

RoomScheduleHook = Callable[[int, int], Awaitable[None]]  # (agent_id, room_id) -> None
_room_schedule_hook: RoomScheduleHook | None = None


def set_room_schedule_hook(hook: RoomScheduleHook | None) -> None:
    """注册或清除房间调度同步钩子（由 schedulerService.startup / _unsubscribe 调用）。"""
    global _room_schedule_hook
    _room_schedule_hook = hook


async def notify_room_schedule(agent_id: int, room_id: int) -> None:
    """同步通知调度器为 (agent_id, room_id) 入队并拉起 ROOM_MESSAGE job。"""
    if _room_schedule_hook is not None:
        await _room_schedule_hook(agent_id, room_id)


class RoomScheduler:
    """房间调度状态机。

    ChatRoom 持有 RoomScheduler 实例，将调度逻辑委托给它。
    核心不变量：
    - 仅维护 3 个状态字段：`_state`、`_current_speaker_index`、`_round_count`；
    - 他人未读消息（`has_unread_messages_from_other`）是调度的唯一真值；
    - 激活后 `_current_speaker_index is not None` ⇔ `SCHEDULING`，`None` ⇔ `IDLE`。
    """

    OPERATOR_MEMBER_ID = int(SpecialAgent.OPERATOR.value)
    SYSTEM_MEMBER_ID = int(SpecialAgent.SYSTEM.value)

    def __init__(
        self,
        *,
        room_key: str,
        gt_room: GtRoom,
        get_read_index: Callable[[], Dict[int, int]],
        has_unread_messages_from_other: Callable[[int], Awaitable[bool]],
        on_turn_reset: Callable[[int | None], None] | None = None,
    ):
        self._key: str = room_key
        self._gt_room: GtRoom = gt_room
        self._get_read_index = get_read_index
        self._has_unread_messages_from_other = has_unread_messages_from_other
        self._on_turn_reset = on_turn_reset

        self._current_speaker_index: int | None = None
        self._round_count: int = 0
        self._state: RoomState = RoomState.INIT

    # ─── 外部可读属性 ──────────────────────────────────────

    @property
    def state(self) -> RoomState:
        return self._state

    @property
    def current_speaker_index(self) -> int | None:
        """当前发言人索引（供持久化等外部使用）。IDLE 时为 None。"""
        return self._current_speaker_index

    def _reset_turn_baseline(self, baseline_seq: int | None = None) -> None:
        if self._on_turn_reset is not None:
            self._on_turn_reset(baseline_seq)

    def set_current_speaker_index(self, index: int | None = None) -> None:
        """从持久化数据恢复发言位，重置轮次计数与发言基准线。"""
        self._round_count = 0
        if index is not None and 0 <= index < len(self._gt_room.agent_ids):
            self._current_speaker_index = index
        else:
            self._current_speaker_index = None
        self._reset_turn_baseline(None)

    def _effective_max_rounds(self) -> int:
        if self._gt_room.max_rounds is not None:
            return self._gt_room.max_rounds
        return configUtil.get_app_config().setting.default_room_max_rounds

    def _exceeds_max_rounds(self) -> bool:
        """仅对 GROUP 房间且 max_rounds > 0 生效；PRIVATE / 控制房不受轮次上限截断。"""
        if self._gt_room.type != RoomType.GROUP:
            return False
        max_rounds = self._effective_max_rounds()
        return max_rounds > 0 and self._round_count >= max_rounds

    async def _is_dispatchable(self, agent_id: int) -> bool:
        """一个成员可被调度的充要条件：正整数 AI + 非离职（OFF_BOARD） + 有他人未读消息。"""
        if agent_id <= 0:
            return False
        gt_agent = await gtAgentManager.get_agent_by_id(agent_id)
        if gt_agent is not None and gt_agent.employ_status == EmployStatus.OFF_BOARD:
            return False
        return await self._has_unread_messages_from_other(agent_id)

    def _enter_idle(self) -> None:
        """将房间切回 IDLE 并发布状态事件（若此前处于 SCHEDULING）。"""
        was_scheduling = self._state == RoomState.SCHEDULING
        self._current_speaker_index = None
        self._state = RoomState.IDLE
        if was_scheduling:
            logger.info("房间 %s 停止调度", self._key)
            self.publish_status(current_turn_agent_id=None)

    async def _find_next_dispatchable(self, *, start_offset: int) -> int | None:
        """从 (current_speaker_index + start_offset) 开始顺时针扫描一圈 agent_ids，
        返回第一个「正整数 AI + 非 OFF_BOARD + has_unread_messages_from_other(agent_id) == True」的成员 ID。
        若群聊达到 max_rounds 或全员均无他人未读消息，切回 IDLE 并返回 None。
        """
        n = len(self._gt_room.agent_ids)
        if n == 0:
            self._enter_idle()
            return None

        base = self._current_speaker_index if self._current_speaker_index is not None else 0
        for step in range(n):
            idx = (base + start_offset + step) % n
            # 绕回起点时轮次 +1（首次从 IDLE 唤醒 start_offset=0 起跑不计绕回）
            if (base + start_offset + step) >= n and idx == 0:
                self._round_count += 1

            if self._exceeds_max_rounds():
                self._enter_idle()
                return None

            agent_id = self._gt_room.agent_ids[idx]
            if await self._is_dispatchable(agent_id):
                self._current_speaker_index = idx
                self._state = RoomState.SCHEDULING
                return agent_id

        self._enter_idle()
        return None

    # ─── turn 生命周期 ──────────────────────────────────────

    async def handle_finish_request(self, caller_agent_id: int) -> bool:
        """处理 Agent 的结束发言请求：校验 → 重置基准线 → 顺时针推进 → 持久化 + 广播 + 同步调度。"""
        if self._state == RoomState.INIT:
            logger.warning("房间 %s 仍处于 INIT，收到结束行动请求", self._key)
        if self._state != RoomState.SCHEDULING:
            return False

        current_id = self.get_current_turn_agent_id()
        current_name = gtAgentManager.get_agent_name(current_id)
        if caller_agent_id != current_id:
            logger.warning(
                "房间 %s 拒绝结束行动申请：agent=%s 并非当前发言人 agent=%s",
                self._key, gtAgentManager.get_agent_name(caller_agent_id), current_name,
            )
            return False

        logger.info(
            "房间 %s 由 agent=%s 结束行动 (speaker_index=%s/%d, round_count=%d)",
            self._key, current_name,
            self._current_speaker_index, len(self._gt_room.agent_ids), self._round_count,
        )

        self._reset_turn_baseline(None)
        next_id = await self._find_next_dispatchable(start_offset=1)
        await self.persist_state()
        if next_id is not None:
            self.publish_status(next_id)
            await notify_room_schedule(next_id, self._gt_room.id)
        return True

    def enter_idle_from_init(self) -> None:
        """从 INIT 静默切到 IDLE（供空房间写入首条系统消息前解冻，不提前发多余广播）。"""
        if self._state == RoomState.INIT:
            self._state = RoomState.IDLE

    async def activate(self) -> None:
        """激活：退出 INIT 冻结态，按持久化的 speaker_index 还原为 IDLE 或 SCHEDULING。

        仅还原房间状态并广播，不调用 `_room_schedule_hook`：启动/重载期的 job 对账与拉起
        由 `schedulerService.start_scheduling -> reconcile` 统一完成。
        """
        if self._current_speaker_index is None:
            self._state = RoomState.IDLE
            self.publish_status(current_turn_agent_id=None)
            return

        self._state = RoomState.SCHEDULING
        next_id = await self._find_next_dispatchable(start_offset=0)
        if next_id is not None:
            self.publish_status(current_turn_agent_id=next_id)

    def cancel_current_turn(self) -> None:
        """人工停止 → IDLE（保留真实读游标）。"""
        if self._state != RoomState.SCHEDULING:
            return
        self._reset_turn_baseline(None)
        self._current_speaker_index = None
        self._state = RoomState.IDLE
        logger.info("房间 %s 当前 turn 被人工停止，切回 IDLE 等待新消息唤醒", self._key)
        self.publish_status(current_turn_agent_id=None)

    async def on_message(self, sender_id: int, *, baseline_seq: int | None = None) -> Optional[int]:
        """收到消息时更新调度状态：仅在非 SCHEDULING（IDLE）时从头顺时针选首位待调度 Agent。"""
        if self._state != RoomState.SCHEDULING:
            logger.info(
                "检测到房间 %s 的活动 (agent=%s)，重置轮次计数器并唤醒房间",
                self._key, gtAgentManager.get_agent_name(sender_id),
            )
            self._reset_turn_baseline(baseline_seq)
            self._round_count = 0
            self._current_speaker_index = None
            return await self._find_next_dispatchable(start_offset=0)

        return None

    def is_idle(self) -> bool:
        return self._state == RoomState.IDLE

    def get_current_turn_agent_id(self) -> int:
        assert self._gt_room.agent_ids, f"房间 {self._key} 没有任何参与者"
        idx = self._current_speaker_index if self._current_speaker_index is not None else 0
        return self._gt_room.agent_ids[idx]

    # ─── 外部动作 ───────────────────────────────────────────

    def publish_status(self, current_turn_agent_id: int | None = None) -> None:
        """广播房间状态，不推送 INIT 状态。

        payload 中始终附带 `agent_read_index`（key 为 str）及派生字段 `need_scheduling`。
        """
        if self._state == RoomState.INIT:
            return
        messageBus.publish(
            MessageBusTopic.ROOM_STATUS_CHANGED,
            gt_room=self._gt_room,
            state=self._state,
            current_turn_agent_id=current_turn_agent_id,
            need_scheduling=self._state == RoomState.SCHEDULING,
            agent_read_index={str(k): v for k, v in self._get_read_index().items()},
        )

    async def persist_state(self) -> None:
        """持久化 speaker_index 与各 Agent 已读进度。"""
        if self._state == RoomState.INIT:
            return
        id_keyed = {str(k): v for k, v in self._get_read_index().items()}
        await gtRoomManager.update_room_state(self._gt_room.id, id_keyed, self._current_speaker_index)
