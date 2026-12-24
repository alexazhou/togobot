"""#715 WebSocket `message_removed` 推送契约。

- `ROOM_MSG_REMOVED` 必须在 `_WS_TOPICS` 白名单里（漏订阅 = 前端永远收不到且无报错）；
- `_on_event` 必须把它映射成 `event="message_removed"`，且载荷字段原样透出
  （`gt_room` / `message_id` / `seq` / `latest_message` / `operator_unread` / ...）。
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from constants import MessageBusTopic
from controller import wsController


def _fake_handler() -> tuple[wsController.EventsWsHandler, list[str]]:
    sent: list[str] = []
    handler = object.__new__(wsController.EventsWsHandler)

    async def _send(payload: str) -> None:
        sent.append(payload)

    handler._send = _send  # type: ignore[method-assign]
    return handler, sent


async def test_room_msg_removed_topic_is_subscribed():
    assert MessageBusTopic.ROOM_MSG_REMOVED in wsController._WS_TOPICS


async def test_on_event_maps_room_msg_removed_to_message_removed():
    handler, sent = _fake_handler()

    handler._on_event(
        SimpleNamespace(
            topic=MessageBusTopic.ROOM_MSG_REMOVED,
            payload={
                "gt_room": {"id": 11, "team_id": 2, "name": "ctrl"},
                "room_id": 11,
                "message_id": 456,
                "seq": 7,
                "latest_message": {"id": 100, "seq": 6, "content": "keep"},
                "operator_unread": 1,
                "operator_read_index": 5,
                "agent_read_index": {"7": 5},
                "state": "IDLE",
                "current_turn_agent_id": None,
                "need_scheduling": False,
            },
        )
    )
    await asyncio.sleep(0)

    assert len(sent) == 1
    decoded = json.loads(sent[0])
    assert decoded["event"] == "message_removed"
    assert decoded["room_id"] == 11
    assert decoded["message_id"] == 456
    assert decoded["seq"] == 7
    assert decoded["latest_message"] == {"id": 100, "seq": 6, "content": "keep"}
    assert decoded["operator_unread"] == 1
    assert decoded["agent_read_index"] == {"7": 5}
    assert decoded["state"] == "IDLE"
    # 相邻事件名不能被误伤
    assert decoded["event"] != "message_changed"
