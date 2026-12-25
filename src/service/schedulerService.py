"""调度服务：负责调度闸门、Agent 调度协程池、Job 认领/收尾与启动对账。

职责边界：
1. **闸门与生命周期**：`startup` / `shutdown` / `start_schedule` / `stop_schedule`
2. **Worker 控制**：`start_agent_worker` / `stop_agent_worker` / `stop_scheduler_team` / `cancel_agent_turn` / `_run_agent_worker`
3. **入队与对账**：`ensure_job` / `reconcile` / `start_scheduling`（房间与任务领域规则分别由 `roomService` / `taskService` 裁定）
"""
from __future__ import annotations

import asyncio
import logging

from constants import (
    AgentActivityStatus,
    AgentActivityType,
    AgentStatus,
    MessageBusTopic,
    RoomState,
    ScheduleJobStatus,
    ScheduleJobType,
    ScheduleState,
    SpecialAgent,
)
from dal.db import gtAgentTaskManager, gtScheduleJobManager, gtTeamManager
from dal.db.gtScheduleJobManager import job_agent_task_id, job_room_id
from model.coreModel.serviceStatus import ServiceStatusInfo
from model.dbModel.gtAgentTask import GtAgentTask
from model.dbModel.gtAgentTaskEvent import GtAgentTaskEvent
from model.dbModel.gtScheduleJob import GtScheduleJob, ScheduleJobData
from service import (
    agentActivityService,
    agentService,
    messageBus,
    roomService as chat_room,
    scheduleJobService,
    serviceUtil,
    taskService,
)
from service.messageBus import EventBusMessage
from util import asyncUtil, configUtil

logger = logging.getLogger(__name__)

_schedule_state: ScheduleState = ScheduleState.STOPPED
_schedule_not_running_reason: str = ""
_agent_workers: dict[int, asyncio.Task] = {}
_cancel_requested: set[int] = set()

s_status = ServiceStatusInfo(name="schedulerService")


# ─── 1. 调度闸门与服务生命周期 ───────────────────────────────────


def get_schedule_state() -> ScheduleState:
    return _schedule_state


def get_schedule_not_running_reason() -> str:
    """获取调度未运行原因，仅在非 RUNNING 状态时可能有值。"""
    return _schedule_not_running_reason


def _set_schedule_state(state: ScheduleState, reason: str = "") -> None:
    global _schedule_state, _schedule_not_running_reason
    _schedule_state = state
    _schedule_not_running_reason = reason
    messageBus.publish(
        MessageBusTopic.SCHEDULE_STATE_CHANGED,
        schedule_state=_schedule_state.name,
        not_running_reason=_schedule_not_running_reason,
    )


def _unsubscribe() -> None:
    """退订消息总线（startup 失败回滚与 shutdown 共用，幂等）。"""
    messageBus.unsubscribe(MessageBusTopic.ROOM_TURN_SCHEDULED, _on_room_turn_scheduled)
    messageBus.unsubscribe(MessageBusTopic.TASK_EVENT_APPENDED, _on_task_event_appended)


def _reset() -> None:
    """纯资源清理：退订事件、停止所有调度协程并复位调度状态。"""
    global _schedule_state, _schedule_not_running_reason
    # 闸门先复位：清理若中途抛错（stop wrapper 会把异常吞成 warning），
    # 也不能让 _schedule_state 停在 RUNNING 漏给下一个使用者。
    _schedule_state = ScheduleState.STOPPED
    _schedule_not_running_reason = ""
    _unsubscribe()
    for agent_id in list(_agent_workers):
        stop_agent_worker(agent_id)
    _agent_workers.clear()
    _cancel_requested.clear()
    logger.info("Scheduler 已停止运行")
    for runtime_room in chat_room.get_all_rooms():
        logger.info(f"\n{runtime_room.format_log()}")


@serviceUtil.service_start_wrapper(s_status, on_error=_unsubscribe)
async def startup() -> None:
    """初始化调度器，订阅房间与任务调度事件。需在 team 恢复完成后调用 start_schedule() 开启调度。"""
    messageBus.subscribe(MessageBusTopic.ROOM_TURN_SCHEDULED, _on_room_turn_scheduled)
    messageBus.subscribe(MessageBusTopic.TASK_EVENT_APPENDED, _on_task_event_appended)


@serviceUtil.service_stop_wrapper(s_status)
def shutdown() -> None:
    """清空调度状态。"""
    _reset()


async def start_schedule() -> None:
    """检查前置条件并尝试开启调度：满足条件切 RUNNING 并激活全部 team，否则切 BLOCKED。"""
    if configUtil.get_app_config().setting.demo_mode.read_only:
        _set_schedule_state(ScheduleState.BLOCKED, "演示模式已冻结数据")
        logger.info("调度闸门已阻塞: state=%s, reason=%s", _schedule_state.value, _schedule_not_running_reason)
        return
    if not configUtil.is_initialized():
        _set_schedule_state(ScheduleState.BLOCKED, "未配置大模型服务，请到后台配置大模型服务")
        logger.info("调度闸门已阻塞: state=%s, reason=%s", _schedule_state.value, _schedule_not_running_reason)
        return

    _set_schedule_state(ScheduleState.RUNNING)
    logger.info("调度闸门已开启: state=%s", _schedule_state.value)
    await start_scheduling(team_name=None)


def stop_schedule(reason: str = "") -> None:
    """显式停止或阻塞调度（只拦新拉起，不打断正在排空的存量队列）。"""
    _set_schedule_state(ScheduleState.BLOCKED if reason else ScheduleState.STOPPED, reason)
    logger.info("调度闸门已停止/阻塞: state=%s, reason=%s", _schedule_state.value, _schedule_not_running_reason)


# ─── 2. Agent 调度协程池与 Job 执行生命周期 ─────────────────────────


def _is_worker_running(agent_id: int) -> bool:
    task = _agent_workers.get(agent_id)
    return task is not None and not task.done()


def start_agent_worker(agent_id: int, *, allow_failed: bool = False) -> None:
    """为指定 Agent 幂等拉起调度循环协程。

    - 内部 `get_agent(agent_id)` 保留 `KeyError` 穿透；
    - 已关闭（CLOSED）忽略；默认 `allow_failed=False` 守住运行期不自动拉起 FAILED 红线。
    """
    agent = agentService.get_agent(agent_id)
    if agent.status == AgentStatus.CLOSED:
        logger.info("Agent %s(agent_id=%s) 已经被关闭，忽略调度唤醒", agent.gt_agent.name, agent_id)
        return
    if not allow_failed and agent.status == AgentStatus.FAILED:
        return
    if _is_worker_running(agent_id):
        logger.debug("调度协程已在运行，跳过启动: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
        return
    logger.info("启动调度协程: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
    _agent_workers[agent_id] = asyncio.create_task(_run_agent_worker(agent_id))


def stop_agent_worker(agent_id: int) -> None:
    """非人工取消地停止指定 Agent 的调度循环（不清除 `_cancel_requested`，防与并发 Stop 竞态降级）。"""
    task = _agent_workers.pop(agent_id, None)
    if task is not None:
        logger.info("停止调度协程: agent_id=%s, task_done=%s", agent_id, task.done())
        asyncUtil.cancel_task_safely(task)


def stop_scheduler_team(team_id: int) -> None:
    """停止指定 Team 的所有运行中调度协程。"""
    team_agents = agentService.get_team_agents(team_id)
    for agent in team_agents:
        stop_agent_worker(agent.gt_agent.id)
    logger.info("Team ID=%s 的 %d 个 Agent 已停止", team_id, len(team_agents))


def cancel_agent_turn(agent_id: int) -> bool:
    """人工停止当前 Turn（Stop）。返回 True 表示已发出取消信号，False 表示当前不可取消。"""
    agent = agentService.get_agent_or_none(agent_id)
    if agent is None or agent.status != AgentStatus.ACTIVE:
        return False
    if not _is_worker_running(agent_id):
        return False
    _cancel_requested.add(agent_id)
    _agent_workers[agent_id].cancel()
    logger.info("已发出取消信号: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
    return True


async def _claim_next_valid_job_for_agent(agent_id: int) -> GtScheduleJob | None:
    """从队列挑选、校验并认领首条有效 Job（失效单直接取消跳过，不唤醒 Agent）。"""
    while True:
        target = await gtScheduleJobManager.get_next_claimable_job(agent_id)
        if target is None:
            return None

        if target.job_type == ScheduleJobType.TODO_TASK:
            task_id = job_agent_task_id(target)
            task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
            if task is None:
                await scheduleJobService.cancel_job(target, reason=f"task not found (task_id={task_id})")
                continue
            if not (
                taskService.needs_task_attention(task, agent_id)
                or taskService.needs_creator_terminal_notice(task, agent_id)
            ):
                await scheduleJobService.cancel_job(
                    target,
                    reason=f"task no longer needs attention (task_id={task.id}, status={task.status.value})",
                )
                continue
        else:
            room_id = job_room_id(target)
            room = chat_room.get_room(room_id) if room_id is not None else None
            if room is None:
                await scheduleJobService.cancel_job(target, reason=f"room not found (room_id={room_id})")
                continue
            if not await room.has_unread_messages_from_other(agent_id):
                await scheduleJobService.cancel_job(target, reason="no unread messages from other")
                if room.current_turn_agent_id == agent_id:
                    await room.handle_finish_request(agent_id)
                continue

        claimed = await scheduleJobService.claim_job(target)
        if claimed is not None:
            return claimed


async def _handle_user_cancel_in_scheduler(agent, current_job: GtScheduleJob | None) -> None:
    """人工停止收尾：先停执行器 → 先停所有未完成房间 job 对应房间 → 再按 job.id 精确迁 CANCELLED → 写活动。"""
    agent_id = agent.gt_agent.id
    logger.info("Agent 任务被人工停止: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
    await agent.abort_execution(is_user_cancel=True)

    for rid in await gtScheduleJobManager.list_unfinished_room_ids(agent_id):
        room = chat_room.get_room(rid)
        if room is not None:
            room.cancel_current_turn()
            await room.persist_state()

    if current_job is not None:
        await scheduleJobService.cancel_running_job(current_job.id, reason="cancelled by user")

    await agentActivityService.add_activity(
        gt_agent=agent.gt_agent,
        activity_type=AgentActivityType.AGENT_STATE,
        status=AgentActivityStatus.CANCELLED,
        detail="Turn 被操作者停止",
    )


async def _run_agent_worker(agent_id: int) -> None:
    """单个 Agent 的 Job 调度循环。"""
    current_task = asyncio.current_task()
    agent = agentService.get_agent(agent_id)
    queue_drained = False
    current_job: GtScheduleJob | None = None

    try:
        while True:
            current_job = None
            if agent.is_closed:
                break

            if not await gtScheduleJobManager.has_unfinished_job(agent_id):
                logger.info("无未完成任务，退出调度循环: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
                queue_drained = True
                break

            if agent.has_interrupted_turn():
                target = await gtScheduleJobManager.get_next_claimable_job(agent_id)
                job_to_run = await scheduleJobService.claim_job(target) if target is not None else None
            else:
                job_to_run = await _claim_next_valid_job_for_agent(agent_id)

            if job_to_run is None:
                queue_drained = True
                break

            if agent.is_closed:
                break

            current_job = job_to_run
            if not await agent.process_job(job_to_run):
                break

    except asyncio.CancelledError:
        if agent_id not in _cancel_requested:
            await agent.abort_execution(is_user_cancel=False)
            raise
        _cancel_requested.discard(agent_id)
        await _handle_user_cancel_in_scheduler(agent, current_job)
    except Exception as exc:
        logger.error("Agent 调度执行失败: %s(agent_id=%s), error=%s", agent.gt_agent.name, agent_id, exc)
        if current_job is not None:
            await scheduleJobService.fail_job(current_job.id, reason=str(exc))
    finally:
        if current_task is not None and _agent_workers.get(agent_id) is current_task:
            _agent_workers.pop(agent_id, None)

        # lock-free drain-then-recheck：防止退出窗口内新入队的 Job 无人消费
        if queue_drained and agent.status not in (AgentStatus.FAILED, AgentStatus.CLOSED):
            if await gtScheduleJobManager.has_unfinished_job(agent_id):
                logger.info("Agent 调度收尾时检测到未完成任务，自动续起调度: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
                start_agent_worker(agent_id)


# ─── 3. 入队、事件源订阅与启动对账 ────────────────────────────────


async def ensure_job(
    agent_id: int,
    job_type: ScheduleJobType,
    job_data: ScheduleJobData,
    *,
    task_event: GtAgentTaskEvent | None = None,
) -> GtScheduleJob | None:
    """调度入口：委托 `scheduleJobService` 入队去重，闸门开启且新建 PENDING 时拉起 Worker。"""
    if job_type == ScheduleJobType.ROOM_MESSAGE:
        assert job_data.room_id is not None
        job = await scheduleJobService.enqueue_room_job(agent_id, job_data.room_id)
    else:
        assert job_data.agent_task_id is not None
        job = await scheduleJobService.enqueue_task_job(agent_id, job_data.agent_task_id, event=task_event)

    if job is not None and job.status == ScheduleJobStatus.PENDING and _schedule_state == ScheduleState.RUNNING:
        start_agent_worker(agent_id, allow_failed=False)
    return job


async def _on_room_turn_scheduled(msg: EventBusMessage) -> None:
    """订阅 ROOM_TURN_SCHEDULED（由房间经 `publish_sync` 投递），同步入队并拉起 Worker。"""
    if configUtil.get_app_config().setting.demo_mode.read_only:
        return
    agent_id: int = msg.payload["agent_id"]
    room_id: int = msg.payload["room_id"]
    assert SpecialAgent.value_of(agent_id) is None, (
        f"must not schedule special agents: agent_id={agent_id}, room_id={room_id}"
    )
    agentService.get_agent(agent_id)
    await ensure_job(agent_id, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=room_id))


async def _apply_task_schedule(task: GtAgentTask, event: GtAgentTaskEvent | None = None) -> None:
    """执行 `taskService.resolve_schedule_decision` 裁定的协作任务调度意图。"""
    decision = await taskService.resolve_schedule_decision(task, event)
    if decision.cancel_unclaimed_task_id is not None:
        cancelled = await scheduleJobService.cancel_for_task(decision.cancel_unclaimed_task_id)
        if cancelled:
            logger.info("任务进入终态，取消未认领调度任务: task_id=%s, count=%s", task.id, cancelled)
    if decision.schedule_agent_id is not None:
        await ensure_job(
            decision.schedule_agent_id,
            ScheduleJobType.TODO_TASK,
            ScheduleJobData(agent_task_id=task.id),
            task_event=event,
        )


async def _on_task_event_appended(msg: EventBusMessage) -> None:
    """订阅 TASK_EVENT_APPENDED：将任务变化交由 `taskService` 判定后执行调度。"""
    if configUtil.get_app_config().setting.demo_mode.read_only:
        return
    task = msg.payload.get("task")
    if task is None:
        return
    await _apply_task_schedule(task, msg.payload.get("task_event"))


async def reconcile(team_name: str | None = None) -> None:
    """统一幂等对账：补齐 SCHEDULING 房间 job → 补齐活跃协作任务 job → 按闸门批量拉起。"""
    if configUtil.get_app_config().setting.demo_mode.read_only:
        return
    team_id: int | None = None
    if team_name is not None:
        team = await gtTeamManager.get_team(team_name)
        if team is None:
            return
        team_id = team.id

    # 1) 补齐 SCHEDULING 房间的 ROOM_MESSAGE job
    for room in chat_room.get_all_rooms():
        if team_name is not None and room.team_name != team_name:
            continue
        if room.state != RoomState.SCHEDULING:
            continue
        turn_agent_id = room.get_current_turn_agent_id()
        if SpecialAgent.value_of(turn_agent_id) is None:
            await ensure_job(turn_agent_id, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=room.room_id))

    # 2) 补齐活跃协作任务的 TODO_TASK job
    for task in await gtAgentTaskManager.list_active_tasks(team_id=team_id):
        await _apply_task_schedule(task)

    # 3) 闸门 RUNNING 时批量拉起有未完成任务的 Agent（含启动期 FAILED 自动续跑）
    if _schedule_state != ScheduleState.RUNNING:
        return
    agents = agentService.get_all_agents()
    if team_id is not None:
        agents = [a for a in agents if a.gt_agent.team_id == team_id]
    agent_ids = [a.gt_agent.id for a in agents if a.gt_agent.id is not None]
    if not agent_ids:
        return
    active_ids = await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs(agent_ids)
    for agent in agents:
        if agent.gt_agent.id in active_ids:
            start_agent_worker(agent.gt_agent.id, allow_failed=True)


async def start_scheduling(team_name: str | None = None) -> None:
    """统一开始调度入口：先恢复全部房间状态，再执行统一对账。"""
    if _schedule_state != ScheduleState.RUNNING:
        logger.info("调度闸门未开启，跳过房间激活: state=%s, team=%s", _schedule_state.value, team_name or "ALL")
        return
    await chat_room.activate_rooms(team_name)
    await reconcile(team_name)
    logger.info("开始调度完成: team=%s", team_name or "ALL")
