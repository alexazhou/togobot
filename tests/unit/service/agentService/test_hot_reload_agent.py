"""Agent 生命周期的单元测试（不触碰模块级注册表，不启动任何 service）。"""
from unittest.mock import AsyncMock, MagicMock

import pytest

from constants import AgentStatus
from service.agentService.agent import Agent


@pytest.mark.asyncio
async def test_agent_process_job_returns_false_when_closed():
    agent = Agent(gt_agent=MagicMock(id=1, name="Test"), system_prompt="test")
    agent._turn_runner.process_job = AsyncMock()

    agent._restore_initial_status(AgentStatus.CLOSED)
    executed = await agent.process_job(MagicMock(id=10))
    assert executed is False
    agent._turn_runner.process_job.assert_not_awaited()
