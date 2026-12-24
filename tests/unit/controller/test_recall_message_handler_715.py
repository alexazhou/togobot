"""`RecallMessageHandler`（`POST /rooms/<id>/messages/<msg_id>/recall.json`）单测。

守 controller 层三条准入错误码的映射：`room_not_found` / `room_not_ready` /
`room_recall_not_supported`；以及 store 层抛出的 `TogoException`（`error_code`
如 `message_already_read`）原样上抛给 `baseController.write_error`（→ HTTP 400）。
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from constants import RoomState
from controller import roomController
from exception import TogoException


def _build_handler():
    handler = object.__new__(roomController.RecallMessageHandler)
    captured: list[dict] = []
    handler.return_success = lambda **data: captured.append(data)  # type: ignore[method-assign]
    return handler, captured


def _room(*, state=RoomState.IDLE, tags=("CONTROL",), result=None, error: Exception | None = None):
    calls: list[int] = []

    async def recall_message(db_id: int):
        calls.append(db_id)
        if error is not None:
            raise error
        return result or {}

    room = SimpleNamespace(state=state, tags=list(tags), recall_message=recall_message)
    return room, calls


async def test_missing_room_raises_room_not_found(monkeypatch):
    monkeypatch.setattr(roomController.roomService, "get_room", lambda _rid: None)
    handler, _ = _build_handler()

    with pytest.raises(TogoException) as exc:
        await handler.post("123", "456")

    assert exc.value.error_code == "room_not_found"


async def test_init_room_raises_room_not_ready(monkeypatch):
    room, calls = _room(state=RoomState.INIT)
    monkeypatch.setattr(roomController.roomService, "get_room", lambda _rid: room)
    handler, _ = _build_handler()

    with pytest.raises(TogoException) as exc:
        await handler.post("123", "456")

    assert exc.value.error_code == "room_not_ready"
    assert calls == []


async def test_room_without_control_tag_raises_not_supported(monkeypatch):
    room, calls = _room(tags=("DEPT",))
    monkeypatch.setattr(roomController.roomService, "get_room", lambda _rid: room)
    handler, _ = _build_handler()

    with pytest.raises(TogoException) as exc:
        await handler.post("123", "456")

    assert exc.value.error_code == "room_recall_not_supported"
    assert calls == []


async def test_room_without_any_tag_raises_not_supported(monkeypatch):
    room, _ = _room(tags=())
    monkeypatch.setattr(roomController.roomService, "get_room", lambda _rid: room)
    handler, _ = _build_handler()

    with pytest.raises(TogoException) as exc:
        await handler.post("123", "456")

    assert exc.value.error_code == "room_recall_not_supported"


async def test_success_returns_recall_result_fields(monkeypatch):
    payload = {
        "room_id": 123,
        "message_id": 456,
        "seq": 7,
        "latest_message": None,
        "operator_unread": 0,
        "operator_read_index": 8,
        "agent_read_index": {"7": 8},
        "state": "IDLE",
        "current_turn_agent_id": None,
        "need_scheduling": False,
    }
    room, calls = _room(result=payload)
    monkeypatch.setattr(roomController.roomService, "get_room", lambda _rid: room)
    handler, captured = _build_handler()

    await handler.post("123", "456")

    assert calls == [456]
    assert captured == [payload]


async def test_store_error_propagates_with_original_error_code(monkeypatch):
    error = TogoException("already read", error_code="message_already_read")
    room, calls = _room(error=error)
    monkeypatch.setattr(roomController.roomService, "get_room", lambda _rid: room)
    handler, _ = _build_handler()

    with pytest.raises(TogoException) as exc:
        await handler.post("123", "456")

    assert exc.value is error
    assert exc.value.error_code == "message_already_read"
    assert calls == [456]
