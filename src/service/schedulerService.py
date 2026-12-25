import asyncio
import logging

from service import messageBus
from service.messageBus import EventBusMessage
from service import (
    agentActivityService,
    agentService,
    scheduleJobService,
    roomService as chat_room,
    serviceUtil,
    taskService,
)
from dal.db import gtAgentManager, gtAgentTaskManager, gtScheduleJobManager, gtTeamManager
from dal.db.gtScheduleJobManager import job_agent_task_id, job_room_id
from constants import (
    AgentActivityStatus,
    AgentActivityType,
    AgentStatus,
    EmployStatus,
    MessageBusTopic,
    RoomState,
    ScheduleJobStatus,
    ScheduleJobType,
    ScheduleState,
    SpecialAgent,
    TaskEventAction,
    TaskStatus,
)
from model.coreModel.serviceStatus import ServiceStatusInfo
from model.dbModel.gtAgentTask import GtAgentTask
from model.dbModel.gtAgentTaskEvent import GtAgentTaskEvent
from model.dbModel.gtScheduleJob import GtScheduleJob, ScheduleJobData
from util import asyncUtil, configUtil

logger = logging.getLogger(__name__)

_schedule_state: ScheduleState = ScheduleState.STOPPED
_schedule_not_running_reason: str = ""  # 调度未运行原因，仅在非 RUNNING 状态时可能有值
_agent_workers: dict[int, asyncio.Task] = {}
_cancel_requested: set[int] = set()

s_status = ServiceStatusInfo(name="schedulerService")


def get_schedule_state() -> ScheduleState:
    return _schedule_state


def get_schedule_not_running_reason() -> str:
    """获取调度未运行原因，仅在非 RUNNING 状态时可能有值。"""
    return _schedule_not_running_reason


def _publish_state_change() -> None:
    """发布调度状态变更事件。"""
    messageBus.publish(
        MessageBusTopic.SCHEDULE_STATE_CHANGED,
        schedule_state=_schedule_state.name,
        not_running_reason=_schedule_not_running_reason,
    )


def _reset() -> None:
    """纯资源清理：``shutdown()`` 的清理体；幂等。

    退订事件、停止所有 Agent 调度协程并复位调度状态。
    """
    global _schedule_state, _schedule_not_running_reason
    _unsubscribe()
    for agent_id in list(_agent_workers):
        stop_agent_worker(agent_id)
    _agent_workers.clear()
    _cancel_requested.clear()
    _schedule_state = ScheduleState.STOPPED
    _schedule_not_running_reason = ""
    logger.info("Scheduler 已停止运行")
    for runtime_room in chat_room.get_all_rooms():
        logger.info(f"\n{runtime_room.format_log()}")


def _unsubscribe() -> None:
    """收窄的启动回滚：``startup()`` 只申请「订阅 / 钩子注册」资源，失败时只清理它们。

    回滚动作刻意不越出 ``startup`` 的申请范围（不退订之外的停 consumer/遍历房间属 ``shutdown`` 职责），
    保持 on_error 与「启动失败必回滚自身已申请资源」一一对应；幂等。
    """
    chat_room.set_room_schedule_hook(None)
    messageBus.unsubscribe(MessageBusTopic.TASK_EVENT_APPENDED, _on_task_event_appended)


@serviceUtil.service_start_wrapper(s_status, on_error=_unsubscribe)
async def startup() -> None:
    """初始化调度器，注册房间同步调度钩子并订阅任务事件。需在 team 恢复完成后手动调用 start_schedule() 开启调度。"""
    chat_room.set_room_schedule_hook(_on_room_schedule)
    messageBus.subscribe(MessageBusTopic.TASK_EVENT_APPENDED, _on_task_event_appended)


async def start_schedule() -> None:
    """检查前置条件并尝试开启调度。成功切到 RUNNING 并激活所有 team，否则切到 BLOCKED。"""
    global _schedule_state, _schedule_not_running_reason
    if configUtil.get_app_config().setting.demo_mode.read_only:
        _schedule_state = ScheduleState.BLOCKED
        _schedule_not_running_reason = "演示模式已冻结数据"
        logger.info("调度闸门已阻塞: state=%s, reason=%s", _schedule_state.value, _schedule_not_running_reason)
        _publish_state_change()
        return
    if configUtil.is_initialized():
        _schedule_state = ScheduleState.RUNNING
        _schedule_not_running_reason = ""
        logger.info("调度闸门已开启: state=%s", _schedule_state.value)
        _publish_state_change()
        await start_scheduling(team_name=None)
    else:
        _schedule_state = ScheduleState.BLOCKED
        _schedule_not_running_reason = "未配置大模型服务，请到后台配置大模型服务"
        logger.info("调度闸门已阻塞: state=%s, reason=%s", _schedule_state.value, _schedule_not_running_reason)
        _publish_state_change()


def stop_schedule(reason: str = "") -> None:
    """显式停止调度。

    Args:
        reason: 停止/阻塞原因，可选。
    """
    global _schedule_state, _schedule_not_running_reason
    _schedule_state = ScheduleState.BLOCKED if reason else ScheduleState.STOPPED
    _schedule_not_running_reason = reason
    logger.info("调度闸门已停止/阻塞: state=%s, reason=%s", _schedule_state.value, _schedule_not_running_reason)
    _publish_state_change()


def stop_agent_task(agent_id: int) -> None:
    """停止 Agent 对应的调度协程（薄转发至 `stop_agent_worker`）。"""
    stop_agent_worker(agent_id)


# ─── Agent 调度协程池与 Job 生命周期控制 ──────────────────────────


def _is_worker_running(agent_id: int) -> bool:
    """指定 Agent 的调度协程是否仍在运行。"""
    task = _agent_workers.get(agent_id)
    return task is not None and not task.done()


def start_agent_worker(agent_id: int, *, allow_failed: bool = False) -> None:
    """为指定 Agent 幂等拉起调度循环协程。

    - 内部 `get_agent(agent_id)` 保留 `KeyError` 穿透；
    - 已关闭（CLOSED）的 Agent 忽略；
    - 默认 `allow_failed=False` 守住「运行期事件不自动拉起 FAILED Agent」红线；
      启动/重载补拉、人工 Resume、wake_up_agent 显式传 `allow_failed=True`。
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
    """非人工取消地停止指定 Agent 的调度循环（不清除 `_cancel_requested`，避免与并发 Stop 竞态降级）。"""
    task = _agent_workers.pop(agent_id, None)
    if task is not None:
        logger.info("停止调度协程: agent_id=%s, task_done=%s", agent_id, task.done())
        asyncUtil.cancel_task_safely(task)


def cancel_agent_turn(agent_id: int) -> bool:
    """人工停止当前 Turn（Stop）。返回 True 表示已发出取消信号，False 表示当前不可取消。"""
    agent = agentService.get_agent_or_none(agent_id)
    if agent is None or agent.status != AgentStatus.ACTIVE:
        return False
    task = _agent_workers.get(agent_id)
    if task is None or task.done():
        return False
    _cancel_requested.add(agent_id)
    task.cancel()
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
            claimed = await scheduleJobService.claim_job(target)
            if claimed is None:
                continue
            return claimed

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
        if claimed is None:
            continue
        return claimed


async def _resume_interrupted_job_for_agent(agent_id: int) -> GtScheduleJob | None:
    """续跑分支：取出被中断的失败/运行中 Job 并恢复为 RUNNING（跳过无未读新单校验）。"""
    target = await gtScheduleJobManager.get_next_claimable_job(agent_id)
    if target is None:
        return None
    return await scheduleJobService.claim_job(target)


async def _handle_user_cancel_in_scheduler(agent, current_job: GtScheduleJob | None) -> None:
    """人工停止收尾：先停执行器 → 先停所有未完成房间 job 对应房间 → 再按 job.id 精确迁 CANCELLED → 写活动。"""
    agent_id = agent.gt_agent.id
    logger.info("Agent 任务被人工停止: %s(agent_id=%s)", agent.gt_agent.name, agent_id)
    await agent.abort_execution(is_user_cancel=True)

    room_ids = await gtScheduleJobManager.list_unfinished_room_ids(agent_id)
    for rid in room_ids:
        room = chat_room.get_room(rid)
        if room is None:
            continue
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


async def _handle_job_failure_in_scheduler(agent, current_job: GtScheduleJob | None, exc: Exception) -> None:
    """执行异常收尾：按 job.id 精确将 RUNNING job 迁为 FAILED（Agent 自身已在 process_job 内切为 FAILED）。"""
    logger.error("Agent 调度执行失败: %s(agent_id=%s), error=%s", agent.gt_agent.name, agent.gt_agent.id, exc)
    if current_job is not None:
        await scheduleJobService.fail_job(current_job.id, reason=str(exc))


async def _run_agent_worker(agent_id: int) -> None:
    """单个 Agent 的 Job 调度循环（由 schedulerService 全权管理）。"""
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
                job_to_run = await _resume_interrupted_job_for_agent(agent_id)
            else:
                job_to_run = await _claim_next_valid_job_for_agent(agent_id)

            if job_to_run is None:
                queue_drained = True
                break

            # 认领期间可能被并发 close()，必须复检
            if agent.is_closed:
                break

            current_job = job_to_run
            executed = await agent.process_job(job_to_run)
            if not executed:
                break

    except asyncio.CancelledError:
        if agent_id not in _cancel_requested:
            await agent.abort_execution(is_user_cancel=False)
            raise
        _cancel_requested.discard(agent_id)
        await _handle_user_cancel_in_scheduler(agent, current_job)
    except Exception as exc:
        await _handle_job_failure_in_scheduler(agent, current_job, exc)
    finally:
        if current_task is not None and _agent_workers.get(agent_id) is current_task:
            _agent_workers.pop(agent_id, None)

        # lock-free drain-then-recheck：防止退出窗口内新入队的 Job 无人消费
        if queue_drained and agent.status not in (AgentStatus.FAILED, AgentStatus.CLOSED):
            if await gtScheduleJobManager.has_unfinished_job(agent_id):
                logger.info(
                    "Agent 调度收尾时检测到未完成任务，自动续起调度: %s(agent_id=%s)",
                    agent.gt_agent.name, agent_id,
                )
                start_agent_worker(agent_id)


# ─── Job 创建 / 去重 / 拉起的唯一入口 ─────────────────────────────


def _start_consumer_if_needed(agent_id: int) -> None:
    """`ensure_job` 的拉起步骤：闸门为 RUNNING、Agent 非 FAILED 且调度协程未运行时拉起。"""
    if _schedule_state != ScheduleState.RUNNING:
        return
    start_agent_worker(agent_id, allow_failed=False)


async def ensure_job(
    agent_id: int,
    job_type: ScheduleJobType,
    job_data: ScheduleJobData,
    *,
    task_event: GtAgentTaskEvent | None = None,
) -> GtScheduleJob | None:
    """调度入口：委托 `scheduleJobService` 入队去重，必要时拉起 Agent 消费协程。"""
    if job_type == ScheduleJobType.ROOM_MESSAGE:
        assert job_data.room_id is not None
        job = await scheduleJobService.enqueue_room_job(agent_id, job_data.room_id)
    else:
        assert job_data.agent_task_id is not None
        job = await scheduleJobService.enqueue_task_job(
            agent_id,
            job_data.agent_task_id,
            event=task_event,
        )
    if job is not None and job.status == ScheduleJobStatus.PENDING:
        _start_consumer_if_needed(agent_id)
    return job


# ─── 房间同步调度钩子（set_room_schedule_hook）───────────────────


async def _on_room_schedule(agent_id: int, room_id: int) -> None:
    """房间同步调度钩子：经 `ensure_job` 落库并在需要时拉起 Agent 消费协程。

    去重口径 = 「未完成 job」统一口径（PENDING / NOTIFIED / RUNNING / FAILED），**含 `RUNNING`**。
    房间 job 的结束点只有 Agent 的 `finish_job`（先 CAS 迁 `COMPLETED`，再 `handle_finish_request`
    顺时针推进房间轮次），因此新触发的调度钩子一定落在旧 job `COMPLETED` 之后，不会吞掉私聊连续多轮；
    同一轮次内重复触发则被 `ensure_job` 幂等吸收，不堆出第二条 job。
    """
    if configUtil.get_app_config().setting.demo_mode.read_only:
        return

    assert SpecialAgent.value_of(agent_id) is None, (
        f"must not schedule special agents: agent_id={agent_id}, room_id={room_id}"
    )

    # KeyError 语义保留：Agent 未注册时在落库前直接抛出。
    agentService.get_agent(agent_id)

    await ensure_job(
        agent_id,
        ScheduleJobType.ROOM_MESSAGE,
        ScheduleJobData(room_id=room_id),
    )


async def _ensure_scheduling_room_jobs(team_name: str | None = None) -> None:
    """阶段 1b：为处于 SCHEDULING 状态的房间幂等补齐缺失的 ROOM_MESSAGE 任务。

    兜住两类窄窗口（B318）：
    1) 停机前 `rooms.turn_pos` 已落库，但异步 `messageBus` 尚未 `create_job` 即崩溃
       ⇒ 房间重启后是 SCHEDULING，却没有对应调度任务，消费协程起来也无事可做；
    2) 调度闸门 BLOCKED 期间已激活的房间，闸门切回 RUNNING 时补建任务。
    去重与创建都走 `ensure_job`（未完成口径 = PENDING / NOTIFIED / RUNNING / FAILED：
    已认领或已通知的房间 job 在热重载时也不得被重复补建）。
    """
    for room in chat_room.get_all_rooms():
        if team_name is not None and room.team_name != team_name:
            continue
        if room.state != RoomState.SCHEDULING:
            continue
        turn_agent_id = room.get_current_turn_agent_id()
        if SpecialAgent.value_of(turn_agent_id) is not None:
            continue
        await ensure_job(turn_agent_id, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=room.room_id))


async def _start_agents_with_unfinished_jobs(team_name: str | None = None) -> None:
    """阶段 2：批量查出存在未完成任务（PENDING / RUNNING / FAILED）的 Agent 并逐个拉起。

    无未完成任务的空闲 Agent **不启动**：`JobConsumer.consume()` 进循环会先写一次
    `ACTIVE` 活动记录再退回 `IDLE`，盲目全量拉起会凭空产生 2n 条活动记录与前端闪烁。
    本阶段只在启动/重载期调用，故 FAILED 也拉起重跑；运行期事件仍不自动拉起 FAILED
    （见 `ensure_job` 的拉起判定，B318 §2.3）。
    """
    agents = agentService.get_all_agents()
    if not agents:
        return
    if team_name is not None:
        team = await gtTeamManager.get_team(team_name)
        if team is None:
            return
        agents = [a for a in agents if a.gt_agent.team_id == team.id]
    if not agents:
        return

    agent_ids = [a.gt_agent.id for a in agents if a.gt_agent.id is not None]
    active_ids = await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs(agent_ids)
    for agent in agents:
        if agent.gt_agent.id in active_ids:
            start_agent_worker(agent.gt_agent.id, allow_failed=True)


async def _ensure_active_task_jobs(team_id: int | None = None) -> None:
    """对账活跃协作任务：为持棒人补齐缺失的 `TODO_TASK` 调度任务。"""
    for task in await gtAgentTaskManager.list_active_tasks(team_id=team_id):
        await _schedule_for_task_change(task)


async def reconcile(team_name: str | None = None) -> None:
    """统一幂等对账：对齐 SCHEDULING 房间 → 对齐活跃协作任务 → 按闸门批量拉起。"""
    if configUtil.get_app_config().setting.demo_mode.read_only:
        return
    team_id: int | None = None
    if team_name is not None:
        team = await gtTeamManager.get_team(team_name)
        if team is None:
            return
        team_id = team.id
    await _ensure_scheduling_room_jobs(team_name)
    await _ensure_active_task_jobs(team_id)
    if _schedule_state == ScheduleState.RUNNING:
        await _start_agents_with_unfinished_jobs(team_name)


async def start_scheduling(team_name: str | None = None) -> None:
    """统一开始调度入口：先恢复全部房间状态（m），再执行统一对账（补建任务 + 拉起）。"""
    if _schedule_state != ScheduleState.RUNNING:
        logger.info("调度闸门未开启，跳过房间激活: state=%s, team=%s", _schedule_state.value, team_name or "ALL")
        return
    await chat_room.activate_rooms(team_name)
    await reconcile(team_name)
    logger.info("开始调度完成: team=%s", team_name or "ALL")


@serviceUtil.service_stop_wrapper(s_status)
def shutdown() -> None:
    """清空调度状态。"""
    _reset()


def stop_scheduler_team(team_id: int) -> None:
    """停止指定 Team 的所有运行中调度协程。"""
    team_agents = agentService.get_team_agents(team_id)
    for agent in team_agents:
        stop_agent_worker(agent.gt_agent.id)
    logger.info(f"Team ID={team_id} 的 {len(team_agents)} 个 Agent 已停止")


# ─── 协作任务事件源（TASK_CHANGED / TASK_EVENT_APPENDED）───────────


def _enters_terminal_status(event: GtAgentTaskEvent) -> bool:
    """该事件是否**确实把任务推进到终态**（DONE / CANCELLED）。

    终态任务上仍允许追加 `comment`（`to_status=None`，任务状态不变）。这种事件不属于
    §3「任务状态进入终态」的触发边界（#709 返工 BUG-709-1）：
    - 不得再给创建人入队一条终态通知 job（会被误唤醒，提示词还被渲染成「任务已完成」）；
    - 也不得 `cancel_for_task` —— 否则创建人那条还没被消费的通知 job 会被误取消，通知丢失。
    """
    return event.to_status in (TaskStatus.DONE, TaskStatus.CANCELLED)


async def _notify_creator_on_terminal(
    task: GtAgentTask,
    event: GtAgentTaskEvent | None,
) -> bool:
    """终态（DONE / CANCELLED）时给创建人入队一条 `TODO_TASK` 通知 job（#709 方案 A）。

    调用前提：`event` 已由 `_enters_terminal_status` 判定为「确实把任务推进到终态」的流转事件
    （终态任务上的 `comment` 事件在 `_schedule_for_task_change` 入口就整支放行，不会走到这里）。

    仅在实时事件触发（`event is not None`）时派发：`reconcile()` 的对账入口传的是
    `event=None`，不得给历史终态任务补建通知 job。

    过滤（任一命中即不派发）：
    - 创建人缺失或属特殊身份（`SpecialAgent`：Operator(-1) / SYSTEM(-2)）——Operator 由
      前端 WebSocket 的 `TASK_CHANGED` / `TASK_EVENT_APPENDED` 实时刷新，不需要 Agent job；
    - 操作者就是创建人本人（`event.actor_id == creator_id`）——防自发自收（创建人自己
      结单 / 取消时无需再通知自己）；
    - 创建人不存在或已离职（`EmployStatus.OFF_BOARD`）。

    返回是否确实入队了通知 job。
    """
    if event is None:
        return False
    creator_id = task.creator_id
    if creator_id is None or SpecialAgent.value_of(creator_id) is not None:
        return False
    if event.actor_id == creator_id:
        logger.debug(
            "跳过终态通知（创建人本人操作）: task_id=%s, creator_id=%s, action_type=%s",
            task.id, creator_id, event.action_type,
        )
        return False
    gt_creator = await gtAgentManager.get_agent_by_id(creator_id)
    if gt_creator is None or gt_creator.employ_status == EmployStatus.OFF_BOARD:
        logger.info(
            "跳过终态通知（创建人不存在或已离职）: task_id=%s, creator_id=%s, found=%s",
            task.id, creator_id, gt_creator is not None,
        )
        return False
    await ensure_job(
        creator_id,
        ScheduleJobType.TODO_TASK,
        ScheduleJobData(agent_task_id=task.id),
        task_event=event,
    )
    logger.info(
        "任务进入终态，已通知创建人: task_id=%s, status=%s, creator_id=%s, actor_id=%s",
        task.id, task.status.value, creator_id, event.actor_id,
    )
    return True


async def _schedule_for_task_change(
    task: GtAgentTask,
    event: GtAgentTaskEvent | None = None,
) -> None:
    """任务变化 → job 的**唯一判定点**（纯调度判定，不拼任何 prompt 文案）。"""
    # 1) 终态（DONE / CANCELLED）：取消该任务名下未认领（PENDING / NOTIFIED）的 job；
    #    已认领（RUNNING）的保持不动，让 Agent 自己 finish_job 收尾。
    if task.status in (TaskStatus.DONE, TaskStatus.CANCELLED):
        # 终态任务上的「评论」事件（to_status=None）没改变任务状态：既不取消已入队的终态
        # 通知 job，也不再派新通知，直接放行（#709 返工 BUG-709-1）。
        if event is not None and not _enters_terminal_status(event):
            logger.debug(
                "跳过终态任务上的非流转事件: task_id=%s, to_status=%s, action_type=%s",
                task.id, event.to_status, event.action_type,
            )
            return
        cancelled = await scheduleJobService.cancel_for_task(task.id)
        if cancelled:
            logger.info(
                "任务进入终态，取消未认领调度任务: task_id=%s, status=%s, count=%s",
                task.id, task.status.value, cancelled,
            )
        # #709：终态还要告诉创建人一声（末棒不是创建人时，创建人原本收不到任何系统通知）
        await _notify_creator_on_terminal(task, event)
        return

    # 2) 过滤：前置依赖未满足的 PENDING 任务不派发
    if task.status == TaskStatus.PENDING:
        return

    # 3) 过滤：系统认领事件（`claim_task` 写入的 CLAIM）
    if event is not None and event.action_type == TaskEventAction.CLAIM:
        return

    # 4) 过滤：持棒人缺失 / 特殊 Agent；以及 actor == 当前持棒人的自操作事件
    #    只跳过自评论 / 自搁置以及非持棒态（needs_task_attention=False）；
    #    自创建（CREATED）、自恢复（RESUME）、自转回（REJECT/ADVANCE 给自己）等仍入队 TODO_TASK，
    #    若同轮内已交棒/再搁置，消费端 `_claim_first_valid_job` 会按 `needs_task_attention` 自动取消过滤。
    owner_id = task.current_owner_id
    if owner_id is None or SpecialAgent.value_of(owner_id) is not None:
        return
    if event is not None and event.actor_id == owner_id:
        is_self_comment_or_hold = event.action_type in (
            None,
            TaskEventAction.COMMENT,
            TaskEventAction.HOLD,
        )
        if is_self_comment_or_hold or not taskService.needs_task_attention(task, owner_id):
            logger.debug(
                "跳过自操作任务事件: task_id=%s, actor_id=%s, action_type=%s",
                task.id, event.actor_id, event.action_type,
            )
            return

    # 4b) 过滤：已离职（OFF_BOARD）的持棒人不派发任务。
    gt_owner = await gtAgentManager.get_agent_by_id(owner_id)
    if gt_owner is not None and gt_owner.employ_status == EmployStatus.OFF_BOARD:
        logger.info(
            "跳过已离职持棒人的任务调度: task_id=%s, owner_id=%s, action_type=%s",
            task.id, owner_id, event.action_type if event is not None else None,
        )
        return

    # 5) 入队调度 job（仅传 task_id 与触发事件对象，不拼 prompt）
    await ensure_job(
        owner_id,
        ScheduleJobType.TODO_TASK,
        ScheduleJobData(agent_task_id=task.id),
        task_event=event,
    )


async def _on_task_event_appended(msg: EventBusMessage) -> None:
    """订阅 TASK_EVENT_APPENDED：任务事件落库后为当前持棒人调度 job（评论只发这一条）。"""
    if configUtil.get_app_config().setting.demo_mode.read_only:
        return
    task = msg.payload.get("task")
    if task is None:
        return
    event: GtAgentTaskEvent | None = msg.payload.get("task_event")
    await _schedule_for_task_change(task, event)
