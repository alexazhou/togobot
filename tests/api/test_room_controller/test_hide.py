"""API 测试：`hide.json`（房间「不显示」，#633）。

为什么需要这一层：service 层（`tests/integration/test_room_service/test_room_hide.py`）证明的是
`set_room_hidden` 会写库，而 Operator 真实路径是 **这个 HTTP 接口** —— 路由注册、请求体
`{"hidden": bool}`、回显形状 `{"hidden": <bool>}`、列表接口带不带 `gt_room.hidden`、
「隐藏 → 发消息 → 自动恢复显示」，任何一环出错 service 层都发现不了（例如 `route.py`
少一行会 405，而集成测试全绿）。

判据：
- hide true ⇒ 回显 `{"hidden": true}` 且 `gt_room.hidden` 在房间列表里也是 true；
- hide false ⇒ 显式恢复显示，回显与列表都回 false；
- 不存在的房间 ⇒ HTTP 400 + `error_code=room_not_found`（断言具体状态码，不写「!= 200」）；
- **新消息自动清除**：隐藏后往该房间发一条消息 ⇒ 列表里 `hidden` 自动回 false（端到端）；
- **隐藏不动未读 / 不动置顶**：hide 前后同一房间的 `operator_read_index` / `operator_unread` /
  `pin_order` 逐项不变。

状态隔离：同一测试类共用一个后端进程与库，所以每个用例前后都把 e2e 团队所有房间的
`hidden` 清回 false（`_reset_hidden`），避免前一个用例留下的隐藏态污染后一个。
"""

import os
import sys

import aiohttp

from ...base import ServiceTestCase

_TEAM = "e2e"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


class TestRoomHideApi(ServiceTestCase):
    """`hide.json` 的端到端行为（起真实后端）。"""

    requires_backend = True
    requires_mock_llm = True

    # ------------------------------------------------------------------ 辅助

    async def _get_team_id(self) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
                assert resp.status == 200
                data = await resp.json()
        team = next(t for t in data["teams"] if t["name"] == _TEAM)
        return team["id"]

    async def _list_rooms(self, team_id: int) -> list:
        async with aiohttp.ClientSession() as client:
            async with client.get(
                f"{self.backend_base_url}/rooms/list.json?team_id={team_id}"
            ) as resp:
                assert resp.status == 200
                data = await resp.json()
        return data["rooms"]

    async def _room_payload(self, team_id: int, room_id: int) -> dict:
        rooms = await self._list_rooms(team_id)
        return next(r["gt_room"] for r in rooms if r["gt_room"]["id"] == room_id)

    async def _room_entry(self, team_id: int, room_id: int) -> dict:
        rooms = await self._list_rooms(team_id)
        return next(r for r in rooms if r["gt_room"]["id"] == room_id)

    async def _hide(self, team_id: int, room_id: int, hidden: bool, expect_status: int = 200) -> dict:
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/rooms/{room_id}/hide.json",
                json={"hidden": hidden},
            ) as resp:
                body = await resp.text()
                assert resp.status == expect_status, body
                return await resp.json()

    async def _send_message(self, room_id: int, content: str) -> None:
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/rooms/{room_id}/messages/send.json",
                json={"content": content},
            ) as resp:
                assert resp.status == 200, await resp.text()
                data = await resp.json()
        assert data["status"] == "ok", data

    async def _reset_hidden(self, team_id: int) -> None:
        """把团队内所有房间的 hidden 清回 false（幂等空操作可重复调用）。"""
        for entry in await self._list_rooms(team_id):
            gt_room = entry["gt_room"]
            if gt_room.get("hidden"):
                await self._hide(team_id, gt_room["id"], False)

    async def _room_ids(self, count: int = 2) -> tuple[int, list[int]]:
        team_id = await self._get_team_id()
        rooms = await self._list_rooms(team_id)
        room_ids = sorted(r["gt_room"]["id"] for r in rooms)
        assert len(room_ids) >= count, f"测试团队 {_TEAM} 至少要有 {count} 个房间，实际 {len(room_ids)}"
        return team_id, room_ids[:count]

    # ------------------------------------------------------------------ 用例

    async def test_hide_then_show_round_trip(self):
        """hide true ⇒ 回显 `{"hidden": true}` 且列表里也是 true；false ⇒ 两边都回 false。"""
        team_id, [room_id] = await self._room_ids(1)
        await self._reset_hidden(team_id)
        assert (await self._room_payload(team_id, room_id)).get("hidden") is False

        hidden = await self._hide(team_id, room_id, True)
        assert hidden == {"hidden": True}, hidden
        assert (await self._room_payload(team_id, room_id)).get("hidden") is True

        shown = await self._hide(team_id, room_id, False)
        assert shown == {"hidden": False}, shown
        assert (await self._room_payload(team_id, room_id)).get("hidden") is False

    async def test_room_list_exposes_hidden_flag(self):
        """`gt_room` 随房间 JSON 一起下发 `hidden`（模型字段没被 JSON_EXCLUDE 吃掉）。"""
        team_id, [room_id] = await self._room_ids(1)
        await self._reset_hidden(team_id)
        await self._hide(team_id, room_id, True)

        payload = await self._room_payload(team_id, room_id)
        assert "hidden" in payload, f"房间 JSON 缺少 hidden 字段：{sorted(payload)}"
        assert payload["hidden"] is True

        await self._reset_hidden(team_id)

    async def test_new_message_clears_hidden_end_to_end(self):
        """隐藏 → 往该房间发一条消息 ⇒ 列表里 `hidden` 自动回 false（自动清除的端到端路径）。"""
        team_id, [room_id] = await self._room_ids(1)
        await self._reset_hidden(team_id)

        await self._hide(team_id, room_id, True)
        assert (await self._room_payload(team_id, room_id)).get("hidden") is True

        await self._send_message(room_id, "隐藏之后的新消息")

        assert (await self._room_payload(team_id, room_id)).get("hidden") is False, (
            "新消息落库后 hidden 没有自动清回 false"
        )

    async def test_hide_keeps_unread_and_pin_unchanged(self):
        """隐藏 / 恢复都不动 `operator_read_index` / `operator_unread` / `pin_order`。"""
        team_id, [room_id] = await self._room_ids(1)
        await self._reset_hidden(team_id)

        # 先置顶，让 pin_order 非 None（否则「没被改」可能只是「本来就没有」）
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/rooms/{room_id}/pin.json",
                json={"pinned": True},
            ) as resp:
                assert resp.status == 200, await resp.text()

        before = await self._room_entry(team_id, room_id)
        assert before["gt_room"]["pin_order"] is not None, "前置：房间应已置顶"

        await self._hide(team_id, room_id, True)
        hidden = await self._room_entry(team_id, room_id)
        assert hidden["gt_room"]["hidden"] is True
        for key in ("operator_read_index", "operator_unread"):
            assert hidden[key] == before[key], f"hide 改动了 {key}：{before[key]} -> {hidden[key]}"
        assert hidden["gt_room"]["pin_order"] == before["gt_room"]["pin_order"]

        await self._hide(team_id, room_id, False)
        shown = await self._room_entry(team_id, room_id)
        assert shown["gt_room"]["hidden"] is False
        for key in ("operator_read_index", "operator_unread"):
            assert shown[key] == before[key], f"恢复显示改动了 {key}：{before[key]} -> {shown[key]}"
        assert shown["gt_room"]["pin_order"] == before["gt_room"]["pin_order"]

        # 收尾：取消置顶，不把置顶状态留给后续用例
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/rooms/{room_id}/pin.json",
                json={"pinned": False},
            ) as resp:
                assert resp.status == 200, await resp.text()

    async def test_hide_unknown_room_returns_room_not_found(self):
        """不存在的房间：HTTP 400 + `room_not_found`（断言具体状态码与错误码）。"""
        team_id = await self._get_team_id()
        data = await self._hide(team_id, 99999999, True, expect_status=400)
        assert data.get("error_code") == "room_not_found", data

    async def test_hide_unknown_team_returns_team_not_found(self):
        """不存在的团队：HTTP 400 + `team_not_found`。"""
        data = await self._hide(99999999, 1, True, expect_status=400)
        assert data.get("error_code") == "team_not_found", data
