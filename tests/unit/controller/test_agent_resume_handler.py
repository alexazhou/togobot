"""`AgentResumeHandler`：队列为空时不拉起消费协程（T3 `step2_technical.md` §3.5）。

「续跑」＝让 FAILED 的 Agent 重新消费它的未完成 job。队列里一条未完成 job 都没有时拉起
只会空转一轮（写一条 ACTIVE 活动再退回 IDLE），所以先判 `has_unfinished_job`，为空直接
告知 `no_job`。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from constants import AgentStatus
from controller import agentController
from exception import TogoException

AGENT_ID = 8


def _agent(status: AgentStatus = AgentStatus.FAILED):
    return SimpleNamespace(
        status=status,
        gt_agent=SimpleNamespace(id=AGENT_ID, name="李哥", display_name="李哥"),
    )


def _handler():
    handler = object.__new__(agentController.AgentResumeHandler)
    captured: list = []
    handler.return_json = captured.append
    return handler, captured


@pytest.fixture
def patched(monkeypatch):
    agent = _agent()
    monkeypatch.setattr(agentController.agentService, "get_agent_or_none", lambda _id: agent)
    has_unfinished_job = AsyncMock(return_value=False)
    monkeypatch.setattr(agentController.gtScheduleJobManager, "has_unfinished_job", has_unfinished_job)
    start_worker = MagicMock()
    monkeypatch.setattr(agentController.schedulerService, "start_agent_worker", start_worker)
    return SimpleNamespace(agent=agent, has_unfinished_job=has_unfinished_job, start_worker=start_worker)


async def test_resume_handler_reports_no_job_without_starting_consumer(patched):
    handler, captured = _handler()

    await handler.post(str(AGENT_ID))

    assert captured == [{"status": "no_job", "agent_id": AGENT_ID}]
    patched.start_worker.assert_not_called()
    patched.has_unfinished_job.assert_awaited_once_with(AGENT_ID)


async def test_resume_handler_resumes_when_job_pending(patched):
    patched.has_unfinished_job.return_value = True
    handler, captured = _handler()

    await handler.post(str(AGENT_ID))

    assert captured == [{"status": "resumed", "agent_id": AGENT_ID}]
    patched.start_worker.assert_called_once_with(AGENT_ID, allow_failed=True)


async def test_resume_handler_rejects_non_failed_agent(patched, monkeypatch):
    monkeypatch.setattr(agentController.agentService, "get_agent_or_none", lambda _id: _agent(AgentStatus.ACTIVE))
    handler, captured = _handler()

    with pytest.raises(TogoException) as exc_info:
        await handler.post(str(AGENT_ID))

    assert exc_info.value.error_code == "agent_not_failed"
    assert captured == []
