"""#307：`confirm_job` 误报「未在收到消息的房间发言」——判定源回归判据。

**为什么要这组用例**：房间发言门禁若只读 `room.current_turn_has_content`，而该标志是
「**调度器当前 turn** 有没有内容」，不是「**这个 agent** 在本房间有没有发过言」。两者在
「房间已不在本 agent 的 turn 上」时分离：agent 的消息合法落库了，标志仍是 False ⇒ 误报。

这里用**真实**的 `ChatRoom` + `RoomScheduler`，只把落库（`store.append_and_assign_seq`）、
DB 持久化（`gtRoomManager.update_room_state`）、事件发布（`messageBus.publish`）与 agent 名字打桩，
驱动真实的 `add_message` / `handle_finish_request` / `confirm_job` 全链路。
（`confirm_job` 取代已删除的 `confirm_job` 壳：job / 房间由 `jobInbox` 用打桩的
`gtScheduleJobManager` 与 `roomService` 现查，判定与文案仍是生产那一份。）
"""

from __future__ import annotations

from typing import List
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from types import SimpleNamespace

from constants import EmployStatus, RoomState, RoomType, ScheduleJobStatus, ScheduleJobType, SpecialAgent
from model.dbModel.gtRoomMessage import GtRoomMessage
from service import scheduleJobService
from service.funcToolService import tools as tools_mod
from service.funcToolService.tools import finish_job
from service.roomService import chatRoom as chat_room_mod
from service.roomService import messageStore as ms_mod
from service.roomService import roomScheduler as rs_mod
from service.roomService.chatRoom import ChatRoom
from service.roomService.core import ToolCallContext

OP = int(SpecialAgent.OPERATOR.value)


def _fake_gt_room(agent_ids: List[int], room_type: RoomType = RoomType.PRIVATE) -> MagicMock:
    room = MagicMock()
    room.id = 7
    room.name = "私聊"
    room.agent_ids = list(agent_ids)
    room.type = room_type
    room.max_rounds = None
    return room


@pytest.fixture(autouse=True)
def _stubbed_infra():
    """外部副作用全部打桩，调度与判定逻辑保持真实。"""
    with patch.object(chat_room_mod, "gtAgentManager") as chat_agents, patch.object(
        chat_room_mod, "messageBus"
    ) as chat_bus, patch.object(chat_room_mod, "gtRoomMessageManager"), patch.object(
        ms_mod, "gtRoomMessageManager"
    ) as store_msg_mgr, patch.object(
        ms_mod, "messageBus"
    ), patch.object(
        rs_mod, "gtRoomManager"
    ) as room_mgr, patch.object(
        chat_room_mod, "gtRoomManager"
    ) as chat_room_mgr, patch.object(
        rs_mod, "gtAgentManager"
    ) as sched_agents, patch.object(
        rs_mod, "messageBus"
    ) as sched_bus, patch.object(
        rs_mod, "configUtil"
    ) as cfg:
        chat_bus.publish_sync = AsyncMock()
        sched_bus.publish_sync = AsyncMock()
        agent = MagicMock()
        agent.display_name = "李哥"
        agent.employ_status = EmployStatus.ON_BOARD
        chat_agents.get_agent_by_id = AsyncMock(return_value=agent)
        next_db_id = {"val": 100}

        async def _fake_append(**kwargs):
            next_db_id["val"] += 1
            return SimpleNamespace(id=next_db_id["val"])

        store_msg_mgr.append_room_message = AsyncMock(side_effect=_fake_append)
        room_mgr.update_room_state = AsyncMock()
        # #633：`_append_message` 落库后会调 `clear_room_hidden_on_new_message`
        # （新消息自动清 hidden）。本文件测的是调度/交棒判定，不是 DB，故打桩成「没清到」。
        chat_room_mgr.clear_room_hidden_on_new_message = AsyncMock(return_value=False)
        sched_agents.get_agent_name = MagicMock(side_effect=lambda aid: f"agent{aid}")
        sched_agents.get_agent_by_id = AsyncMock(return_value=agent)
        cfg.get_app_config.return_value.setting.default_room_max_rounds = 10
        yield


def _chat_room(agent_ids: List[int], room_type: RoomType = RoomType.PRIVATE) -> ChatRoom:
    room = ChatRoom(team=MagicMock(), room=_fake_gt_room(agent_ids, room_type))
    room._runtime_state_ready = True
    # 写入初始 SYSTEM 消息，使所有 AI 成员在激活时拥有未读他人消息
    init_msg = GtRoomMessage(
        id=1,
        room_id=ROOM_ID,
        sender_id=int(SpecialAgent.SYSTEM.value),
        content="init",
        seq=0,
    )
    room._store.inject(messages=[init_msg])
    # 测试本轮发言/交棒语义的前置条件：房间处于从 0 号位开始的活跃轮次
    room.rebuild_state_from_history(0)
    return room


JOB_ID = 9001
ROOM_ID = 7  # 与 `_fake_gt_room` 里的 room.id 一致

# 每次调用 `_confirm` 时改写：当前这次确认是谁、针对哪个房间。
_CALL: dict = {"agent_id": 1, "room": None}


def _room_job(*, agent_id: int, status: ScheduleJobStatus = ScheduleJobStatus.RUNNING) -> SimpleNamespace:
    return SimpleNamespace(
        id=JOB_ID,
        agent_id=agent_id,
        job_type=ScheduleJobType.ROOM_MESSAGE,
        ref_id=ROOM_ID,
        status=status,
        job_data={"room_id": ROOM_ID},
        error_message=None,
    )


@pytest.fixture(autouse=True)
def _job_inbox_stubs(monkeypatch):
    """把 `confirm_job` 现查的外部设施打桩：job 行与 roomService 查房间。

    `agent_id` / 房间取 `_CALL` 里的当前值，让「谁在确认」与前面的 `add_message` 对得上。
    """
    jobs = SimpleNamespace(
        get_job=AsyncMock(side_effect=lambda job_id: _room_job(agent_id=_CALL["agent_id"])),
        transition_job_status=AsyncMock(
            side_effect=lambda job_id, frm, to: _room_job(
                agent_id=_CALL["agent_id"], status=ScheduleJobStatus.COMPLETED
            )
        ),
    )
    monkeypatch.setattr(scheduleJobService, "gtScheduleJobManager", jobs)
    monkeypatch.setattr(
        tools_mod,
        "roomService",
        SimpleNamespace(get_room=lambda room_id: _CALL["room"] if room_id == ROOM_ID else None),
    )
    yield


async def _confirm(agent_id: int, room: ChatRoom, *, confirm_no_need_talk: bool = False) -> dict:
    """以 `agent_id` 身份确认该房间的 RUNNING 房间消息 job（等价于旧的 `confirm_job` 调用）。"""
    _CALL["agent_id"] = agent_id
    _CALL["room"] = room
    return await finish_job(
        job_id=JOB_ID,
        confirm_no_need_talk=confirm_no_need_talk,
        _context=ToolCallContext(agent_id=agent_id, team_id=1),
    )


@pytest.mark.asyncio
async def test_post_in_idle_room_counts_as_speaking() -> None:
    """房间已 IDLE 时发出的消息，仍然算「在本房间发言」（本次修复的核心判据）。

    进入 IDLE 走真实路径（`activate` → A 发言 → A 结束 → 无下一个 AI ⇒ IDLE），
    然后再发一条消息 —— 这正是人工停止 / 唤醒等真实路径留下的状态：
    消息确实写进了房间，但 `on_message` 走「非 SCHEDULING」分支（`roomScheduler.py:151`）
    把标志清零 ⇒ 旧判定读到 False ⇒ 误报「未在收到消息的房间发言」。
    """
    room = _chat_room([1, OP])
    await room._scheduler.activate()
    await room.get_unread_messages(1)
    await room.add_message(1, "第一轮发言")

    assert await room.handle_finish_request(1) is True
    assert room.state == RoomState.IDLE, "A 结束后无下一个可调度 AI ⇒ 回 IDLE（既有语义，不动）"

    await room.add_message(1, "房间 IDLE 之后仍合法发出的消息")

    result = await _confirm(1, room)
    assert result["success"] is True, f"消息已在房间内，不该报未发言: {result['message']}"


@pytest.mark.asyncio
async def test_post_in_scheduling_turn_still_counts() -> None:
    """回归：正常 turn 内发言仍然通过（不能为了修误报把判定做废）。"""
    room = _chat_room([1, OP])
    await room._scheduler.activate()
    await room.add_message(1, "正常发言")
    result = await _confirm(1, room)
    assert result["success"] is True, result["message"]


@pytest.mark.asyncio
async def test_finish_without_posting_still_reports() -> None:
    """反方向格：本轮真的没在这个房间发过言 ⇒ 仍必须报错（判定不能被修成恒真）。"""
    room = _chat_room([1, OP])
    await room._scheduler.activate()
    result = await _confirm(1, room)
    assert result["success"] is False
    assert "未在收到消息的房间" in result["message"]


@pytest.mark.asyncio
async def test_other_agent_message_does_not_count_as_mine() -> None:
    """反方向格：别人在本房间发消息，不能算「我发过言」。"""
    room = _chat_room([1, 2, OP], RoomType.GROUP)
    await room._scheduler.activate()  # 当前发言人 = 1
    await room.add_message(2, "2 插话")
    result = await _confirm(1, room)
    assert result["success"] is False, "agent 2 的发言不能被记到 agent 1 头上"
    assert "未在收到消息的房间" in result["message"]


@pytest.mark.asyncio
async def test_same_agent_not_scheduled_twice_in_a_row() -> None:
    """轮次语义：同一人不得连续发言（钉 `_should_skip` 的「与上一位发言人相同则跳过」）。

    为什么用**只有 1 个 AI** 的房间 `[1]`：A 结束后，下一个候选绕回到 **A 自己**，只有「同人跳过」这条
    规则才会让房间停下来。规则被破坏时 A 会被重新排上。
    刻意**不放 OPERATOR**：否则「OPERATOR 跳过」那条规则也会影响本场景，M8 与 M9 就分不开了
    （#311 要求的「只红自己」）。

    **不读 `get_current_turn_agent_id()`**：`_stop_if_done()` 会把 `current_speaker_index` 置 None，
    而该方法在 None 时退化成 `agent_ids[0]`（= 1），与「A 又被排上」的读数**巧合相同**——
    旧用例正是被这个退化值骗过（#311 缺口 1）。这里改成断言 `state` 与 `current_speaker_index`。
    """
    room = _chat_room([1])
    await room._scheduler.activate()
    assert room.state == RoomState.SCHEDULING
    assert room._scheduler.get_current_turn_agent_id() == 1

    await room.get_unread_messages(1)
    await room.add_message(1, "唯一一个 AI 发言")
    assert await room.handle_finish_request(1) is True

    assert room.state == RoomState.IDLE, "下一候选是 A 自己且无他人未读 ⇒ 停"
    assert room._scheduler.current_speaker_index is None


@pytest.mark.asyncio
async def test_operator_never_scheduled_as_speaker() -> None:
    """轮次语义：OPERATOR 始终跳过（钉 `_should_skip` 的第一条规则）。

    用 `[1, 2, OP]` 群聊，两人各发言一次后轮次会绕到 OPERATOR：
    - OPERATOR 被正确跳过 ⇒ 下一位是 1，且 `state == SCHEDULING`（不是退化值巧合）；
    - OPERATOR 未被跳过 ⇒ 下一位会是 OP，断言立刻红。
    """
    room = _chat_room([1, 2, OP], RoomType.GROUP)
    await room._scheduler.activate()
    assert room.state == RoomState.SCHEDULING
    assert room._scheduler.get_current_turn_agent_id() == 1

    await room.get_unread_messages(1)
    await room.add_message(1, "A 发言")
    assert await room.handle_finish_request(1) is True
    assert room.state == RoomState.SCHEDULING
    assert room._scheduler.get_current_turn_agent_id() == 2, "轮到下一位 AI（不是 A）"

    await room.get_unread_messages(2)
    await room.add_message(2, "B 发言")
    assert await room.handle_finish_request(2) is True
    assert room.state == RoomState.SCHEDULING, "还有可调度成员，不该停"
    assert room._scheduler.get_current_turn_agent_id() != OP, "OPERATOR 不得被排上发言位"
    assert room._scheduler.get_current_turn_agent_id() == 1


@pytest.mark.asyncio
async def test_previous_speaker_must_speak_again_after_turn_advance() -> None:
    """换人后上一轮的发言记录必须失效（钉 `_go_next_agent` 里的 `_turn_speakers.clear()`）。

    漏清 ⇒ 上一轮发言人跨轮记忆 ⇒ 他在新一轮**没发言也能通过** `confirm_job` ——
    方向与 #307 修的误报相反（假绿放行），比误报更危险。
    """
    room = _chat_room([1, 2])
    await room._scheduler.activate()
    await room.add_message(1, "A 在第一轮发言")
    assert room.has_spoken_in_turn(1) is True
    assert await room.handle_finish_request(1) is True
    assert room._scheduler.get_current_turn_agent_id() == 2, "已换到 B"

    assert room.has_spoken_in_turn(1) is False, "换人后 A 上一轮的发言记录必须失效"
    result = await _confirm(1, room)
    assert result["success"] is False, "A 在新一轮没发言，不能被上一轮的记录放行"
    assert "未在收到消息的房间" in result["message"]


@pytest.mark.asyncio
async def test_previous_speaker_must_speak_again_after_cancel() -> None:
    """人工停止后同样要清（钉 `cancel_current_turn` 里的 `_turn_speakers.clear()`）。"""
    room = _chat_room([1, OP])
    await room._scheduler.activate()
    await room.add_message(1, "A 在被停止前发言")
    assert room.has_spoken_in_turn(1) is True

    room._scheduler.cancel_current_turn()
    assert room.state == RoomState.IDLE

    assert room.has_spoken_in_turn(1) is False, "人工停止后本轮记录必须失效"
    result = await _confirm(1, room)
    assert result["success"] is False
    assert "未在收到消息的房间" in result["message"]


@pytest.mark.asyncio
async def test_confirm_no_need_talk_still_rejected_after_speaking() -> None:
    """对外契约不变：发过言还显式传 `confirm_no_need_talk=true` 仍被拒绝。"""
    room = _chat_room([1, OP])
    await room._scheduler.activate()
    await room.add_message(1, "正常发言")
    result = await _confirm(1, room, confirm_no_need_talk=True)
    assert result["success"] is False
    assert "已经通过 send_chat_msg 发过消息" in result["message"]
    assert room.name in result["message"]


# ---------------------------------------------------------------------------
# #313：剩下 3 处 `_turn_speakers.clear()` 的判据
#（38 逐个删掉后本文件仍 9 passed 全绿 ⇒ 三处此前全无判据）
# ---------------------------------------------------------------------------


async def _idle_room_with_stale_record() -> ChatRoom:
    """构造「房间已 IDLE，但 agent 1 的发言记录仍有效」的状态。"""
    room = _chat_room([1, OP])
    await room._scheduler.activate()
    await room.get_unread_messages(1)
    assert await room.handle_finish_request(1) is True
    assert room.state == RoomState.IDLE
    # 1 在 IDLE 状态下发言：自己没有他人未读，房间保持 IDLE，但 1 的发言记录有效
    await room.add_message(1, "IDLE 状态下发言")
    assert room.state == RoomState.IDLE
    assert room.has_spoken_in_turn(1) is True
    return room


@pytest.mark.asyncio
async def test_set_current_speaker_index_clears_stale_record() -> None:
    """钉 `set_current_speaker_index` 重置回合基准线。"""
    room = _chat_room([1, 2])
    await room._scheduler.activate()
    await room.add_message(1, "重建前发过言")
    assert room.has_spoken_in_turn(1) is True

    room.rebuild_state_from_history(0)
    assert room.has_spoken_in_turn(1) is False, "重建发言位后上一轮记录必须失效"

    result = await _confirm(1, room)
    assert result["success"] is False
    assert "未在收到消息的房间" in result["message"]


@pytest.mark.asyncio
async def test_wake_from_idle_clears_stale_record() -> None:
    """钉 `on_message` 非 SCHEDULING 分支（IDLE 唤醒）重置回合基准线。"""
    room = await _idle_room_with_stale_record()
    assert room.state == RoomState.IDLE
    assert room.has_spoken_in_turn(1) is True

    # 房间被 OP 的新消息唤醒（非 SCHEDULING 分支）
    await room.add_message(OP, "唤醒房间的新消息")
    assert room.state == RoomState.SCHEDULING
    assert room.has_spoken_in_turn(OP) is True, "唤醒者本人算发言"
    assert room.has_spoken_in_turn(1) is False, "唤醒后上一轮的记录必须失效"

    result = await _confirm(1, room)
    assert result["success"] is False, "1 在新一轮没发言，不能被唤醒前的记录放行"
    assert "未在收到消息的房间" in result["message"]
