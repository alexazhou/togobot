"""integration tests for ClaudeSdkAgentDriver send/skip routing behavior"""
from collections.abc import AsyncIterator
from datetime import datetime
import os
import sys
from typing import Any
from unittest.mock import patch

import pytest

from dal.db import gtScheduleJobManager, gtTeamManager
from model.dbModel.agentMessage import AgentMessage
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtAgentHistory import GtAgentHistory
from service import roomService, agentService, ormService, persistenceService
from service import funcToolService, presetService
from service.agentService import Agent
from service.agentService import promptBuilder
from service.agentService.driver.claudeSdkDriver import ClaudeSdkAgentDriver
from service.agentService.driver.base import AgentDriverConfig
from service.funcToolService.core import get_tools
from service.agentService.toolRegistry import CATEGORY_CONFIG
from constants import (
    DriverType,
    RoleTemplateType,
    ScheduleJobStatus,
    ScheduleJobType,
    SpecialAgent,
    ToolCategory,
)
from util import llmApiUtil, configUtil
from util.configUtil.configTypes import TeamPreset, AgentPreset, DeptNodePreset
from ...base import ServiceTestCase

TEAM = "test_team"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")



class TestSdkDoSend(ServiceTestCase):
    """测试 ClaudeSdkAgentDriver._handle_claude_sdk_tool_call：当前房间 vs 跨房间发言的路由与 done 标记行为。"""

    @classmethod
    async def async_setup_class(cls) -> None:
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await roomService.startup()
        await funcToolService.startup()
        await presetService._import_role_templates_from_app_config()
        await agentService.startup()
        
        cfg = TeamPreset(
            name=TEAM,
            agents=[
                AgentPreset(name="alice", role_template="alice"),
                AgentPreset(name="bob", role_template="bob"),
            ],
            dept_tree=DeptNodePreset(
                dept_name="研发部",
                responsibility="负责协作与开发",
                manager="alice",
                agents=["alice", "bob"],
            ),
        )
        await presetService._import_team_from_config(cfg)
        await agentService.load_all_team_agents()

    @classmethod
    async def async_teardown_class(cls) -> None:
        await agentService.shutdown()
        funcToolService.shutdown()
        roomService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    async def _make_driver_with_room(
        self,
        agent_name: str,
        current_room_name: str,
    ) -> tuple[ClaudeSdkAgentDriver, Agent, Any]:
        """创建房间并从服务获取 agent。

        T4 起回合不再绑定房间 / job：房间上下文由 `claim_job` 作为工具结果交给模型，
        runner 也不再往 consumer 上挂 `current_db_task` / `_current_room`（两个字段已删）。
        """
        # 1. roomService 处理持久化和成员关系
        await self.create_room(TEAM, current_room_name, [agent_name])
        room = roomService.get_room_by_key(f"{current_room_name}@{TEAM}")
        await room.activate_scheduling()

        # 2. 从 agentService 获取在内存中已注册好的 agent
        agent = agentService.get_agent(agentService.get_agent_id_by_stable_name(room.team_id, agent_name))

        # 3. 驱动绑定（不调 startup，手动注册 tool_registry）
        driver = ClaudeSdkAgentDriver(agent.job_consumer._turn_runner, AgentDriverConfig(driver_type="claude_sdk"))
        agent.job_consumer._turn_runner.tool_registry.clear()
        for t in funcToolService.get_tools_by_names(["send_chat_msg", "claim_job", "confirm_job"]):
            agent.job_consumer._turn_runner.tool_registry.register(
                t,
                funcToolService.run_tool_call,
            )
        return driver, agent, room

    async def test_send_to_current_room_does_not_set_done(self) -> None:
        """发到当前房间后，本轮不应结束（_turn_done 应为 False）。"""
        driver, agent, room = await self._make_driver_with_room("alice", "lobby")
        await driver._build_claude_sdk_tool("send_chat_msg").handler({"room_name": "lobby", "msg": "hi everyone"})
        assert not driver._turn_done

    async def test_confirm_job_sets_done(self) -> None:
        """`confirm_job` 成功且队列清空后，本轮应结束（`_turn_done` 置 True）。

        T5 起退出判定改为 `tool_name == "confirm_job" and await self.host.all_jobs_confirmed()`：
        驱动不看工具静态标记（`marks_turn_finish` 机制已于 #674 删除），而是看队列里是否
        还留有未完成 job。
        """
        driver, agent, room = await self._make_driver_with_room("alice", "lobby")
        job = await gtScheduleJobManager.create_job(
            agent.gt_agent.id, ScheduleJobType.ROOM_MESSAGE, {"room_id": room.room_id},
        )
        await gtScheduleJobManager.transition_job_status(
            job.id, ScheduleJobStatus.PENDING, ScheduleJobStatus.RUNNING,
        )
        await driver._build_claude_sdk_tool("confirm_job").handler(
            {"job_id": job.id, "confirm_no_need_talk": True},
        )
        assert driver._turn_done
        assert (await gtScheduleJobManager.get_job(job.id)).status == ScheduleJobStatus.COMPLETED

    async def test_confirm_job_with_remaining_job_does_not_set_done(self) -> None:
        """`confirm_job` 成功但队列仍有未完成 job 时，本轮不得结束（`_turn_done` 保持 False）。

        这是 T5「退出由队列是否清空驱动」的核心判据：若沿用静态完成标记，多 job 行动
        会在第一条 job 确认后就被截断，剩余 job 留在队列里没人处理。
        """
        driver, agent, room = await self._make_driver_with_room("alice", "lobby")
        job = await gtScheduleJobManager.create_job(
            agent.gt_agent.id, ScheduleJobType.ROOM_MESSAGE, {"room_id": room.room_id},
        )
        await gtScheduleJobManager.transition_job_status(
            job.id, ScheduleJobStatus.PENDING, ScheduleJobStatus.RUNNING,
        )
        await gtScheduleJobManager.create_job(
            agent.gt_agent.id, ScheduleJobType.ROOM_MESSAGE, {"room_id": room.room_id},
        )
        await driver._build_claude_sdk_tool("confirm_job").handler(
            {"job_id": job.id, "confirm_no_need_talk": True},
        )
        assert (await gtScheduleJobManager.get_job(job.id)).status == ScheduleJobStatus.COMPLETED
        assert driver._turn_done is False

    async def test_send_to_current_room_message_appears(self) -> None:
        """发到当前房间的消息应出现在该房间里。"""
        driver, agent, room = await self._make_driver_with_room("alice", "lobby")
        await driver._build_claude_sdk_tool("send_chat_msg").handler({"room_name": "lobby", "msg": "hi everyone"})
        assert any(m.content == "hi everyone" for m in room.messages)

    async def test_send_to_current_room_result_prompts_to_finish(self) -> None:
        """发到当前房间时，返回结果应提示可以继续或调用 confirm_job。"""
        driver, agent, room = await self._make_driver_with_room("alice", "lobby")
        result = await driver._build_claude_sdk_tool("send_chat_msg").handler({"room_name": "lobby", "msg": "hi"})
        text = result["content"][0]["text"]
        assert "confirm_job" in text
        assert "finish_action" not in text

    async def test_send_cross_room_does_not_set_done(self) -> None:
        """发到其他房间时，不应结束当前轮次。"""
        driver, agent, current_room = await self._make_driver_with_room("alice", "private")
        await self.create_room(TEAM, "group", ["alice"])
        await driver._build_claude_sdk_tool("send_chat_msg").handler({"room_name": "group", "msg": "hello group"})
        assert not driver._turn_done

    async def test_send_cross_room_lands_in_target(self) -> None:
        """跨房间消息应出现在目标房间，而非当前房间。"""
        driver, agent, current_room = await self._make_driver_with_room("alice", "private")
        await self.create_room(TEAM, "group", ["alice"])
        group = roomService.get_room_by_key(f"group@{TEAM}")
        await driver._build_claude_sdk_tool("send_chat_msg").handler({"room_name": "group", "msg": "hello group"})
        assert any(m.content == "hello group" for m in group.messages)
        assert not any(m.content == "hello group" for m in current_room.messages)

    async def test_send_cross_room_result_prompts_to_reply_current(self) -> None:
        """跨房间发言后，结果应提示 agent 还需回复当前房间。"""
        driver, agent, current_room = await self._make_driver_with_room("alice", "private")
        await self.create_room(TEAM, "group", ["alice"])
        result = await driver._build_claude_sdk_tool("send_chat_msg").handler({"room_name": "group", "msg": "hi"})
        text = result["content"][0]["text"]
        assert "消息已送达 group" in text
        assert "本轮发言结束" not in text


class _FakeClaudeClient:
    def __init__(self) -> None:
        self.queries: list[str] = []

    async def query(self, prompt: str) -> None:
        self.queries.append(prompt)

    async def receive_response(self) -> AsyncIterator[None]:
        if False:
            yield None

    async def interrupt(self) -> None:
        return None



class TestClaudeSdkAgentDriver(ServiceTestCase):
    @classmethod
    async def async_setup_class(cls) -> None:
        db_path = cls._get_test_db_path()
        await ormService.startup(db_path)
        await persistenceService.startup()
        await roomService.startup()
        await funcToolService.startup()
        await presetService._import_role_templates_from_app_config()
        await presetService._import_team_from_config(TeamPreset(name=TEAM))
        await agentService.startup()

    @classmethod
    async def async_teardown_class(cls) -> None:
        await agentService.shutdown()
        roomService.shutdown()
        await persistenceService.shutdown()
        await ormService.shutdown()

    async def test_run_queue_turn_requires_started_client(self) -> None:
        await self.create_room(TEAM, "lobby", ["alice"])
        agent = Agent(
            gt_agent=GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="test-model"),
            system_prompt="test",
            driver_config=AgentDriverConfig(driver_type="native"),
        )
        driver = ClaudeSdkAgentDriver(agent.job_consumer._turn_runner, AgentDriverConfig(driver_type="claude_sdk"))

        try:
            await driver.run_queue_turn("queue prompt")
            assert False, "expected RuntimeError"
        except RuntimeError as exc:
            assert "尚未初始化" in str(exc)

    async def test_startup_without_allowed_tools_opens_all_local_tools_and_omits_sdk_allowlist(self) -> None:
        agent = Agent(
            gt_agent=GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="test-model"),
            system_prompt="test",
            driver_config=AgentDriverConfig(driver_type="native"),
        )
        driver = ClaudeSdkAgentDriver(agent.job_consumer._turn_runner, AgentDriverConfig(driver_type="claude_sdk"))

        captured_options = {}

        class _FakeClaudeClient:
            def __init__(self, options: dict[str, Any]) -> None:
                captured_options.update(options)

            async def connect(self) -> None:
                return None

            async def disconnect(self) -> None:
                return None

        with patch("service.agentService.driver.claudeSdkDriver.create_sdk_mcp_server", return_value=object()), \
             patch("service.agentService.driver.claudeSdkDriver.ClaudeAgentOptions", side_effect=lambda **kwargs: kwargs), \
             patch("service.agentService.driver.claudeSdkDriver.ClaudeSDKClient", side_effect=_FakeClaudeClient):
            await driver.startup()

        exported_names = [tool.function.name for tool in agent.job_consumer._turn_runner.tool_registry.export_openai_tools()]
        # expected 口径 = 「已归入 Category 且非 ADMIN」的本地工具（get_task 废弃别名已在 #71 删除）
        expected_names = {
            t.function.name for t in get_tools()
            if CATEGORY_CONFIG.get(t.function.name) not in (None, ToolCategory.ADMIN)
        }
        assert set(exported_names) == expected_names
        assert "get_job" not in exported_names
        assert "allowed_tools" not in captured_options

    async def test_startup_with_tool_allow_specs_keeps_basic_tools_and_passes_sdk_allowlist(self) -> None:
        agent = Agent(
            gt_agent=GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="test-model"),
            system_prompt="test",
            driver_config=AgentDriverConfig(driver_type="native"),
        )
        driver = ClaudeSdkAgentDriver(
            agent.job_consumer._turn_runner,
            AgentDriverConfig(driver_type="claude_sdk", options={"tool_allow_specs": ["Read"]}),
        )

        captured_options = {}

        class _FakeClaudeClient:
            def __init__(self, options: dict[str, Any]) -> None:
                captured_options.update(options)

            async def connect(self) -> None:
                return None

            async def disconnect(self) -> None:
                return None

        with patch("service.agentService.driver.claudeSdkDriver.create_sdk_mcp_server", return_value=object()), \
             patch("service.agentService.driver.claudeSdkDriver.ClaudeAgentOptions", side_effect=lambda **kwargs: kwargs), \
             patch("service.agentService.driver.claudeSdkDriver.ClaudeSDKClient", side_effect=_FakeClaudeClient):
            await driver.startup()

        exported_names = [tool.function.name for tool in agent.job_consumer._turn_runner.tool_registry.export_openai_tools()]
        # 期望口径按 D2 暴露面收敛：隐藏模式（TOGOSPACE_KEEP_LEGACY_ADMIN_TOOLS=0）下
        # 已收敛的基础工具不在模型可见范围内，仍留在 `CATEGORY_CONFIG` 里但不是期望项。
        exposed_names = {tool.function.name for tool in get_tools()}
        basic_tool_names = {
            name for name, cat in CATEGORY_CONFIG.items()
            if cat == ToolCategory.BASIC and name in exposed_names
        }
        assert set(exported_names) == basic_tool_names
        assert captured_options["allowed_tools"] == ["Read"]

    async def test_startup_with_local_tool_names_uses_subset_without_sdk_allowlist(self) -> None:
        agent = Agent(
            gt_agent=GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="test-model"),
            system_prompt="test",
            driver_config=AgentDriverConfig(driver_type="native"),
        )
        driver = ClaudeSdkAgentDriver(
            agent.job_consumer._turn_runner,
            AgentDriverConfig(driver_type="claude_sdk", options={"local_tool_names": ["send_chat_msg", "confirm_job"]}),
        )

        captured_options = {}

        class _FakeClaudeClient:
            def __init__(self, options: dict[str, Any]) -> None:
                captured_options.update(options)

            async def connect(self) -> None:
                return None

            async def disconnect(self) -> None:
                return None

        with patch("service.agentService.driver.claudeSdkDriver.create_sdk_mcp_server", return_value=object()), \
             patch("service.agentService.driver.claudeSdkDriver.ClaudeAgentOptions", side_effect=lambda **kwargs: kwargs), \
             patch("service.agentService.driver.claudeSdkDriver.ClaudeSDKClient", side_effect=_FakeClaudeClient):
            await driver.startup()

        exported_names = [tool.function.name for tool in agent.job_consumer._turn_runner.tool_registry.export_openai_tools()]
        assert exported_names == ["send_chat_msg", "confirm_job"]
        assert "allowed_tools" not in captured_options

    async def test_run_queue_turn_uses_max_retries_as_failed_action_retry_limit(self) -> None:
        await self.create_room(TEAM, "lobby", ["alice"])
        agent = Agent(
            gt_agent=GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="test-model"),
            system_prompt="test",
            driver_config=AgentDriverConfig(driver_type="native"),
        )
        driver = ClaudeSdkAgentDriver(agent.job_consumer._turn_runner, AgentDriverConfig(driver_type="claude_sdk"))
        fake_client = _FakeClaudeClient()
        driver._sdk_client = fake_client

        with patch("service.agentService.driver.claudeSdkDriver._RUN_CHAT_TURN_MAX_RETRIES", 1):
            with pytest.raises(RuntimeError, match="SDK 达到失败行动重试上限仍未完成行动"):
                await driver.run_queue_turn("queue prompt")

        assert len(fake_client.queries) == 2

    async def test_run_queue_turn_sends_turn_prompt_verbatim(self) -> None:
        """T4：驱动不再自造 room prompt（房间上下文改由 `claim_job` 交回模型），
        首个 query 必须就是 host 传进来的 `turn_prompt` 原文。

        旧的「roomName / sender / content 与会话包裹、空行」判据随驱动侧 prompt 拼装一起下线，
        文案格式由 `tests/unit/service/agentService/test_prompt_builder.py` 的
        `test_build_turn_begin_prompt_yaml_format` 覆盖。
        """
        await self.create_room(TEAM, "lobby", ["alice", "bob"])
        agent = Agent(
            gt_agent=GtAgent(id=1, team_id=1, name="alice", role_template_id=1, model="test-model"),
            system_prompt="test",
            driver_config=AgentDriverConfig(driver_type="native"),
        )
        driver = ClaudeSdkAgentDriver(agent.job_consumer._turn_runner, AgentDriverConfig(driver_type="claude_sdk"))
        fake_client = _FakeClaudeClient()
        driver._sdk_client = fake_client

        turn_prompt = promptBuilder.build_turn_begin_prompt("lobby", [
            ("系统提醒", "房间初始化", datetime(2024, 1, 1, 9, 0)),
            ("bob", "hello alice", datetime(2024, 1, 1, 9, 1)),
        ])

        with patch("service.agentService.driver.claudeSdkDriver._RUN_CHAT_TURN_MAX_RETRIES", 0):
            with pytest.raises(RuntimeError, match="SDK 达到失败行动重试上限仍未完成行动"):
                await driver.run_queue_turn(turn_prompt)

        assert len(fake_client.queries) == 1
        assert fake_client.queries[0] == turn_prompt

    async def test_driver_has_no_room_or_finish_action_coupling(self) -> None:
        """T5：claudeSdk driver 与 `room` / `finish_action` 解耦（签名与文案两层都钉住）。

        - `run_queue_turn` / `_run_turn_sdk` / `_consume_response_stream` 都不再收 `room`；
        - 提示词改为 job 队列口径（`claim_job` / `confirm_job`），不再出现 `finish_action`。
        """
        import inspect

        from service.agentService.driver import claudeSdkDriver

        for fn in (
            ClaudeSdkAgentDriver.run_queue_turn,
            ClaudeSdkAgentDriver._run_turn_sdk,
            ClaudeSdkAgentDriver._consume_response_stream,
        ):
            assert "room" not in inspect.signature(fn).parameters, (
                f"{fn.__name__} 仍带 room 参数：房间上下文应由 claim_job 作为工具结果交给模型"
            )

        assert "claim_job" in claudeSdkDriver._HINT_PROMPT
        assert "confirm_job" in claudeSdkDriver._HINT_PROMPT
        assert "finish_action" not in claudeSdkDriver._HINT_PROMPT
        assert "confirm_job" in claudeSdkDriver._REMINDER_PROMPT
        assert "finish_action" not in claudeSdkDriver._REMINDER_PROMPT
