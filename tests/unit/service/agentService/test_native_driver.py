from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from model.dbModel.gtScheduleJob import GtScheduleJob
from service.agentService.driver.base import AgentDriverConfig
from service.agentService.driver.nativeDriver import NativeAgentDriver
from service.agentService.toolRegistry import AgentToolRegistry
from service.roomService import ToolCallContext
from util import llmApiUtil


def _make_tool(name: str) -> llmApiUtil.OpenAITool:
    return llmApiUtil.OpenAITool(
        function=llmApiUtil.OpenAIFunction(
            name=name,
            description="",
            parameters=llmApiUtil.OpenAIFunctionParameter(type="object", properties={}, required=[]),
        )
    )


@pytest.fixture
def mock_host() -> MagicMock:
    host = MagicMock()
    host.gt_agent = MagicMock()
    host.gt_agent.id = 1
    host.tool_registry = AgentToolRegistry()
    return host


@pytest.fixture
def driver(mock_host: MagicMock) -> NativeAgentDriver:
    config = AgentDriverConfig(driver_type="native", options={})
    return NativeAgentDriver(mock_host, config)


@pytest.mark.asyncio
async def test_native_driver_setup_registers_tools(
    driver: NativeAgentDriver,
    mock_host: MagicMock,
) -> None:
    send_tool = _make_tool("send_chat_msg")
    finish_tool = _make_tool("confirm_job")
    wake_tool = _make_tool("wake_up_agent")
    read_tool = _make_tool("get_time")

    run_tool_call = AsyncMock(return_value={"success": True})
    with patch("service.funcToolService.get_all_tools", return_value=[send_tool, finish_tool, wake_tool, read_tool]) as get_tools, patch(
        "service.funcToolService.run_tool_call",
        run_tool_call,
    ):
        await driver.startup()
        context = ToolCallContext(
            agent_id=1,
            team_id=1,
        )
        result = await mock_host.tool_registry.execute_tool_call(
            llmApiUtil.OpenAIToolCall(
                id="tool_1",
                function={"name": "confirm_job", "arguments": "{}"},
            ),
            context=context,
        )

    setup = driver.turn_setup

    assert setup.max_retries == 3
    # T5：提示词改为 job 队列口径（list_jobs / claim_job / confirm_job），不再提 finish_action
    assert "claim_job" in setup.hint_prompt
    assert "confirm_job" in setup.hint_prompt
    assert "finish_action" not in setup.hint_prompt

    exported_names = [t.function.name for t in mock_host.tool_registry.export_openai_tools()]
    assert exported_names == ["send_chat_msg", "confirm_job", "wake_up_agent", "get_time"]
    get_tools.assert_called_once()

    run_tool_call.assert_called_once()
    called_args, called_context = run_tool_call.call_args.args
    assert called_args == "{}"
    assert called_context.agent_id == 1
    assert called_context.team_id == 1
    assert called_context.tool_name == "confirm_job"
    assert result.success is True


@pytest.mark.asyncio
async def test_native_driver_marks_turn_finish_removed(
    driver: NativeAgentDriver,
    mock_host: MagicMock,
) -> None:
    """T5 起 Driver 不再静态标记「哪个工具结束 turn」；#674 起该机制已整条删除。

    结束由队列是否清空驱动：`agentTurnRunner` 在成功的 `confirm_job` 批次收尾时查
    `all_jobs_confirmed()`。若还给某个工具打静态标记，它在没有清空队列时就会
    提前结束行动。

    #674 把 `marks_turn_finish` 字段与参数一并删掉后，这里的判据从「每个工具都标 False」
    换成「注册结果根本没有这个字段」——字段若被重新加回来，本用例立刻变红。
    """
    list_tool = _make_tool("list_jobs")
    confirm_tool = _make_tool("confirm_job")
    claim_tool = _make_tool("claim_job")
    run_tool_call = AsyncMock(return_value={"success": True})

    with patch(
        "service.funcToolService.get_all_tools",
        return_value=[list_tool, confirm_tool, claim_tool],
    ), patch("service.funcToolService.run_tool_call", run_tool_call):
        await driver.startup()

    for name in ("list_jobs", "confirm_job", "claim_job"):
        registered = mock_host.tool_registry.get_registered_tool(name)
        assert registered is not None, f"工具未注册: {name}"
        assert not hasattr(registered, "marks_turn_finish"), (
            f"#674 起 marks_turn_finish 机制已删（{name} 又带上了这个字段）"
        )


@pytest.mark.asyncio
async def test_native_driver_run_queue_turn_is_disabled(driver: NativeAgentDriver) -> None:
    """host 自己跑 turn loop：driver 侧的 run_queue_turn 入口必须显式拒绝（不静默空跑）。"""
    with pytest.raises(RuntimeError, match="不再直接执行 run_queue_turn"):
        await driver.run_queue_turn(turn_prompt="queue prompt")


@pytest.mark.asyncio
async def test_native_driver_ignores_local_tool_names_and_uses_basic_category(mock_host: MagicMock) -> None:
    send_tool = _make_tool("send_chat_msg")
    finish_tool = _make_tool("confirm_job")
    wake_tool = _make_tool("wake_up_agent")
    read_tool = _make_tool("get_time")
    run_tool_call = AsyncMock(return_value={"success": True})

    driver = NativeAgentDriver(
        mock_host,
        AgentDriverConfig(driver_type="native", options={"local_tool_names": ["get_time"]}),
    )

    with patch("service.funcToolService.get_all_tools", return_value=[send_tool, finish_tool, wake_tool, read_tool]) as get_tools, patch(
        "service.funcToolService.run_tool_call",
        run_tool_call,
    ):
        await driver.startup()

    get_tools.assert_called_once()
    exported_names = [t.function.name for t in mock_host.tool_registry.export_openai_tools()]
    assert exported_names == ["send_chat_msg", "confirm_job", "wake_up_agent", "get_time"]


@pytest.mark.asyncio
async def test_native_driver_root_leader_gets_admin_tools(mock_host: MagicMock) -> None:
    """is_root_leader=True 的 native agent 应获得 ADMIN 类工具。"""
    send_tool = _make_tool("send_chat_msg")
    finish_tool = _make_tool("confirm_job")
    admin_tool = _make_tool("create_agent")   # ADMIN 类

    driver = NativeAgentDriver(
        mock_host,
        AgentDriverConfig(driver_type="native", options={"is_root_leader": True}),
    )

    with patch("service.funcToolService.get_all_tools", return_value=[send_tool, finish_tool, admin_tool]):
        await driver.startup()

    exported_names = [t.function.name for t in mock_host.tool_registry.export_openai_tools()]
    assert "create_agent" in exported_names
    assert "send_chat_msg" in exported_names


@pytest.mark.asyncio
async def test_native_driver_non_root_leader_no_admin_tools(mock_host: MagicMock) -> None:
    """is_root_leader=False（默认）的 native agent 不应获得 ADMIN 类工具。"""
    send_tool = _make_tool("send_chat_msg")
    finish_tool = _make_tool("confirm_job")
    admin_tool = _make_tool("create_agent")   # ADMIN 类

    driver = NativeAgentDriver(
        mock_host,
        AgentDriverConfig(driver_type="native", options={}),
    )

    with patch("service.funcToolService.get_all_tools", return_value=[send_tool, finish_tool, admin_tool]):
        await driver.startup()

    exported_names = [t.function.name for t in mock_host.tool_registry.export_openai_tools()]
    assert "create_agent" not in exported_names
    assert "send_chat_msg" in exported_names
