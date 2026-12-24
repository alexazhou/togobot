"""#715 控制房待读消息撤回：RoomMessageStore 层单测（纯内存 + mock DAL）。

覆盖 store 层三件事：
1. `recall_message` 的准入判定与 6 个错误码中的 3 个 store 层错误码
   （`message_not_found` / `message_recall_forbidden` / `message_already_read`）；
2. 先删 DB 再删内存、窗口外 DB 兜底 + `room_id` 自校验、审计日志字段；
3. 实例锁：撤回与 `_collect_unread(advance=True)`（含越窗 DB 补读）互斥；
4. `inject(..., next_seq_floor=...)` 的 `_next_seq` 跨重启下界。
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from exception import TogoException
from model.dbModel.gtRoomMessage import GtRoomMessage
from service.roomService.messageStore import RoomMessageStore

OPERATOR_ID = -1  # SpecialAgent.OPERATOR
SYSTEM_ID = -2  # SpecialAgent.SYSTEM
AGENT_ID = 7
AGENT_ID_2 = 8
ROOM_ID = 1


@pytest.fixture(autouse=True)
def mock_db_manager():
    with patch("service.roomService.messageStore.gtRoomMessageManager") as mock:
        mock.append_room_message = AsyncMock(return_value=MagicMock(id=999))
        mock.get_room_messages_by_seq_range = AsyncMock(return_value=[])
        mock.get_room_message_by_id = AsyncMock(return_value=None)
        mock.delete_room_message = AsyncMock(return_value=1)
        yield mock


@pytest.fixture(autouse=True)
def mock_agent_manager():
    with patch("service.roomService.messageStore.gtAgentManager") as mock:
        mock.get_agents_by_ids = AsyncMock(return_value=[])
        yield mock


@pytest.fixture(autouse=True)
def mock_message_bus():
    with patch("service.roomService.messageStore.messageBus") as mock:
        mock.publish = MagicMock()
        yield mock


def _room(agent_ids=(OPERATOR_ID, AGENT_ID)) -> MagicMock:
    return MagicMock(id=ROOM_ID, name="ctrl_room", agent_ids=list(agent_ids))


def _msg(
    sender_id: int = OPERATOR_ID,
    content: str = "hello",
    *,
    db_id: int = 100,
    seq: int | None = None,
    room_id: int = ROOM_ID,
    attachments: list[dict] | None = None,
) -> GtRoomMessage:
    m = GtRoomMessage(
        room_id=room_id,
        sender_id=sender_id,
        content=content,
        send_time=datetime(2024, 1, 1),
    )
    m.id = db_id
    m.seq = seq
    if attachments is not None:
        m.attachments = attachments
    return m


async def _store_with(messages: list[GtRoomMessage], *, room=None,
                      agent_read_index: dict[str, int] | None = None) -> RoomMessageStore:
    store = RoomMessageStore(gt_room=room or _room())
    store.inject(messages=messages, agent_read_index=agent_read_index)
    return store


def _error_code(exc: TogoException) -> object:
    return exc.error_code


# --------------------------------------------------------------------------- #
# 1. 准入判定与错误码
# --------------------------------------------------------------------------- #
class TestRecallPreconditions:
    async def test_operator_unread_message_recalled_from_db_and_memory(self, mock_db_manager):
        store = await _store_with([_msg(SYSTEM_ID, "sys", db_id=1, seq=0), _msg(db_id=100, seq=1)])
        # agent 读游标指向 1（下一条待读 = 1）⇒ seq=1 尚未被读
        store.inject(agent_read_index={str(AGENT_ID): 1})

        recalled = await store.recall_message(100)

        assert recalled.id == 100
        assert recalled.seq == 1
        mock_db_manager.delete_room_message.assert_awaited_once_with(100)
        assert [m.id for m in store.messages] == [1]

    async def test_audit_log_contains_required_fields(self, caplog, mock_db_manager):
        store = await _store_with([_msg(db_id=100, seq=0, attachments=[{"resource_id": 1}])])
        with caplog.at_level(logging.INFO, logger="service.roomService"):
            await store.recall_message(100)

        records = [r for r in caplog.records if "撤回" in r.getMessage()]
        assert len(records) == 1
        text = records[0].getMessage()
        assert f"room_id={ROOM_ID}" in text
        assert "message_id=100" in text
        assert "seq=0" in text
        assert f"operator_id={OPERATOR_ID}" in text
        assert "has_attachments=True" in text

    async def test_db_delete_failure_leaves_memory_untouched(self, mock_db_manager):
        """先删 DB 再删内存：DB 删除抛错时内存窗口必须保持原样。"""
        mock_db_manager.delete_room_message = AsyncMock(side_effect=RuntimeError("db boom"))
        store = await _store_with([_msg(db_id=100, seq=0)])

        with pytest.raises(RuntimeError):
            await store.recall_message(100)

        assert [m.id for m in store.messages] == [100]

    async def test_missing_message_is_message_not_found(self, mock_db_manager):
        store = await _store_with([_msg(SYSTEM_ID, "sys", db_id=1, seq=0)])
        mock_db_manager.get_room_message_by_id = AsyncMock(return_value=None)

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_not_found"
        mock_db_manager.delete_room_message.assert_not_awaited()

    async def test_other_room_message_is_rejected_as_not_found(self, mock_db_manager):
        """窗口外兜底按 id 查 DB，必须自校验 `room_id`（防跨房撤回）。"""
        store = await _store_with([])
        other_room_msg = _msg(db_id=100, seq=0, room_id=ROOM_ID + 1)
        mock_db_manager.get_room_message_by_id = AsyncMock(return_value=other_room_msg)

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_not_found"
        mock_db_manager.delete_room_message.assert_not_awaited()

    async def test_window_external_message_deleted_via_db_fallback(self, mock_db_manager):
        """内存窗口外的消息（已被淘汰）走 DB 兜底：校验归属后照常撤回，内存不塞回。"""
        store = await _store_with([_msg(SYSTEM_ID, "sys", db_id=1, seq=50)])
        store.inject(agent_read_index={str(AGENT_ID): 6})
        db_msg = _msg(db_id=100, seq=6)
        mock_db_manager.get_room_message_by_id = AsyncMock(return_value=db_msg)

        recalled = await store.recall_message(100)

        assert recalled.id == 100
        mock_db_manager.delete_room_message.assert_awaited_once_with(100)
        assert [m.id for m in store.messages] == [1]

    async def test_agent_message_recall_forbidden(self, mock_db_manager):
        store = await _store_with([_msg(AGENT_ID, "ai msg", db_id=100, seq=0)])

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_recall_forbidden"
        mock_db_manager.delete_room_message.assert_not_awaited()

    async def test_system_message_recall_forbidden(self, mock_db_manager):
        store = await _store_with([_msg(SYSTEM_ID, "sys", db_id=100, seq=0)])

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_recall_forbidden"

    async def test_operator_only_room_has_no_ai_receiver_forbidden(self, mock_db_manager):
        room = _room(agent_ids=(OPERATOR_ID,))
        store = await _store_with([_msg(db_id=100, seq=0)], room=room)

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_recall_forbidden"
        mock_db_manager.delete_room_message.assert_not_awaited()

    async def test_already_read_message_rejected(self, mock_db_manager):
        """任一 AI 接收方读游标已越过该消息（read_seq > seq）⇒ message_already_read。"""
        store = await _store_with([_msg(db_id=100, seq=1)])
        store.inject(agent_read_index={str(AGENT_ID): 2})

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_already_read"
        mock_db_manager.delete_room_message.assert_not_awaited()
        assert [m.id for m in store.messages] == [100]

    async def test_one_of_two_receivers_read_is_already_read(self, mock_db_manager):
        """多 AI 接收方（群聊）只要有一方已读就不许撤。"""
        room = _room(agent_ids=(OPERATOR_ID, AGENT_ID, AGENT_ID_2))
        store = await _store_with([_msg(db_id=100, seq=1)], room=room)
        store.inject(agent_read_index={str(AGENT_ID): 1, str(AGENT_ID_2): 2})

        with pytest.raises(TogoException) as exc:
            await store.recall_message(100)

        assert _error_code(exc.value) == "message_already_read"

    async def test_read_cursor_equal_to_seq_still_unread_and_recallable(self, mock_db_manager):
        """边界：read_seq == seq 表示「下一条待读就是这个 seq」⇒ 未读，可撤。"""
        store = await _store_with([_msg(db_id=100, seq=1)])
        store.inject(agent_read_index={str(AGENT_ID): 1})

        recalled = await store.recall_message(100)
        assert recalled.id == 100
        mock_db_manager.delete_room_message.assert_awaited_once_with(100)


# --------------------------------------------------------------------------- #
# 2. 实例锁：撤回与 _collect_unread(advance=True) 互斥
# --------------------------------------------------------------------------- #
class TestRecallLock:
    async def test_recall_waits_for_inflight_collect_unread_and_sees_advanced_cursor(
        self, mock_db_manager, mock_agent_manager,
    ):
        """撤回必须等 `_collect_unread(advance=True)`（含越窗 DB 补读）做完再判定。

        构造并发：agent 的 `get_unread` 正在越窗 DB 补读（游标将越过 seq=2 的消息），
        此时 Operator 撤回该消息 —— 若没有互斥锁，撤回会在补读返回前判「未读」并删掉，
        而补读结果里仍带着它，Agent 照样读到一条已撤回消息。
        """
        store = RoomMessageStore(gt_room=_room())
        # 内存窗口只有 seq=5；游标默认 0 < 5 ⇒ 触发越窗 DB 补读 [0, 5)
        window_msg = _msg(AGENT_ID, "window", db_id=50, seq=5)
        store.inject(messages=[window_msg], agent_read_index={str(AGENT_ID): 0})
        target = _msg(db_id=100, seq=2)  # 窗口外、待撤回的 Operator 消息
        gap_rows = [_msg(AGENT_ID, "gap0", db_id=10, seq=0), target]

        gate = asyncio.Event()
        entered = asyncio.Event()

        async def _gated_gap_read(*_args, **_kwargs):
            entered.set()
            await gate.wait()
            return gap_rows

        mock_db_manager.get_room_messages_by_seq_range = AsyncMock(side_effect=_gated_gap_read)
        mock_db_manager.get_room_message_by_id = AsyncMock(return_value=target)

        collect_task = asyncio.create_task(store.get_unread(AGENT_ID))
        await entered.wait()

        recall_task = asyncio.create_task(store.recall_message(100))
        # 让出若干轮：若 recall 不持锁，它会在这里就完成并删掉消息
        for _ in range(10):
            await asyncio.sleep(0)
        assert not recall_task.done(), "撤回没有等待进行中的 _collect_unread（锁缺失）"
        mock_db_manager.delete_room_message.assert_not_awaited()

        gate.set()
        rows = await collect_task
        assert [m.id for m in rows] == [10, 100, 50]

        with pytest.raises(TogoException) as exc:
            await recall_task
        assert _error_code(exc.value) == "message_already_read"
        mock_db_manager.delete_room_message.assert_not_awaited()


# --------------------------------------------------------------------------- #
# 3. inject 的 _next_seq 跨重启下界
# --------------------------------------------------------------------------- #
class TestInjectNextSeqFloor:
    async def test_legacy_behavior_without_floor(self, mock_db_manager):
        store = await _store_with([_msg(db_id=1, seq=0)], agent_read_index={str(AGENT_ID): 1})
        new_msg = _msg(db_id=None, seq=None)  # type: ignore[arg-type]
        new_msg.id = None
        await store.append_and_assign_seq(new_msg)
        assert new_msg.seq == 1

    async def test_floor_prevents_seq_below_operator_cursor(self, mock_db_manager):
        """删尾后重启：剩余 max(seq)+1=1，但 Operator 游标=3 ⇒ 新消息 seq 必须从 3 起。"""
        store = RoomMessageStore(gt_room=_room())
        store.inject(
            messages=[_msg(SYSTEM_ID, "sys", db_id=1, seq=0)],
            agent_read_index={str(AGENT_ID): 1},
            next_seq_floor=3,
        )
        new_msg = _msg(sender_id=OPERATOR_ID, db_id=None, seq=None)
        await store.append_and_assign_seq(new_msg)
        assert new_msg.seq == 3

    async def test_floor_used_when_all_messages_deleted(self, mock_db_manager):
        store = RoomMessageStore(gt_room=_room())
        store.inject(messages=[], agent_read_index=None, next_seq_floor=4)
        new_msg = _msg(sender_id=OPERATOR_ID, db_id=None, seq=None)
        await store.append_and_assign_seq(new_msg)
        assert new_msg.seq == 4

    async def test_stale_agent_cursor_does_not_raise_next_seq(self, mock_db_manager):
        """`_next_seq` 只取 max(消息最大 seq+1, operator 下界)，不取 Agent 读游标最大值。

        撤回只删「所有 AI 接收方未读」的消息 ⇒ 删尾后 `agent_read_seq <= max(seq)+1`
        恒成立，不依赖抬高下界；反之抬高会改掉既有「stale agent 游标跳过新消息」行为
        （`test_clear_team_data.py::test_stale_read_index_causes_agents_to_miss_initial_message`）。
        """
        store = RoomMessageStore(gt_room=_room())
        store.inject(
            messages=[_msg(SYSTEM_ID, "sys", db_id=1, seq=0)],
            agent_read_index={str(AGENT_ID): 5},
            next_seq_floor=0,
        )
        new_msg = _msg(sender_id=OPERATOR_ID, db_id=None, seq=None)
        await store.append_and_assign_seq(new_msg)
        assert new_msg.seq == 1

    async def test_max_of_remaining_messages_wins_when_larger(self, mock_db_manager):
        store = RoomMessageStore(gt_room=_room())
        store.inject(
            messages=[_msg(SYSTEM_ID, "sys", db_id=1, seq=10)],
            agent_read_index={str(AGENT_ID): 1},
            next_seq_floor=3,
        )
        new_msg = _msg(sender_id=OPERATOR_ID, db_id=None, seq=None)
        await store.append_and_assign_seq(new_msg)
        assert new_msg.seq == 11
