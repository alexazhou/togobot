"""JobConsumer 单元测试：队列驱动的消费循环（取 job / 认领 / 标完成都已归 Agent 工具）。"""
import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from constants import AgentActivityStatus, AgentActivityType, AgentStatus, ScheduleJobStatus, ScheduleJobType
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtScheduleJob import GtScheduleJob
from service.agentService.jobConsumer import JobConsumer


@pytest.fixture
def mock_gt_agent():
    gt_agent = MagicMock(spec=GtAgent)
    gt_agent.id = 1
    return gt_agent


@pytest.fixture
def mock_turn_runner():
    turn_runner = MagicMock()
    turn_runner.is_compacting = False
    turn_runner.wait_compact_idle = AsyncMock()
    turn_runner.run_queue_turn = AsyncMock()
    turn_runner.handle_cancel_turn = AsyncMock()
    return turn_runner


@pytest.fixture
def consumer(mock_gt_agent, mock_turn_runner):
    with patch("service.agentService.jobConsumer.AgentTurnRunner", return_value=mock_turn_runner):
        with patch("service.agentService.jobConsumer.agentActivityService") as mock_activity_svc:
            mock_activity_svc.add_activity = AsyncMock()
            c = JobConsumer(gt_agent=mock_gt_agent, system_prompt="test")
            c._mock_activity_service = mock_activity_svc
            yield c


def _job(job_id: int, status: ScheduleJobStatus = ScheduleJobStatus.RUNNING) -> MagicMock:
    job = MagicMock(spec=GtScheduleJob)
    job.id = job_id
    job.status = status
    job.task_data = {"room_id": 1}
    return job


# ─── 队列循环 ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_consume_exits_when_queue_empty(consumer, mock_gt_agent, mock_turn_runner):
    """队列为空时不跑任何一轮行动，直接回 IDLE。"""
    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=False)

        await consumer.consume()

    mock_manager.has_unfinished_job.assert_awaited_once_with(mock_gt_agent.id)
    mock_turn_runner.run_queue_turn.assert_not_awaited()
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_loops_until_queue_empty(consumer, mock_gt_agent, mock_turn_runner):
    """队列非空 → 调 run_queue_turn；每轮结束后跑一次协作任务兜底扫描；队列清空即退出。"""
    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(side_effect=[True, True, False])
        with patch.object(consumer, "_check_and_schedule_collaboration_tasks", new=AsyncMock()) as mock_check:
            await consumer.consume()

    assert mock_turn_runner.run_queue_turn.await_count == 2
    for call in mock_turn_runner.run_queue_turn.await_args_list:
        assert call.args == ()  # 无 job 入参：队列由 runner 自己按未完成口径查
    assert mock_check.await_count == 2
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_marks_running_jobs_failed_on_error(consumer, mock_gt_agent, mock_turn_runner):
    """异常：当前 RUNNING job 逐条置 FAILED，Agent 状态置 FAILED。"""
    running_jobs = [_job(101), _job(102)]
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=RuntimeError("inference failed"))

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.get_running_jobs = AsyncMock(return_value=running_jobs)
        mock_manager.update_job_status = AsyncMock()

        await consumer.consume()

    assert mock_manager.update_job_status.await_args_list == [
        ((101, ScheduleJobStatus.FAILED), {"error_message": "inference failed"}),
        ((102, ScheduleJobStatus.FAILED), {"error_message": "inference failed"}),
    ]
    assert consumer.status == AgentStatus.FAILED
    assert consumer._mock_activity_service.add_activity.await_args_list[-1].kwargs == {
        "gt_agent": mock_gt_agent,
        "activity_type": AgentActivityType.AGENT_STATE,
        "status": AgentActivityStatus.SUCCEEDED,
        "detail": AgentStatus.FAILED.name,
        "error_message": "inference failed",
    }


@pytest.mark.asyncio
async def test_consume_passes_error_to_job_without_touching_other_jobs(consumer, mock_gt_agent, mock_turn_runner):
    """异常时只作用于当前 RUNNING job（PENDING / NOTIFIED 的不动）。"""
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=RuntimeError("boom"))

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.get_running_jobs = AsyncMock(return_value=[])
        mock_manager.update_job_status = AsyncMock()

        await consumer.consume()

    mock_manager.update_job_status.assert_not_called()
    assert consumer.status == AgentStatus.FAILED


@pytest.mark.asyncio
async def test_consume_failure_does_not_auto_restart(consumer, mock_turn_runner):
    """FAILED 收尾后不自动续起（队列里还有 job 也不原地重启）。"""
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=RuntimeError("boom"))
    consumer._aio_consumer_task = asyncio.current_task()

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.get_running_jobs = AsyncMock(return_value=[])
        mock_manager.update_job_status = AsyncMock()
        with patch.object(consumer, "start") as mock_start:
            await consumer.consume()

    mock_start.assert_not_called()
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.FAILED


@pytest.mark.asyncio
async def test_consume_clears_task_before_setting_idle(consumer, mock_turn_runner):
    """退出时先清 `_aio_consumer_task` 再置 IDLE，且不再尾部递归调用 `self.start()`。"""
    consumer._aio_consumer_task = asyncio.current_task()
    observed_task_during_idle = "unset"

    async def _record_idle(status, error_message=None):
        nonlocal observed_task_during_idle
        if status == AgentStatus.IDLE:
            observed_task_during_idle = consumer._aio_consumer_task
        consumer.status = status

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(side_effect=[True, False])
        with patch.object(consumer, "_check_and_schedule_collaboration_tasks", new=AsyncMock()):
            with patch.object(consumer, "_set_status", side_effect=_record_idle):
                with patch.object(consumer, "start") as mock_start:
                    await consumer.consume()

    mock_start.assert_not_called()
    assert observed_task_during_idle is None
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.IDLE


# ─── cancel_current_turn 相关测试 ────────────────────────────


def test_cancel_current_turn_returns_false_when_not_active(consumer):
    """非 ACTIVE 状态时，cancel_current_turn 返回 False。"""
    consumer.status = AgentStatus.IDLE
    assert consumer.cancel_current_turn() is False

    consumer.status = AgentStatus.FAILED
    assert consumer.cancel_current_turn() is False


def test_cancel_current_turn_returns_false_when_no_consumer_task(consumer):
    """ACTIVE 但无消费协程时，cancel_current_turn 返回 False。"""
    consumer.status = AgentStatus.ACTIVE
    consumer._aio_consumer_task = None
    assert consumer.cancel_current_turn() is False


def test_cancel_current_turn_returns_false_when_task_already_done(consumer):
    """ACTIVE 但协程已结束时，cancel_current_turn 返回 False。"""
    consumer.status = AgentStatus.ACTIVE
    done_task = MagicMock()
    done_task.done.return_value = True
    consumer._aio_consumer_task = done_task
    assert consumer.cancel_current_turn() is False


def test_cancel_current_turn_sets_flag_and_cancels_task(consumer):
    """正常情况下，cancel_current_turn 设置 _cancel_requested 并取消 Task。"""
    consumer.status = AgentStatus.ACTIVE
    mock_task = MagicMock()
    mock_task.done.return_value = False
    consumer._aio_consumer_task = mock_task

    result = consumer.cancel_current_turn()

    assert result is True
    assert consumer._cancel_requested is True
    mock_task.cancel.assert_called_once()


# ─── 人工停止 ────────────────────────────────────────────────


def _simulate_human_cancel(consumer):
    def _side_effect(*args, **kwargs):
        consumer._cancel_requested = True
        raise asyncio.CancelledError
    return _side_effect


@pytest.mark.asyncio
async def test_consume_handles_cancel_request(consumer, mock_gt_agent, mock_turn_runner):
    """人工取消：CancelledError + _cancel_requested=True → 收尾当前 RUNNING job 并回 IDLE。"""
    running_jobs = [_job(200)]
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=_simulate_human_cancel(consumer))

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.get_running_jobs = AsyncMock(return_value=running_jobs)
        mock_manager.update_job_status = AsyncMock()

        await consumer.consume()

    # handle_cancel_turn 应被调用（不再传 job 入参）
    mock_turn_runner.handle_cancel_turn.assert_awaited_once_with()
    # 当前 RUNNING job 应被置 CANCELLED
    mock_manager.update_job_status.assert_awaited_once_with(
        200, ScheduleJobStatus.CANCELLED, error_message="cancelled by user",
    )
    # 活动记录应包含 CANCELLED
    cancel_activity_calls = [
        call for call in consumer._mock_activity_service.add_activity.await_args_list
        if call.kwargs.get("status") == AgentActivityStatus.CANCELLED
    ]
    assert len(cancel_activity_calls) == 1
    assert cancel_activity_calls[0].kwargs["detail"] == "Turn 被操作者停止"
    # 最终状态应是 IDLE（不是 FAILED）
    assert consumer.status == AgentStatus.IDLE
    # flag 应已重置
    assert consumer._cancel_requested is False


@pytest.mark.asyncio
async def test_consume_human_cancel_skips_auto_restart(consumer, mock_turn_runner):
    """人工停止退出时**不**自动续起：即使队列里还有别的未完成 job 也不原地重启。"""
    consumer._aio_consumer_task = asyncio.current_task()
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=_simulate_human_cancel(consumer))

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.get_running_jobs = AsyncMock(return_value=[_job(210)])
        mock_manager.update_job_status = AsyncMock()
        with patch.object(consumer, "start") as mock_start:
            await consumer.consume()

    mock_start.assert_not_called()
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_reraises_cancelled_error_when_not_human_stop(consumer, mock_gt_agent, mock_turn_runner):
    """非人工取消的 CancelledError（如 hot reload）应原样 re-raise。"""
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=asyncio.CancelledError)

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.get_running_jobs = AsyncMock(return_value=[])
        mock_manager.update_job_status = AsyncMock()

        consumer._cancel_requested = False

        with pytest.raises(asyncio.CancelledError):
            await consumer.consume()

    mock_turn_runner.handle_cancel_turn.assert_not_awaited()
    mock_manager.update_job_status.assert_not_called()


@pytest.mark.asyncio
async def test_consume_resets_cancel_flag_at_entry(consumer, mock_turn_runner):
    """consume() 入口应防御性重置 _cancel_requested。"""
    consumer._cancel_requested = True  # 残留的脏状态

    with patch("service.agentService.jobConsumer.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=False)

        await consumer.consume()

    assert consumer._cancel_requested is False


# ─── 协作任务兜底扫描（改调 schedulerService.ensure_job） ────────────────


@pytest.mark.asyncio
async def test_check_and_schedule_delegates_to_ensure_job(consumer, mock_gt_agent):
    """有活跃协作任务时，经 `schedulerService.ensure_job` 补建 job（去重/拉起都归它）。"""
    mock_agent_task = MagicMock()
    mock_agent_task.id = 42

    with patch("dal.db.gtAgentTaskManager.get_first_active_task", new=AsyncMock(return_value=mock_agent_task)):
        with patch("service.schedulerService.ensure_job", new=AsyncMock()) as mock_ensure:
            await consumer._check_and_schedule_collaboration_tasks()

    mock_ensure.assert_awaited_once_with(
        mock_gt_agent.id,
        ScheduleJobType.TODO_TASK,
        {"agent_task_id": 42},
    )


@pytest.mark.asyncio
async def test_check_and_schedule_skips_when_no_active_task(consumer):
    """无活跃协作任务时，不调 ensure_job。"""
    with patch("dal.db.gtAgentTaskManager.get_first_active_task", new=AsyncMock(return_value=None)):
        with patch("service.schedulerService.ensure_job", new=AsyncMock()) as mock_ensure:
            await consumer._check_and_schedule_collaboration_tasks()

    mock_ensure.assert_not_awaited()
