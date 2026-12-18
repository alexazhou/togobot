"""集成测试：房间「不显示」(hide)（#633）。

定稿口径（Operator 2026-12-19 01:14–01:25 拍板）：
- `rooms.hidden` 布尔列（迁移 0032）：1=已隐藏、0=显示中；`set_room_hidden` 只写这一列；
- **收到新消息自动清除**（`chatRoom._append_message` 里做条件更新）→ 房间自动恢复显示；
- **隐藏不清未读**：Operator 读游标（`agent_read_index["-1"]`）与据此算出的 `operator_unread` 不变；
- **隐藏保留置顶**：`pin_order` 不变（隐藏的置顶房恢复后仍在原位置）；
- **不触发热重载**：隐藏是纯展示属性（与 `set_room_pinned` 同因）；
- **只有 Operator 能隐藏**：Agent 工具面（`update_room` / console `room update`）里没有 hide 参数。

库结构本身（列类型 / 默认值 / 幂等 / 账本丢失重跑）由 `tests/lifecycle/migrate/test_migration_0032.py` 钉。
"""

import os
import sys
from unittest.mock import patch

import service.agentService as agentService
import service.ormService as ormService
import service.persistenceService as persistenceService
import service.roomService as roomService
from constants import SpecialAgent
from controller import roomController
from dal.db import gtAgentManager, gtRoomManager, gtTeamManager
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtTeam import GtTeam
from ...base import ServiceTestCase

TEAM = "test_room_hide_team"
OPERATOR_ID = int(SpecialAgent.OPERATOR.value)

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


class TestRoomHide(ServiceTestCase):
    """`set_room_hidden` 的持久化 / 运行时同步 / 自动清除 / 不动未读与置顶。"""

    @classmethod
    async def async_setup_class(cls):
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await agentService.startup()
        await roomService.startup()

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
        roomService.shutdown()
        await agentService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    # ── 辅助 ────────────────────────────────────────────────

    async def _prepare_room(self, room_name: str):
        """建房间并激活（返回内存运行时 ChatRoom；含 Operator 成员便于测未读口径）。"""
        await self.create_room(TEAM, room_name, ["alice", "bob"])
        gt_room = await gtRoomManager.get_room_by_team_and_name(self.team_id, room_name)
        assert gt_room is not None
        gt_room.agent_ids = [OPERATOR_ID, *[int(a) for a in (gt_room.agent_ids or [])]]
        await gtRoomManager.save_room(gt_room)
        await roomService.load_all_rooms()
        room = roomService.get_room(gt_room.id)
        assert room is not None
        await room.activate_scheduling()
        return room

    async def _agent_id(self, name: str) -> int:
        agent = await gtAgentManager.get_agent(self.team_id, name)
        assert agent is not None
        return agent.id

    async def _fresh(self, room_id: int):
        gt_room = await gtRoomManager.get_room_by_id(room_id)
        assert gt_room is not None
        return gt_room

    # ── 1. 持久化 + 运行时同步 ───────────────────────────────

    async def test_set_room_hidden_persists_and_syncs_runtime(self):
        """hide True ⇒ 库里 1、运行时 `gt_room.hidden` 也是 True；False ⇒ 两边都回 0。"""
        room = await self._prepare_room("hide_basic")
        gt_room = await self._fresh(room.room_id)
        assert gt_room.hidden is False, "新房间默认必须是「显示中」(0)"

        saved = await roomService.set_room_hidden(gt_room, True)
        assert saved.hidden is True
        assert (await self._fresh(room.room_id)).hidden is True
        assert room.gt_room.hidden is True, "运行时对象没同步：列表接口会继续显示旧值"

        saved_back = await roomService.set_room_hidden(await self._fresh(room.room_id), False)
        assert saved_back.hidden is False
        assert (await self._fresh(room.room_id)).hidden is False
        assert room.gt_room.hidden is False

    async def test_hide_is_idempotent(self):
        """重复 hide / 重复恢复都是幂等的空操作（值不变、不报错）。"""
        room = await self._prepare_room("hide_idempotent")

        assert (await roomService.set_room_hidden(await self._fresh(room.room_id), True)).hidden is True
        assert (await roomService.set_room_hidden(await self._fresh(room.room_id), True)).hidden is True
        assert (await roomService.set_room_hidden(await self._fresh(room.room_id), False)).hidden is False
        assert (await roomService.set_room_hidden(await self._fresh(room.room_id), False)).hidden is False

    async def test_list_payload_carries_hidden_flag(self):
        """随房间 JSON 一起下发：`gt_room.to_json()` 里必须有 `hidden`（不被 JSON_EXCLUDE 吃掉）。"""
        room = await self._prepare_room("hide_payload")
        await roomService.set_room_hidden(await self._fresh(room.room_id), True)

        payload = room.gt_room.to_json()
        assert payload.get("hidden") is True, payload
        assert (await self._fresh(room.room_id)).to_json().get("hidden") is True

    # ── 2. 新消息自动清除 ────────────────────────────────────

    async def test_new_message_clears_hidden(self):
        """隐藏 → 新消息落库 ⇒ 自动恢复显示（库里 0 + 运行时 False）。"""
        room = await self._prepare_room("hide_autoclear")
        await roomService.set_room_hidden(await self._fresh(room.room_id), True)
        assert (await self._fresh(room.room_id)).hidden is True

        alice_id = await self._agent_id("alice")
        await room.add_message(alice_id, "有消息来了")

        assert (await self._fresh(room.room_id)).hidden is False, "新消息没有清掉 hidden"
        assert room.gt_room.hidden is False, "运行时对象的 hidden 没同步回来"

    async def test_new_message_only_clears_its_own_room(self):
        """只清「收到消息的那间」：同团队另一间隐藏房必须保持隐藏。"""
        room_a = await self._prepare_room("hide_scope_a")
        room_b = await self._prepare_room("hide_scope_b")
        await roomService.set_room_hidden(await self._fresh(room_a.room_id), True)
        await roomService.set_room_hidden(await self._fresh(room_b.room_id), True)

        alice_id = await self._agent_id("alice")
        await room_a.add_message(alice_id, "只发给 A")

        assert (await self._fresh(room_a.room_id)).hidden is False
        assert (await self._fresh(room_b.room_id)).hidden is True, "B 没收到消息，不能被顺手恢复"
        assert room_b.gt_room.hidden is True

    async def test_clear_is_noop_for_visible_room(self):
        """非隐藏房：条件更新一行都不改（返回 False）——这是「非隐藏房零开销」的落点。"""
        room = await self._prepare_room("hide_visible_noop")

        assert (await self._fresh(room.room_id)).hidden is False
        assert await gtRoomManager.clear_room_hidden_on_new_message(room.room_id) is False
        assert (await self._fresh(room.room_id)).hidden is False

    async def test_clear_only_when_hidden(self):
        """条件更新语义：隐藏时返回 True（改到 1 行），再调一次返回 False（已是 0）。"""
        room = await self._prepare_room("hide_clear_cond")
        await roomService.set_room_hidden(await self._fresh(room.room_id), True)

        assert await gtRoomManager.clear_room_hidden_on_new_message(room.room_id) is True
        assert await gtRoomManager.clear_room_hidden_on_new_message(room.room_id) is False
        assert (await self._fresh(room.room_id)).hidden is False

    async def test_hide_after_message_stays_hidden(self):
        """顺序以写库为准：消息先到、hide 后提交 ⇒ 仍然隐藏（hide 在自动清除之后）。"""
        room = await self._prepare_room("hide_after_msg")
        alice_id = await self._agent_id("alice")
        await room.add_message(alice_id, "先来的消息")

        await roomService.set_room_hidden(await self._fresh(room.room_id), True)

        assert (await self._fresh(room.room_id)).hidden is True
        assert room.gt_room.hidden is True

    # ── 3. 隐藏不清未读 / 保留置顶 ────────────────────────────

    async def test_hide_preserves_operator_read_index_and_unread(self):
        """隐藏 / 恢复都不动 Operator 读游标与据此算出的 `operator_unread`。"""
        room = await self._prepare_room("hide_unread")
        alice_id = await self._agent_id("alice")
        await room.add_message(alice_id, "m1")
        await room.add_message(alice_id, "m2")

        # 让 Operator 只读到第 1 条消息（游标 = 「下一条待读」= m1.seq + 1），留下 m2 未读
        # 消息窗口：[0]=系统公告、[1]=m1、[2]=m2
        read_index = (room.messages[1].seq or 0) + 1
        await roomController._persist_operator_read_index(room.gt_room, read_index)

        gt_room = await self._fresh(room.room_id)
        runtime = roomService.get_room(room.room_id)
        assert runtime is not None
        before_read = roomController._resolve_operator_read_index(gt_room, runtime)
        before_unread = await roomController._resolve_operator_unread(gt_room, runtime)
        assert before_read == read_index
        assert before_unread == 1, f"前置：应剩 1 条未读，实际 {before_unread}"
        read_index_map_before = dict(gt_room.agent_read_index or {})

        await roomService.set_room_hidden(gt_room, True)
        hidden_gt = await self._fresh(room.room_id)
        assert roomController._resolve_operator_read_index(hidden_gt, runtime) == before_read
        assert await roomController._resolve_operator_unread(hidden_gt, runtime) == before_unread
        assert dict(hidden_gt.agent_read_index or {}) == read_index_map_before, "hide 改了 agent_read_index"

        await roomService.set_room_hidden(hidden_gt, False)
        shown_gt = await self._fresh(room.room_id)
        assert roomController._resolve_operator_read_index(shown_gt, runtime) == before_read
        assert await roomController._resolve_operator_unread(shown_gt, runtime) == before_unread
        assert dict(shown_gt.agent_read_index or {}) == read_index_map_before

    async def test_hide_preserves_pin_order(self):
        """隐藏保留置顶：隐藏前后 `pin_order` 不变（恢复后仍在原位置）。"""
        room = await self._prepare_room("hide_pin")
        await roomService.set_room_pinned(await self._fresh(room.room_id), True)
        pinned = await self._fresh(room.room_id)
        assert pinned.pin_order == 0

        await roomService.set_room_hidden(pinned, True)
        hidden_gt = await self._fresh(room.room_id)
        assert hidden_gt.pin_order == 0, "隐藏把置顶状态弄丢了"

        await roomService.set_room_hidden(hidden_gt, False)
        assert (await self._fresh(room.room_id)).pin_order == 0

    async def test_hide_does_not_change_other_room_fields(self):
        """隐藏只改 `hidden` 一列：成员 / 标签 / 话题 / 轮次 / 读游标 / speaker 一个不变。"""
        room = await self._prepare_room("hide_only_column")
        before = await self._fresh(room.room_id)

        await roomService.set_room_hidden(before, True)
        after = await self._fresh(room.room_id)

        assert after.hidden is True
        for field in ("team_id", "name", "type", "initial_topic", "max_rounds", "biz_id",
                      "agent_ids", "tags", "i18n", "agent_read_index", "speaker_index", "pin_order"):
            assert getattr(after, field) == getattr(before, field), f"hide 改动了不该动的列：{field}"

    async def test_hidden_survives_pin_and_member_update(self):
        """隐藏后做置顶 / 改成员（都走 `save_room` 的字段白名单）⇒ hidden 不被顺手恢复显示。"""
        room = await self._prepare_room("hide_survive_updates")
        await roomService.set_room_hidden(await self._fresh(room.room_id), True)

        await roomService.set_room_pinned(await self._fresh(room.room_id), True)
        bob_id = await self._agent_id("bob")
        await roomService.update_room_agents(room.room_id, [OPERATOR_ID, bob_id])

        after = await self._fresh(room.room_id)
        assert after.hidden is True, "置顶 / 改成员把 hidden 冲掉了（save_room 白名单不该含 hidden）"
        assert after.pin_order == 0

    async def test_hide_does_not_trigger_team_hot_reload(self):
        """隐藏 / 恢复都不调 `hot_reload_team`（纯展示属性，不该触发整团队重载）。"""
        room = await self._prepare_room("hide_noreload")

        import service.teamService as team_service

        with patch.object(team_service, "hot_reload_team") as hot_reload:
            await roomService.set_room_hidden(await self._fresh(room.room_id), True)
            await roomService.set_room_hidden(await self._fresh(room.room_id), False)

        hot_reload.assert_not_called()


class TestHideNotExposedToAgents:
    """「只有 Operator 能隐藏」的后端一半：hide 不进 Agent 工具面。"""

    def test_update_room_tool_has_no_hidden_params(self):
        from service.funcToolService.funcToolType import get_function_metadata
        from service.funcToolService import core as funcCore

        funcCore.load_func_tools()
        func_tool = funcCore.get_func_tool("update_room")
        assert func_tool is not None, "找不到 update_room 工具"

        params = get_function_metadata("update_room", func_tool.callable)["parameters"]
        names = set((params.get("properties") or {}).keys())

        offenders = sorted(name for name in names if "hidden" in name.lower() or "hide" in name.lower())
        assert not offenders, f"Agent 工具面出现了 hide 参数：{offenders}"

    def test_console_room_update_has_no_hide_options(self):
        from service.funcToolService import consoleTool as ct

        detail = ct.HELP_DETAIL["room update"]
        option_lines = [
            line.strip() for line in detail.splitlines() if line.strip().startswith("--")
        ]
        offenders = [line for line in option_lines if "hidden" in line.lower() or "hide" in line.lower()]
        assert not offenders, f"console `room update` 出现了 hide 选项：{offenders}"
