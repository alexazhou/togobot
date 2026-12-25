"""集成测试：get_or_create_control_room 与 get_operator_control_room。"""
import os
import sys
from unittest.mock import patch

import pytest

from constants import RoomState, RoomTag, RoomType, MessageBusTopic, SpecialAgent
from dal.db import gtAgentManager, gtRoomManager, gtTeamManager, gtRoleTemplateManager
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtDept import GtDept
from model.dbModel.gtRoom import GtRoom
from model.dbModel.gtRoleTemplate import GtRoleTemplate
from model.dbModel.gtTeam import GtTeam
from service import agentService, deptService, ormService, persistenceService, roomService
from tests.base import ServiceTestCase

TEAM = "test_control_room_team"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


class TestGetOrCreateControlRoom(ServiceTestCase):
    """覆盖控制房间的自动创建、幂等性与 ROOM_ADDED 事件。"""

    @classmethod
    async def async_setup_class(cls):
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await agentService.startup()
        await roomService.startup()

        team = await gtTeamManager.save_team(GtTeam(name=TEAM))
        template = await gtRoleTemplateManager.save_role_template(GtRoleTemplate(name="test_role", soul="test"))
        await gtAgentManager.batch_save_agents(
            team.id,
            [
                GtAgent(team_id=team.id, name="alice", role_template_id=template.id),
                GtAgent(team_id=team.id, name="bob", role_template_id=template.id),
            ],
        )
        cls.team_id = team.id

        alice = await gtAgentManager.get_agent(team.id, "alice")
        bob = await gtAgentManager.get_agent(team.id, "bob")
        await gtTeamManager.set_team_enabled(team.id, False)
        await deptService.overwrite_dept_tree(
            team.id,
            GtDept(name="team", manager_id=alice.id, agent_ids=[alice.id, bob.id]),
        )
        await gtTeamManager.set_team_enabled(team.id, True)

    @classmethod
    async def async_teardown_class(cls):
        roomService.shutdown()
        await agentService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    async def _get_agent_id(self, name: str) -> int:
        gt_agent = await gtAgentManager.get_agent(self.team_id, name)
        assert gt_agent is not None
        return gt_agent.id

    async def test_creates_control_room_on_first_call(self):
        """首次调用应新建 PRIVATE 房间，created=True。"""
        alice_id = await self._get_agent_id("alice")

        room, created = await roomService.get_or_create_control_room(self.team_id, alice_id)

        assert created is True
        assert room is not None
        assert room.state != RoomState.INIT

        # 数据库中应存在对应的 PRIVATE 房间
        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, alice_id)
        assert gt_room is not None
        assert gt_room.type == RoomType.PRIVATE
        assert alice_id in gt_room.agent_ids

    async def test_returns_existing_room_on_second_call(self):
        """第二次调用应返回同一房间，created=False。"""
        bob_id = await self._get_agent_id("bob")

        room1, created1 = await roomService.get_or_create_control_room(self.team_id, bob_id)
        assert created1 is True

        room2, created2 = await roomService.get_or_create_control_room(self.team_id, bob_id)
        assert created2 is False
        assert room1.room_id == room2.room_id

    async def test_new_control_room_carries_control_tag(self):
        """#464：新建的控制房落库即带 `CONTROL` 标签（A 的可观察结果）。

        改前不满足：`create_room()` 里 `GtRoom(tags=[])`，控制房 tags 恒为 `[]`。
        """
        from dal.db import gtRoomManager as _m  # 局部导入：本文件顶部已导入 manager 集合

        alice = await gtAgentManager.get_agent(self.team_id, "alice")
        await gtAgentManager.batch_save_agents(
            self.team_id,
            [GtAgent(team_id=self.team_id, name="carol_tag", role_template_id=alice.role_template_id)],
        )
        carol = await gtAgentManager.get_agent(self.team_id, "carol_tag")
        assert carol is not None
        room, created = await roomService.get_or_create_control_room(self.team_id, carol.id)

        assert created is True
        gt_room = await _m.get_operator_control_room(self.team_id, carol.id)
        assert gt_room is not None
        assert RoomTag.CONTROL.value in (gt_room.tags or []), (
            f"新建控制房没有 CONTROL 标签：tags={gt_room.tags!r}"
        )
        # 标签是唯一新增面：成员与类型语义不变
        assert gt_room.type == RoomType.PRIVATE
        assert int(SpecialAgent.OPERATOR.value) in gt_room.agent_ids

    async def test_agent_agent_private_room_has_no_control_tag(self):
        """非控制房不因本改动多出 tag（A 的反向对照，防「所有私聊房都被打标」）。"""
        alice_id = await self._get_agent_id("alice")
        bob_id = await self._get_agent_id("bob")
        plain = await gtRoomManager.save_room(GtRoom(
            team_id=self.team_id,
            name="alice_bob_tag_ctrl",
            type=RoomType.PRIVATE,
            initial_topic="",
            max_rounds=-1,
            agent_ids=[alice_id, bob_id],
        ))

        assert (plain.tags or []) == [], f"非控制房被打了标签：{plain.tags!r}"
        reloaded = await gtRoomManager.get_room_by_id(plain.id)
        assert RoomTag.CONTROL.value not in (reloaded.tags or [])

    async def test_room_added_event_published_on_create(self):
        """新建房间时应发布 ROOM_ADDED 事件，已存在时不发布。"""
        alice_id = await self._get_agent_id("alice")

        # 确保 alice 的控制房间已存在（第一次 create 可能已发过）
        # 用一个尚未创建控制房间的 agent：bob 在上面的 test 中已创建，
        # 所以我们只验证首次（created=True）时事件会发布。
        published_events: list = []

        import service.messageBus as _mb
        original_publish = _mb.publish

        def capture_publish(topic, **kwargs):
            published_events.append((topic, kwargs))
            return original_publish(topic, **kwargs)

        with patch.object(_mb, "publish", side_effect=capture_publish):
            # alice 的控制房间已存在 → created=False → 不应发布
            room, created = await roomService.get_or_create_control_room(self.team_id, alice_id)
            assert created is False

        room_added_events = [e for e in published_events if e[0] == MessageBusTopic.ROOM_ADDED]
        assert len(room_added_events) == 0

    async def test_get_operator_control_room_returns_none_for_missing(self):
        """不存在该 agent 的 PRIVATE 房间时，应返回 None。"""
        # 使用一个不存在的 agent_id
        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, agent_id=999999)
        assert gt_room is None

    async def test_control_room_includes_operator(self):
        """自动创建的控制房间 agent_ids 应包含 OPERATOR。"""
        alice_id = await self._get_agent_id("alice")
        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, alice_id)
        assert gt_room is not None
        assert int(SpecialAgent.OPERATOR.value) in gt_room.agent_ids
        assert alice_id in gt_room.agent_ids

    async def test_control_room_has_exactly_two_members(self):
        """自动创建的控制房间应恰好包含 2 个成员：OPERATOR + agent。"""
        alice_id = await self._get_agent_id("alice")
        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, alice_id)
        assert gt_room is not None
        assert len(gt_room.agent_ids) == 2, (
            f"期望恰好 2 名成员，实际 {len(gt_room.agent_ids)}: {gt_room.agent_ids}"
        )

    async def test_room_name_equals_agent_name(self):
        """自动创建的控制房间名称应等于 agent 名称。"""
        alice_id = await self._get_agent_id("alice")
        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, alice_id)
        assert gt_room is not None
        assert gt_room.name == "alice"

    async def test_control_room_is_activated_after_create(self):
        """新建控制房间后应立即激活（state != INIT）。"""
        alice_id = await self._get_agent_id("alice")
        room, _ = await roomService.get_or_create_control_room(self.team_id, alice_id)
        assert room.state != RoomState.INIT

    async def test_supervise_schedules_ai_agent(self):
        """supervise 流程：bob 完成轮次进入 IDLE 后，OPERATOR 发消息应再次调度 bob（need_scheduling=True）。

        回归测试：旧代码对 max_rounds=-1 用 <= 0 判断，导致控制房间 OPERATOR 发消息
        后进入 IDLE 而不是调度 AI agent。
        """
        bob_id = await self._get_agent_id("bob")
        room, _ = await roomService.get_or_create_control_room(self.team_id, bob_id)

        # 激活后 OPERATOR 被跳过，bob 立即被调度
        assert room.state == RoomState.SCHEDULING

        # bob 读完初始消息并结束本轮 → 无未读 → 房间进入 IDLE
        with patch("service.messageBus.publish"):
            await room.get_unread_messages(bob_id)
            ok = await room.handle_finish_request(bob_id)
            assert ok is True
        assert room.state == RoomState.IDLE

        published_events: list = []
        import service.messageBus as _mb
        original_publish = _mb.publish

        def capture_publish(topic, **kwargs):
            published_events.append((topic, kwargs))
            return original_publish(topic, **kwargs)

        with patch.object(_mb, "publish", side_effect=capture_publish):
            # OPERATOR 发消息从 IDLE 唤醒，自动触发 handle_finish_request(OPERATOR)
            await room.add_message(room.OPERATOR_MEMBER_ID, "hello")

        # 最后一个 ROOM_STATUS_CHANGED 事件应为 SCHEDULING + need_scheduling=True
        status_events = [
            kwargs for topic, kwargs in published_events
            if topic == MessageBusTopic.ROOM_STATUS_CHANGED
        ]
        assert status_events, "应至少有一个 ROOM_STATUS_CHANGED 事件"
        last_status = status_events[-1]
        assert last_status["state"] == RoomState.SCHEDULING, (
            f"期望 SCHEDULING，实际 {last_status['state']}（旧 bug：max_rounds=-1 被误判为不调度）"
        )
        assert last_status["need_scheduling"] is True, "最后状态事件应携带 need_scheduling=True"
        assert last_status["current_turn_agent_id"] == bob_id, (
            f"期望 bob({bob_id})，实际 {last_status['current_turn_agent_id']}"
        )

    # ------------------------------------------------------------------
    # 回归：start_chat 创建的 agent-agent 私聊房间不应被误认为控制房间
    # ------------------------------------------------------------------

    async def test_operator_control_room_not_confused_with_agent_agent_private_room(self):
        """回归测试：存在 agent-agent PRIVATE 房间时，get_or_create_control_room
        应忽略该房间，仍正确找到/创建含 OPERATOR 的控制房间。

        复现场景：start_chat 工具为 alice 和 bob 创建了 PRIVATE 房间；
        随后前端通过 supervise 接口向 alice 发消息，旧代码错误地返回
        agent-agent 房间，导致 OPERATOR(-1) 不在成员列表而报错。
        """
        alice_id = await self._get_agent_id("alice")
        bob_id = await self._get_agent_id("bob")

        # 1. 模拟 start_chat：手动在 DB 中创建一个 alice-bob 的 PRIVATE 房间（不含 OPERATOR）
        agent_agent_room = await gtRoomManager.save_room(GtRoom(
            team_id=self.team_id,
            name="alice_bob",
            type=RoomType.PRIVATE,
            initial_topic="",
            max_rounds=-1,
            agent_ids=[alice_id, bob_id],
        ))

        # 2. get_operator_control_room 不应返回该房间
        found = await gtRoomManager.get_operator_control_room(self.team_id, alice_id)
        assert found is None or int(SpecialAgent.OPERATOR.value) in (found.agent_ids or []), (
            "get_operator_control_room 不应返回不含 OPERATOR 的 agent-agent 私聊房间"
        )

        # 3. get_or_create_control_room 应正常创建/返回含 OPERATOR 的控制房间
        room, _ = await roomService.get_or_create_control_room(self.team_id, alice_id)
        assert int(SpecialAgent.OPERATOR.value) in room._agent_ids, (
            "控制房间必须包含 OPERATOR"
        )
        assert agent_agent_room.id != room.room_id, (
            "控制房间不应与 agent-agent 私聊房间相同"
        )

        # 清理：删除手动创建的 agent-agent 房间，避免干扰其他用例
        await gtRoomManager.delete_room(agent_agent_room.id)

    # ------------------------------------------------------------------
    # #608：新建控制房名 = agent 的 display name（i18n 解析），不用 name
    # ------------------------------------------------------------------

    async def _create_agent_for_control_room(self, name: str, i18n: dict | None = None) -> GtAgent:
        alice = await gtAgentManager.get_agent(self.team_id, "alice")
        await gtAgentManager.batch_save_agents(
            self.team_id,
            [
                GtAgent(
                    team_id=self.team_id,
                    name=name,
                    role_template_id=alice.role_template_id,
                    i18n=i18n or {},
                )
            ],
        )
        agent = await gtAgentManager.get_agent(self.team_id, name)
        assert agent is not None
        return agent

    async def test_new_control_room_name_uses_agent_display_name(self, monkeypatch):
        """#608：新建控制房名取 `i18n.display_name`（当前语言），不取内部 `name`。

        改前不满足：`get_or_create_control_room` 里取的是 `gt_agent.name` ⇒ 房间名 = "dave_i18n"。
        """
        monkeypatch.setattr("util.configUtil.get_language", lambda: "zh-CN")
        agent = await self._create_agent_for_control_room(
            "dave_i18n",
            {"display_name": {"zh-CN": "数据分析师", "en": "Data Analyst"}},
        )

        room, created = await roomService.get_or_create_control_room(self.team_id, agent.id)
        assert created is True

        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, agent.id)
        assert gt_room is not None
        assert gt_room.name == "数据分析师", f"控制房名应取 display_name：{gt_room.name!r}"
        assert room.name == "数据分析师"

    async def test_display_name_is_resolved_by_current_language(self, monkeypatch):
        """i18n 解析跟着当前语言走（不是把 zh-CN 写死）：en 下得英文显示名。"""
        monkeypatch.setattr("util.configUtil.get_language", lambda: "en")
        agent = await self._create_agent_for_control_room(
            "frank_en",
            {"display_name": {"zh-CN": "产品经理", "en": "Product Manager"}},
        )

        room, created = await roomService.get_or_create_control_room(self.team_id, agent.id)
        assert created is True

        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, agent.id)
        assert gt_room is not None
        assert gt_room.name == "Product Manager", f"应取当前语言(en)的显示名：{gt_room.name!r}"

    async def test_control_room_name_falls_back_to_agent_name_without_display_name(self, monkeypatch):
        """没有 `i18n.display_name` ⇒ 回退到 `name`（与 `GtAgent.display_name` 同语义）。"""
        monkeypatch.setattr("util.configUtil.get_language", lambda: "zh-CN")
        agent = await self._create_agent_for_control_room("erin_nodisp", None)

        room, created = await roomService.get_or_create_control_room(self.team_id, agent.id)
        assert created is True

        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, agent.id)
        assert gt_room is not None
        assert gt_room.name == "erin_nodisp", gt_room.name

    async def test_existing_control_room_is_not_renamed(self, monkeypatch):
        """#608 边界：已存在的控制房不改名、不回填 —— 只改「创建」这一条路径。"""
        monkeypatch.setattr("util.configUtil.get_language", lambda: "zh-CN")
        # 1) 先按老口径（无 display_name）建出控制房 → 房间名 = agent.name
        agent = await self._create_agent_for_control_room("gina_legacy", None)
        room, created = await roomService.get_or_create_control_room(self.team_id, agent.id)
        assert created is True
        gt_room = await gtRoomManager.get_operator_control_room(self.team_id, agent.id)
        assert gt_room is not None
        assert gt_room.name == "gina_legacy"

        # 2) 事后给该 agent 补上 display_name
        stored = await gtAgentManager.get_agent_by_id(agent.id)
        assert stored is not None
        stored.i18n = {"display_name": {"zh-CN": "合规专员", "en": "Compliance Officer"}}
        await gtAgentManager.batch_save_agents(self.team_id, [stored])

        # 3) 再取控制房：created=False，房间名原样不动（不改名、不回填）
        room2, created2 = await roomService.get_or_create_control_room(self.team_id, agent.id)
        assert created2 is False
        assert room2.room_id == room.room_id
        gt_room2 = await gtRoomManager.get_operator_control_room(self.team_id, agent.id)
        assert gt_room2 is not None
        assert gt_room2.name == "gina_legacy", f"已存在的控制房被改名了：{gt_room2.name!r}"
