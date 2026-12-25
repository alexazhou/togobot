"""Scheduler Worker 调度循环与 Agent 单 Job 执行器单元测试。

验证职责解耦后的核心不变量：
- `schedulerService` 管理 `_agent_workers` 协程池、队列循环、异常/人工取消收尾、排空复查；
- `Agent` 自主管理状态机（只读 `status`）、单次 `_job_task` 生命周期与 `close()` 防护。
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from constants import AgentActivityStatus, AgentActivityType, AgentStatus, ScheduleJobStatus, ScheduleJobType
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtScheduleJob import GtScheduleJob
from service import schedulerService
from service.agentService.agent import Agent


@pytest.fixture(autouse=True)
def _clean_scheduler_workers():
    schedulerService._agent_workers.clear()
    schedulerService._cancel_requested.clear()
    yield
    for aid in list(schedulerService._agent_workers):
        schedulerService.stop_agent_worker(aid)
    schedulerService._agent_workers.clear()
    schedulerService._cancel_requested.clear()


@pytest.fixture
def mock_gt_agent():
    gt_agent = MagicMock(spec=GtAgent)
    gt_agent.id = 1
    gt_agent.name = "alice"
    return gt_agent


@pytest.fixture
def mock_turn_runner():
    turn_runner = MagicMock()
    turn_runner.is_compacting = False
    turn_runner.has_active_turn = MagicMock(return_value=False)
    turn_runner.wait_compact_idle = AsyncMock()
    turn_runner.process_job = AsyncMock()
    turn_runner.abort_execution = AsyncMock()
    turn_runner.driver = MagicMock()
    turn_runner.driver.shutdown = AsyncMock()
    turn_runner.tool_registry = MagicMock()
    return turn_runner


@pytest.fixture
def agent(mock_gt_agent, mock_turn_runner):
    with patch("service.agentService.agent.AgentTurnRunner", return_value=mock_turn_runner):
        with patch("service.agentService.agent.agentActivityService") as mock_activity_svc:
            mock_activity_svc.add_activity = AsyncMock()
            a = Agent(gt_agent=mock_gt_agent, system_prompt="test")
            a._mock_activity_service = mock_activity_svc
            yield a


def _job(job_id: int, status: ScheduleJobStatus = ScheduleJobStatus.RUNNING) -> MagicMock:
    job = MagicMock(spec=GtScheduleJob)
    job.id = job_id
    job.agent_id = 1
    job.job_type = ScheduleJobType.ROOM_MESSAGE
    job.status = status
    job.job_data = {"room_id": 1}
    return job


# ─── 队列循环 ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_worker_exits_when_queue_empty(agent, mock_gt_agent, mock_turn_runner):
    """队列为空时不跑任何一轮行动，直接保持 IDLE。"""
    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=False)
        await schedulerService._run_agent_worker(mock_gt_agent.id)

    assert mock_manager.has_unfinished_job.await_count == 2  # 循环判空 + 收尾复查
    mock_turn_runner.process_job.assert_not_awaited()
    assert agent.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_worker_exits_when_interrupted_history_has_no_unfinished_job(agent, mock_gt_agent, mock_turn_runner):
    """回归：残留活跃 History 但 DB 无未完成 Job 时，不进入续跑死循环，直接退出回 IDLE。"""
    mock_turn_runner.has_active_turn.return_value = True
    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=False)
        await schedulerService._run_agent_worker(mock_gt_agent.id)

    mock_turn_runner.process_job.assert_not_awaited()
    assert agent.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_worker_loops_until_queue_empty(agent, mock_gt_agent, mock_turn_runner):
    """队列非空 → 认领并调 process_job(job)；队列清空即退出。"""
    j1, j2 = _job(11), _job(12)
    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(side_effect=[j1, j2])), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(side_effect=[True, True, False, False])
        await schedulerService._run_agent_worker(mock_gt_agent.id)

    assert mock_turn_runner.process_job.await_count == 2
    assert mock_turn_runner.process_job.await_args_list[0].args == (j1,)
    assert mock_turn_runner.process_job.await_args_list[1].args == (j2,)
    assert agent.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_worker_marks_exact_job_failed_on_error(agent, mock_gt_agent, mock_turn_runner):
    """异常：按 job.id 精确将当前 RUNNING job 置 FAILED，Agent 状态置 FAILED。"""
    mock_turn_runner.process_job = AsyncMock(side_effect=RuntimeError("inference failed"))
    j1 = _job(21)

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=j1)), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_job_status = AsyncMock(return_value=j1)

        await schedulerService._run_agent_worker(mock_gt_agent.id)

    mock_manager.transition_job_status.assert_awaited_once_with(
        21,
        ScheduleJobStatus.RUNNING,
        ScheduleJobStatus.FAILED,
        error_message="inference failed",
    )
    assert agent.status == AgentStatus.FAILED
    assert agent._mock_activity_service.add_activity.await_args_list[-1].kwargs == {
        "gt_agent": mock_gt_agent,
        "activity_type": AgentActivityType.AGENT_STATE,
        "status": AgentActivityStatus.SUCCEEDED,
        "detail": AgentStatus.FAILED.name,
        "error_message": "inference failed",
    }


@pytest.mark.asyncio
async def test_worker_failure_does_not_auto_restart(agent, mock_gt_agent, mock_turn_runner):
    """FAILED 收尾后不自动续起，且不做收尾复查。"""
    mock_turn_runner.process_job = AsyncMock(side_effect=RuntimeError("boom"))
    schedulerService._agent_workers[mock_gt_agent.id] = asyncio.current_task()
    j1 = _job(22)

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=j1)), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager, \
         patch.object(schedulerService, "start_agent_worker") as mock_start:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_job_status = AsyncMock(return_value=j1)
        await schedulerService._run_agent_worker(mock_gt_agent.id)

    mock_start.assert_not_called()
    assert mock_manager.has_unfinished_job.await_count == 1
    assert mock_gt_agent.id not in schedulerService._agent_workers
    assert agent.status == AgentStatus.FAILED


# ─── 收尾复查（自动续起）────────────────────────────────────


@pytest.mark.asyncio
async def test_worker_restarts_when_job_arrives_during_drain(agent, mock_gt_agent, mock_turn_runner):
    """窄窗口：判空为 False 之后又落库了新 job → 收尾复查发现并自动续起。"""
    schedulerService._agent_workers[mock_gt_agent.id] = asyncio.current_task()
    answers = [True, False, True]
    calls: list[int] = []
    at_recheck: dict[str, object] = {}

    async def _has_unfinished(agent_id: int) -> bool:
        calls.append(agent_id)
        if len(calls) == len(answers):
            at_recheck["in_workers"] = agent_id in schedulerService._agent_workers
            at_recheck["status"] = agent.status
        return answers[len(calls) - 1]

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=_job(31))), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager, \
         patch.object(schedulerService, "start_agent_worker") as mock_start:
        mock_manager.has_unfinished_job = _has_unfinished
        await schedulerService._run_agent_worker(mock_gt_agent.id)

    assert calls == [mock_gt_agent.id] * 3
    assert mock_turn_runner.process_job.await_count == 1
    assert at_recheck == {"in_workers": False, "status": AgentStatus.IDLE}
    mock_start.assert_called_once_with(mock_gt_agent.id)


@pytest.mark.asyncio
async def test_worker_recheck_restart_really_runs_new_worker_task(agent, mock_gt_agent, mock_turn_runner):
    """复查为真时真的起了新调度协程把剩下的 job 跑掉。"""
    schedulerService._agent_workers[mock_gt_agent.id] = asyncio.current_task()
    answers = [True, False, True, True, False, False]
    served = {"n": 0}

    async def _has_unfinished(agent_id: int) -> bool:
        value = answers[served["n"]]
        served["n"] += 1
        return value

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(side_effect=[_job(41), _job(42)])), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = _has_unfinished
        await schedulerService._run_agent_worker(mock_gt_agent.id)
        new_task = schedulerService._agent_workers.get(mock_gt_agent.id)
        assert new_task is not None
        assert new_task is not asyncio.current_task()
        await asyncio.wait_for(new_task, 5)

    assert served["n"] == 6
    assert mock_turn_runner.process_job.await_count == 2
    assert mock_gt_agent.id not in schedulerService._agent_workers
    assert agent.status == AgentStatus.IDLE


# ─── cancel_agent_turn 相关测试 ────────────────────────────


def test_cancel_agent_turn_guards(agent, mock_gt_agent):
    """非 ACTIVE / 无 worker / worker 已结束时，cancel_agent_turn 返回 False；正常情况置位并 cancel。"""
    with patch("service.schedulerService.agentService.get_agent_or_none", return_value=agent):
        agent._restore_initial_status(AgentStatus.IDLE)
        assert schedulerService.cancel_agent_turn(mock_gt_agent.id) is False

        agent._restore_initial_status(AgentStatus.ACTIVE)
        assert schedulerService.cancel_agent_turn(mock_gt_agent.id) is False

        done_task = MagicMock()
        done_task.done.return_value = True
        schedulerService._agent_workers[mock_gt_agent.id] = done_task
        assert schedulerService.cancel_agent_turn(mock_gt_agent.id) is False

        live_task = MagicMock()
        live_task.done.return_value = False
        schedulerService._agent_workers[mock_gt_agent.id] = live_task
        assert schedulerService.cancel_agent_turn(mock_gt_agent.id) is True
        assert mock_gt_agent.id in schedulerService._cancel_requested
        live_task.cancel.assert_called_once()


# ─── 人工停止与非人工取消 ────────────────────────────────────


@pytest.mark.asyncio
async def test_worker_handles_user_cancel_and_waits_job_task(agent, mock_gt_agent, mock_turn_runner):
    """人工停止：先确保 `_job_task` 彻底退出 → 停房间 → 按 job.id 迁 CANCELLED → 不自动续起。"""
    started = asyncio.Event()
    child_exited = asyncio.Event()

    async def _blocking_process(job):
        started.set()
        try:
            await asyncio.sleep(60)
        finally:
            child_exited.set()

    mock_turn_runner.process_job = AsyncMock(side_effect=_blocking_process)
    j1 = _job(51)

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService.agentService.get_agent_or_none", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=j1)), \
         patch("service.schedulerService.agentActivityService.add_activity", new=AsyncMock()) as mock_sched_act, \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager, \
         patch.object(schedulerService, "start_agent_worker") as mock_start:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.list_unfinished_room_ids = AsyncMock(return_value=[])
        mock_manager.transition_job_status = AsyncMock(return_value=j1)

        worker_task = asyncio.create_task(schedulerService._run_agent_worker(mock_gt_agent.id))
        schedulerService._agent_workers[mock_gt_agent.id] = worker_task
        await asyncio.wait_for(started.wait(), 2)

        assert schedulerService.cancel_agent_turn(mock_gt_agent.id) is True
        await asyncio.wait_for(worker_task, 2)

    assert child_exited.is_set()
    assert agent._job_task is None
    mock_turn_runner.abort_execution.assert_awaited_once_with(is_user_cancel=True)
    mock_manager.transition_job_status.assert_awaited_once_with(
        51, ScheduleJobStatus.RUNNING, ScheduleJobStatus.CANCELLED, error_message="cancelled by user",
    )
    mock_sched_act.assert_awaited_once()
    mock_start.assert_not_called()
    assert agent.status == AgentStatus.IDLE
    assert mock_gt_agent.id not in schedulerService._cancel_requested


@pytest.mark.asyncio
async def test_worker_reraises_non_human_cancelled_error(agent, mock_gt_agent, mock_turn_runner):
    """非人工取消的 CancelledError（如停团队）应调 abort_execution(is_user_cancel=False) 后原样 re-raise。"""
    mock_turn_runner.process_job = AsyncMock(side_effect=asyncio.CancelledError)
    j1 = _job(61)

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=j1)), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        with pytest.raises(asyncio.CancelledError):
            await schedulerService._run_agent_worker(mock_gt_agent.id)

    mock_turn_runner.abort_execution.assert_awaited_once_with(is_user_cancel=False)
    assert agent.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_agent_close_cancels_job_task_and_worker_exits_without_touching_db(agent, mock_gt_agent, mock_turn_runner):
    """回归 P1-A：Agent.close() 置 CLOSED 并无超时等待 _job_task 退出；claim 后遇 CLOSED 早退不写 DB。"""
    j1 = _job(71)
    agent._restore_initial_status(AgentStatus.CLOSED)

    with patch("service.schedulerService.agentService.get_agent", return_value=agent), \
         patch("service.schedulerService._claim_next_valid_job_for_agent", new=AsyncMock(return_value=j1)), \
         patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_job_status = AsyncMock()
        await schedulerService._run_agent_worker(mock_gt_agent.id)

    mock_manager.transition_job_status.assert_not_awaited()
    assert agent.status == AgentStatus.CLOSED


@pytest.mark.asyncio
async def test_agent_close_waits_for_running_job_task_before_driver_shutdown(agent, mock_turn_runner):
    """Agent.close() 先置 CLOSED，再取消并等待 _job_task 彻底退出，最后才关 driver。"""
    order: list[str] = []
    started = asyncio.Event()

    async def _blocking_process(job):
        started.set()
        try:
            await asyncio.sleep(60)
        finally:
            order.append("job_task_done")

    mock_turn_runner.process_job = AsyncMock(side_effect=_blocking_process)
    mock_turn_runner.driver.shutdown = AsyncMock(side_effect=lambda: order.append("driver_shutdown"))

    proc = asyncio.create_task(agent.process_job(_job(81)))
    await asyncio.wait_for(started.wait(), 2)
    await agent.close()
    await asyncio.gather(proc, return_exceptions=True)

    assert agent.status == AgentStatus.CLOSED
    assert agent._job_task is None
    assert order == ["job_task_done", "driver_shutdown"]


def test_agent_service_package_has_no_scheduler_service_import_and_no_legacy_consumer_attrs():
    """§5.2 判据 1：单向依赖静态断言与遗留消费属性清零断言。"""
    import ast
    from pathlib import Path

    pkg_dir = Path(__file__).resolve().parents[4] / "src" / "service" / "agentService"
    for py_file in pkg_dir.rglob("*.py"):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert "schedulerService" not in alias.name, f"{py_file} imports {alias.name}"
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                assert "schedulerService" not in mod, f"{py_file} imports from {mod}"
                for alias in node.names:
                    assert alias.name != "schedulerService", f"{py_file} imports {alias.name}"

    assert not hasattr(Agent, "consume")
    assert not hasattr(Agent, "start_consumer_task")
    assert not hasattr(Agent, "stop_consumer_task")
    assert not hasattr(Agent, "cancel_current_turn")

