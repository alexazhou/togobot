"""JobConsumer 单元测试：队列驱动的消费循环（取 job / 认领 / 标完成都已归 Agent 工具）。"""
import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from constants import AgentActivityStatus, AgentActivityType, AgentStatus, ScheduleJobStatus, ScheduleJobType
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtScheduleJob import GtScheduleJob
from service.agentService.agent import Agent as JobConsumer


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
    with patch("service.agentService.agent.AgentTurnRunner", return_value=mock_turn_runner):
        with patch("service.agentService.agent.agentActivityService") as mock_activity_svc:
            mock_activity_svc.add_activity = AsyncMock()
            c = JobConsumer(gt_agent=mock_gt_agent, system_prompt="test")
            c._mock_activity_service = mock_activity_svc
            yield c


def _job(job_id: int, status: ScheduleJobStatus = ScheduleJobStatus.RUNNING) -> MagicMock:
    job = MagicMock(spec=GtScheduleJob)
    job.id = job_id
    job.status = status
    job.job_data = {"room_id": 1}
    return job


# ─── 队列循环 ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_consume_exits_when_queue_empty(consumer, mock_gt_agent, mock_turn_runner):
    """队列为空时不跑任何一轮行动，直接回 IDLE。"""
    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=False)

        await consumer.consume()

    mock_manager.has_unfinished_job.assert_awaited_with(mock_gt_agent.id)
    # 两次：循环判空 + 收尾复查（复查仍为空 → 不续起）
    assert mock_manager.has_unfinished_job.await_count == 2
    mock_turn_runner.run_queue_turn.assert_not_awaited()
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_loops_until_queue_empty(consumer, mock_gt_agent, mock_turn_runner):
    """队列非空 → 调 run_queue_turn；队列清空即退出。"""
    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        # 第 4 次是收尾复查（队列仍为空）
        mock_manager.has_unfinished_job = AsyncMock(side_effect=[True, True, False, False])
        await consumer.consume()

    assert mock_turn_runner.run_queue_turn.await_count == 2
    for call in mock_turn_runner.run_queue_turn.await_args_list:
        assert call.args == ()  # 无 job 入参：队列由 runner 自己按未完成口径查
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_marks_running_jobs_failed_on_error(consumer, mock_gt_agent, mock_turn_runner):
    """异常：当前 RUNNING job 批量置 FAILED，Agent 状态置 FAILED。"""
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=RuntimeError("inference failed"))

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_agent_jobs_status = AsyncMock(return_value=2)

        await consumer.consume()

    mock_manager.transition_agent_jobs_status.assert_awaited_once_with(
        [mock_gt_agent.id],
        [ScheduleJobStatus.RUNNING],
        ScheduleJobStatus.FAILED,
        error_message="inference failed",
    )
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

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_agent_jobs_status = AsyncMock(return_value=0)

        await consumer.consume()

    mock_manager.transition_agent_jobs_status.assert_awaited_once_with(
        [mock_gt_agent.id], [ScheduleJobStatus.RUNNING], ScheduleJobStatus.FAILED, error_message="boom",
    )
    assert consumer.status == AgentStatus.FAILED


@pytest.mark.asyncio
async def test_consume_failure_does_not_auto_restart(consumer, mock_turn_runner):
    """FAILED 收尾后不自动续起（队列里还有 job 也不原地重启，且不做收尾复查）。"""
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=RuntimeError("boom"))
    consumer._aio_consumer_task = asyncio.current_task()

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_agent_jobs_status = AsyncMock(return_value=0)
        with patch.object(consumer, "start") as mock_start:
            await consumer.consume()

    mock_start.assert_not_called()
    assert mock_manager.has_unfinished_job.await_count == 1  # 只有循环判空，没走收尾复查
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.FAILED


@pytest.mark.asyncio
async def test_consume_clears_task_before_setting_idle(consumer, mock_turn_runner):
    """退出时先清 `_aio_consumer_task` 再置 IDLE；复查无新 job 时不续起（`start` 不被调用）。"""
    consumer._aio_consumer_task = asyncio.current_task()
    observed_task_during_idle = "unset"

    async def _record_idle(status, error_message=None):
        nonlocal observed_task_during_idle
        if status == AgentStatus.IDLE:
            observed_task_during_idle = consumer._aio_consumer_task
        consumer.status = status

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        # 第 3 次是收尾复查（队列仍为空）
        mock_manager.has_unfinished_job = AsyncMock(side_effect=[True, False, False])
        with patch.object(consumer, "_set_status", side_effect=_record_idle):
            with patch.object(consumer, "start") as mock_start:
                await consumer.consume()

    mock_start.assert_not_called()
    assert observed_task_during_idle is None
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.IDLE


# ─── 收尾复查（自动续起）────────────────────────────────────


@pytest.mark.asyncio
async def test_consume_restarts_when_job_arrives_during_drain(consumer, mock_gt_agent, mock_turn_runner):
    """窄窗口：判空为 False 之后又落库了新 job → 收尾复查发现并自动续起。

    复查必须发生在「清空 `_aio_consumer_task` + 置回 IDLE」之后：那样新协程才能正常接棒。
    """
    consumer._aio_consumer_task = asyncio.current_task()
    answers = [True, False, True]  # 循环判空 → 清空 → 收尾复查（新 job 已落库）
    calls: list[int] = []
    at_recheck: dict[str, object] = {}

    async def _has_unfinished(agent_id: int) -> bool:
        calls.append(agent_id)
        if len(calls) == len(answers):  # 最后一次 = 收尾复查
            at_recheck["task"] = consumer._aio_consumer_task
            at_recheck["status"] = consumer.status
        return answers[len(calls) - 1]

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = _has_unfinished
        with patch.object(consumer, "start") as mock_start:
            await consumer.consume()

    assert calls == [mock_gt_agent.id] * 3
    assert mock_turn_runner.run_queue_turn.await_count == 1
    assert at_recheck == {"task": None, "status": AgentStatus.IDLE}
    mock_start.assert_called_once_with()


@pytest.mark.asyncio
async def test_consume_drained_exit_does_not_restart_when_recheck_is_empty(consumer, mock_turn_runner):
    """正常收尾复查仍无未完成 job → 不续起（`start` 不被调用）。"""
    consumer._aio_consumer_task = asyncio.current_task()

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(side_effect=[True, False, False])
        with patch.object(consumer, "start") as mock_start:
            await consumer.consume()

    mock_start.assert_not_called()
    assert mock_manager.has_unfinished_job.await_count == 3
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_recheck_restart_really_runs_new_consumer_task(consumer, mock_turn_runner):
    """复查为真时真的起了新消费协程把剩下的 job 跑掉（不是只调了个替身）。"""
    consumer._aio_consumer_task = asyncio.current_task()
    # 外层：True→跑一轮 / False→清空 / 复查 True；新协程：True→跑一轮 / False→清空 / 复查 False
    answers = [True, False, True, True, False, False]
    served = {"n": 0}

    async def _has_unfinished(agent_id: int) -> bool:
        value = answers[served["n"]]
        served["n"] += 1
        return value

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = _has_unfinished
        await consumer.consume()
        new_task = consumer._aio_consumer_task
        assert new_task is not None
        assert new_task is not asyncio.current_task()
        await asyncio.wait_for(new_task, 5)

    assert served["n"] == 6
    assert mock_turn_runner.run_queue_turn.await_count == 2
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
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=_simulate_human_cancel(consumer))

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_agent_jobs_status = AsyncMock(return_value=1)

        await consumer.consume()

    # handle_cancel_turn 应被调用（不再传 job 入参）
    mock_turn_runner.handle_cancel_turn.assert_awaited_once_with()
    # 当前 RUNNING job 应被置 CANCELLED
    mock_manager.transition_agent_jobs_status.assert_awaited_once_with(
        [mock_gt_agent.id],
        [ScheduleJobStatus.RUNNING],
        ScheduleJobStatus.CANCELLED,
        error_message="cancelled by user",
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

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_agent_jobs_status = AsyncMock(return_value=1)
        with patch.object(consumer, "start") as mock_start:
            await consumer.consume()

    mock_start.assert_not_called()
    assert mock_manager.has_unfinished_job.await_count == 1  # 只有循环判空，没走收尾复查
    assert consumer._aio_consumer_task is None
    assert consumer.status == AgentStatus.IDLE


@pytest.mark.asyncio
async def test_consume_reraises_cancelled_error_when_not_human_stop(consumer, mock_gt_agent, mock_turn_runner):
    """非人工取消的 CancelledError（如 hot reload）应原样 re-raise。"""
    mock_turn_runner.run_queue_turn = AsyncMock(side_effect=asyncio.CancelledError)

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=True)
        mock_manager.transition_agent_jobs_status = AsyncMock(return_value=0)

        consumer._cancel_requested = False

        with pytest.raises(asyncio.CancelledError):
            await consumer.consume()

    mock_turn_runner.handle_cancel_turn.assert_not_awaited()
    mock_manager.transition_agent_jobs_status.assert_not_called()
    assert mock_manager.has_unfinished_job.await_count == 1  # 非人工取消也不走收尾复查


@pytest.mark.asyncio
async def test_consume_resets_cancel_flag_at_entry(consumer, mock_turn_runner):
    """consume() 入口应防御性重置 _cancel_requested。"""
    consumer._cancel_requested = True  # 残留的脏状态

    with patch("service.scheduleJobService.gtScheduleJobManager") as mock_manager:
        mock_manager.has_unfinished_job = AsyncMock(return_value=False)

        await consumer.consume()

    assert consumer._cancel_requested is False



