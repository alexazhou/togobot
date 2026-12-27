"""`send_chat_msg` 携带图片（对齐 Operator 发消息的带图能力）单测。

覆盖：正常带图、无正文只带图、纯空内容拒绝、超数量、非本团队资源、非图片 MIME、
不带图回归。附件校验走**真实的** `resourceService.build_chat_attachments` + 真库
（`env` 夹具），只 mock 房间查找与 `ChatRoom.add_message` —— 校验规则不在测试里
再抄一遍（抄一份会让两处一起错还全绿）。
"""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import toolResult
from constants import RoomType
from service import resourceService
from service.funcToolService import tools
from service.roomService.core import ToolCallContext

from tests.unit.service.conftest import AGENT_ID, OTHER_TEAM_ID, TEAM_ID

#: 一段最小的 PNG 头（`detect_mime_type` 只看扩展名，内容无意义）。
_PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 8


def _room(*, room_id: int = 1, name: str = "r", agent_ids: tuple[int, ...] = (AGENT_ID, 2)) -> MagicMock:
    room = MagicMock()
    room.room_id = room_id
    room.name = name
    room.room_type = RoomType.PRIVATE
    room.get_agent_ids = MagicMock(return_value=list(agent_ids))
    room.can_post_message = MagicMock(return_value=True)
    room.add_message = AsyncMock()
    return room


def _context() -> ToolCallContext:
    return ToolCallContext(agent_id=AGENT_ID, team_id=TEAM_ID)


async def _send(room: MagicMock, *, msg: str, resource_ids=None, insert_immediately: bool = False) -> dict:
    """跑一次 `send_chat_msg`：只 mock 房间查找与对方 Agent 查询，附件校验走真实现。"""
    room_config = MagicMock(id=room.room_id)
    with patch.object(tools.gtRoomManager, "get_room_by_team_and_name", AsyncMock(return_value=room_config)), \
         patch.object(tools.roomService, "get_room", MagicMock(return_value=room)), \
         patch("service.agentService.get_agent_or_none", MagicMock(return_value=None)):
        return await tools.send_chat_msg(
            room_name=room.name,
            msg=msg,
            insert_immediately=insert_immediately,
            resource_ids=resource_ids,
            _context=_context(),
        )


async def _upload_image(env, *, name: str = "shot.png", team_id: int = TEAM_ID):
    return await resourceService.upload_from_bytes(
        team_id=team_id,
        creator_id=AGENT_ID,
        data=_PNG_BYTES,
        source_name=name,
        resource_path=f"/.system/chat/20261212/ab12_{name}",
        description="",
    )


@pytest.mark.asyncio
async def test_send_with_images_passes_validated_attachments(env) -> None:
    """正常带图：附件元信息来自服务端校验结果，随消息一起写入房间。"""
    room = _room()
    img1 = await _upload_image(env, name="a.png")
    img2 = await _upload_image(env, name="b.png")

    result = await _send(room, msg="看图", resource_ids=[img1.id, img2.id])

    assert result["success"] is True
    room.add_message.assert_awaited_once()
    assert room.add_message.await_args.args[0] == AGENT_ID
    assert room.add_message.await_args.args[1] == "看图"
    assert room.add_message.await_args.kwargs["insert_immediately"] is False
    assert room.add_message.await_args.kwargs["attachments"] == [
        {"resource_id": img1.id, "filename": "ab12_a.png", "mime_type": "image/png"},
        {"resource_id": img2.id, "filename": "ab12_b.png", "mime_type": "image/png"},
    ]


@pytest.mark.asyncio
async def test_image_only_message_allows_empty_text(env) -> None:
    """纯图消息：`msg` 传空串是合法的（与 Operator 发消息的「content 或 resource_ids 有一个」对齐）。"""
    room = _room()
    img = await _upload_image(env)

    result = await _send(room, msg="", resource_ids=[img.id])

    assert result["success"] is True
    room.add_message.assert_awaited_once()
    assert room.add_message.await_args.args[1] == ""
    assert room.add_message.await_args.kwargs["attachments"] == [
        {"resource_id": img.id, "filename": "ab12_shot.png", "mime_type": "image/png"},
    ]


@pytest.mark.asyncio
async def test_empty_text_and_no_resources_rejected(env) -> None:
    """`msg` 空白且不带图 ⇒ 拒发，不写房间（与 Operator 路径同口径）。"""
    room = _room()

    result = await _send(room, msg="   ", resource_ids=None)

    assert result["success"] is False
    assert result["error_code"] == toolResult.INVALID_TOOL_ARGS
    room.add_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_more_than_four_images_rejected_before_write(env) -> None:
    """超过 4 张：在落库前被拦（数量校验先于查库，不需要 id 真实存在）。"""
    room = _room()

    result = await _send(room, msg="看图", resource_ids=[1, 2, 3, 4, 5])

    assert result["success"] is False
    assert result["error_code"] == resourceService.ERR_CHAT_ATTACHMENT_TOO_MANY
    assert "4" in result["message"]
    room.add_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_cross_team_resource_rejected(env) -> None:
    """非本团队资源：与不存在同口径 `resource_not_found`，消息不落库。"""
    room = _room()
    other = await _upload_image(env, team_id=OTHER_TEAM_ID)

    result = await _send(room, msg="看图", resource_ids=[other.id])

    assert result["success"] is False
    assert result["error_code"] == resourceService.ERR_RESOURCE_NOT_FOUND
    room.add_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_non_image_mime_rejected(env) -> None:
    """非图片 MIME（PDF）不得作为聊天附件，消息不落库。"""
    room = _room()
    pdf = await resourceService.upload_from_bytes(
        team_id=TEAM_ID,
        creator_id=AGENT_ID,
        data=b"%PDF-1.4",
        source_name="report.pdf",
        resource_path="/report.pdf",
        description="",
    )

    result = await _send(room, msg="看附件", resource_ids=[pdf.id])

    assert result["success"] is False
    assert result["error_code"] == resourceService.ERR_CHAT_ATTACHMENT_NOT_IMAGE
    assert pdf.mime_type in result["message"]
    room.add_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_without_resource_ids_keeps_plain_message(env) -> None:
    """不带图回归：不传 `resource_ids` 时行为不变（无附件、正文照常落地）。"""
    room = _room()

    result = await _send(room, msg="hello")

    assert result["success"] is True
    room.add_message.assert_awaited_once()
    assert room.add_message.await_args.args[1] == "hello"
    assert not room.add_message.await_args.kwargs.get("attachments")
