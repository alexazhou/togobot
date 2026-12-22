import asyncio
import logging
import weakref
from datetime import datetime

from service import messageBus
from service.messageBus import EventBusMessage
from service import agentService, roomService as chat_room, serviceUtil
from dal.db import gtAgentManager, gtAgentTaskEventManager, gtScheduleJobManager, gtTeamManager
from dal.db.gtScheduleJobManager import UNFINISHED_JOB_STATUSES, job_agent_task_id, job_room_id
from constants import (
    EVENT_CONTENT_MAX_CHARS,
    EVENT_TRUNCATED_SUFFIX,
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
from model.dbModel.gtScheduleJob import GtScheduleJob
from util import configUtil

logger = logging.getLogger(__name__)

_schedule_state: ScheduleState = ScheduleState.STOPPED
_schedule_not_running_reason: str = ""  # 调度未运行原因，仅在非 RUNNING 状态时可能有值

s_status = ServiceStatusInfo(name="schedulerService")

#: `ensure_job` 的串行化锁（每个事件循环一把，WeakKeyDictionary 随循环回收）。
#: 同一次任务动作会同时投递 `TASK_EVENT_APPENDED` 与 `TASK_CHANGED` 两条消息，
#: 两个订阅回调是各自独立的 asyncio task：不加锁时它们会在「查未完成 job」与
#: `create_job` 之间互相穿插，同一来源被插入两条 job（去重形同虚设）。
_ensure_job_locks: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = (
    weakref.WeakKeyDictionary()
)


def _ensure_job_lock() -> asyncio.Lock:
    """取当前事件循环对应的 `ensure_job` 串行锁（按循环隔离，避免跨循环复用）。"""
    loop = asyncio.get_running_loop()
    lock = _ensure_job_locks.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _ensure_job_locks[loop] = lock
    return lock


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

    退订事件、停止所有 Agent 消费协程并复位调度状态。
    """
    global _schedule_state, _schedule_not_running_reason
    _unsubscribe()
    for agent in agentService.get_all_agents():
        agent.stop_consumer_task()
    _schedule_state = ScheduleState.STOPPED
    _schedule_not_running_reason = ""
    logger.info("Scheduler 已停止运行")
    for runtime_room in chat_room.get_all_rooms():
        logger.info(f"\n{runtime_room.format_log()}")


def _unsubscribe() -> None:
    """收窄的启动回滚：``startup()`` 只申请「订阅」这一项资源，失败时只退订。

    回滚动作刻意不越出 ``startup`` 的申请范围（不退订之外的停 consumer/遍历房间属 ``shutdown`` 职责），
    保持 on_error 与「启动失败必回滚自身已申请资源」一一对应；幂等。
    """
    messageBus.unsubscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _on_room_status_changed)
    messageBus.unsubscribe(MessageBusTopic.TASK_CHANGED, _on_task_changed)
    messageBus.unsubscribe(MessageBusTopic.TASK_EVENT_APPENDED, _on_task_event_appended)


@serviceUtil.service_start_wrapper(s_status, on_error=_unsubscribe)
async def startup() -> None:
    """初始化调度器，订阅事件。需在 team 恢复完成后手动调用 start_schedule() 开启调度。"""
    # 幂等订阅：先退订再订阅，确保每个主题的回调只注册一次（热重载/测试复用同一进程）。
    # 三个主题都要订：
    #   - ROOM_STATUS_CHANGED：房间轮次需要 Agent 发言（沿用既有路径）；
    #   - TASK_CHANGED：任务主表/节点链变化（含无事件伴随的兜底信号）；
    #   - TASK_EVENT_APPENDED：任务事件追加——**评论（action="comment"）只发这一条，
    #     不发 TASK_CHANGED**（taskService.py），漏订它「收到评论」类变化就整体收不到。
    messageBus.unsubscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _on_room_status_changed)
    messageBus.subscribe(MessageBusTopic.ROOM_STATUS_CHANGED, _on_room_status_changed)
    messageBus.unsubscribe(MessageBusTopic.TASK_CHANGED, _on_task_changed)
    messageBus.subscribe(MessageBusTopic.TASK_CHANGED, _on_task_changed)
    messageBus.unsubscribe(MessageBusTopic.TASK_EVENT_APPENDED, _on_task_event_appended)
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
    """停止 Agent 对应的消费 task。"""
    try:
        agent = agentService.get_agent(agent_id)
    except KeyError:
        return
    agent.stop_consumer_task()


# ─── Job 创建 / 去重 / 拉起的唯一入口 ─────────────────────────────


def _as_int(value) -> int | None:
    """把 JSON 里可能出现的字符串/数字统一成 int；非数字返回 None（脏数据不参与去重判定）。"""
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _now_text() -> str:
    """`task_data["updated_at"]` 的取值：本地墙上时间（JSON 友好，字符串）。"""
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _is_consumer_running(agent) -> bool:
    """Agent 的消费协程是否仍在运行（读 `JobConsumer._aio_consumer_task`）。

    `start_consumer_task()` 自身幂等；这里判断只是为了满足 `ensure_job` 的拉起契约
    「仅当消费协程未运行才拉起」，避免对运行中的 Agent 重复调用。
    取不到 `job_consumer`（测试替身）一律按「未运行」处理。
    """
    consumer = getattr(agent, "job_consumer", None)
    if consumer is None:
        return False
    task = getattr(consumer, "_aio_consumer_task", None)
    return task is not None and not task.done()


def _start_consumer_if_needed(agent_id: int) -> None:
    """`ensure_job` 的拉起步骤：Agent 非 FAILED 且消费协程未运行时启动消费协程。

    `job.status == PENDING` 本身即证明该 Agent 有未完成 job，故不再多查一次库。
    Agent 未注册（KeyError）保持既有语义直接抛出——事件处理在独立 task 里，失败可观测。
    """
    agent = agentService.get_agent(agent_id)
    if agent.status == AgentStatus.FAILED:
        return
    if _is_consumer_running(agent):
        return
    agent.start_consumer_task()


async def _find_unfinished_job(
    agent_id: int,
    job_type: ScheduleJobType,
    task_data: dict,
) -> GtScheduleJob | None:
    """按来源键（`room_id` / `agent_task_id`）查该 Agent 名下已存在的未完成 job（命中即去重）。

    「未完成」= `UNFINISHED_JOB_STATUSES`（PENDING / NOTIFIED / RUNNING / FAILED）：
    已通知待认领、已认领处理中、被打断待重跑的 job 都算「已有」，否则同一来源会在
    收件箱里堆出多条。这是 step2_technical.md §3.1 的**唯一**口径：房间事件、任务事件、
    启动补建与兜底扫描都走这一个集合，不再有更窄的第二套。
    """
    room_id = _as_int((task_data or {}).get("room_id"))
    agent_task_id = _as_int((task_data or {}).get("agent_task_id"))
    if room_id is None and agent_task_id is None:
        return None
    candidates = await gtScheduleJobManager.get_jobs_by_status(
        agent_id, UNFINISHED_JOB_STATUSES, job_type=job_type,
    )
    for job in candidates or []:
        if room_id is not None and job_room_id(job) == room_id:
            return job
        if agent_task_id is not None and job_agent_task_id(job) == agent_task_id:
            return job
    return None


async def ensure_job(
    agent_id: int,
    job_type: ScheduleJobType,
    task_data: dict,
) -> GtScheduleJob | None:
    """创建 / 去重刷新 / 拉起 Agent 消费协程的**唯一入口**（step2_technical.md §3.1）。

    1. **去重**：按 `(agent_id, room_id)` 或 `(agent_id, agent_task_id)` 查未完成 job
       （PENDING / NOTIFIED / RUNNING / FAILED，房间含 FAILED）。命中则只把
       `task_data["updated_at"]` / `task_data["latest_event"]` 合并刷新进去——
       不新建、不重复通知（同一任务连续变化不堆叠）；未命中才 `create_job`（初始 PENDING）。
    2. **拉起**：仅当 `job.status == PENDING`、Agent 非 `FAILED`、消费协程未运行时
       调 `agent.start_consumer_task()`（`PENDING` 即代表该 Agent 有未完成 job）。

    串行化：同一次任务动作会同时投递 `TASK_EVENT_APPENDED` 与 `TASK_CHANGED`，
    两路都调本函数，故整段用每循环一把锁串行——否则两路会各自查到「没有未完成 job」
    再各自插入一条，去重被并发绕开。
    """
    async with _ensure_job_lock():
        job = await _find_unfinished_job(agent_id, job_type, task_data)
        if job is not None:
            patch = {
                key: task_data[key]
                for key in ("updated_at", "latest_event", "event_action", "event_content")
                if (task_data or {}).get(key)
            }
            if patch:
                refreshed = await gtScheduleJobManager.refresh_task_data(job.id, patch)
                job = refreshed or job
        else:
            job = await gtScheduleJobManager.create_job(agent_id, job_type, task_data)
            logger.info(
                "新建调度任务: job_id=%s, agent_id=%s, job_type=%s, task_data=%s",
                getattr(job, "id", None), agent_id, job_type.value, task_data,
            )
        if job is not None and job.status == ScheduleJobStatus.PENDING:
            _start_consumer_if_needed(agent_id)
    return job


# ─── 房间事件源（ROOM_STATUS_CHANGED）─────────────────────────────


async def _on_room_status_changed(msg: EventBusMessage) -> None:
    """订阅 ROOM_STATUS_CHANGED：need_scheduling=True 时经 `ensure_job` 落库并在需要时拉起。

    去重口径 = step2_technical.md §3.1 的「未完成 job」统一口径（PENDING / NOTIFIED /
    RUNNING / FAILED），**含 `RUNNING`**，不再收窄成未认领三态。含 `RUNNING` 不会吞掉
    新房间轮次：房间 job 的结束点只有 Agent 的 `confirm_job`（先 CAS 迁 `COMPLETED`，
    再 `handle_finish_request` 推进房间轮次 / 私聊未读尾唤醒），轮次推进发出的下一条
    `need_scheduling=True` 事件一定落在 `COMPLETED` 之后 ⇒ 不命中未完成口径 ⇒ 自然落新
    job；同一轮次内重复到达的事件则只刷新 `task_data`（房间来源没有 updated_at /
    latest_event ⇒ 不写库），不堆出第二条 job。
    回归证据：`tests/api/test_room_controller/test.py::TestRoomControllerPrivate::
    test_post_message_to_private_room`（私聊发消息 → Agent 回复，会走真实轮次推进）通过；
    pin 用例见 `tests/integration/test_scheduler_service/test.py::
    test_running_room_job_absorbs_new_room_event`。
    """
    if not msg.payload["need_scheduling"]:
        return

    if _schedule_state != ScheduleState.RUNNING:
        return

    agent_id: int = msg.payload["current_turn_agent_id"]
    room_id: int = msg.payload["gt_room"].id

    assert SpecialAgent.value_of(agent_id) is None, \
        f"need_scheduling=True must not be set for special agents: agent_id={agent_id}, room_id={room_id}"

    # KeyError 语义保留（有用例断言）：Agent 未注册时在落库前直接抛出。
    agentService.get_agent(agent_id)

    await ensure_job(
        agent_id,
        ScheduleJobType.ROOM_MESSAGE,
        {"room_id": room_id},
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
        await ensure_job(turn_agent_id, ScheduleJobType.ROOM_MESSAGE, {"room_id": room.room_id})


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
            agent.start_consumer_task()


async def start_scheduling(team_name: str | None = None) -> None:
    """统一开始调度入口：先恢复全部房间状态（m），再拉起有未完成任务的 Agent（n）。

    两阶段职责正交（B318）：阶段 1 `activate_rooms` 只还原房间状态、阶段 1b 幂等补齐
    缺失的房间任务，阶段 2 按 Agent 维度批量拉起。仅在 RUNNING 状态下执行。
    """
    if _schedule_state != ScheduleState.RUNNING:
        logger.info("调度闸门未开启，跳过房间激活: state=%s, team=%s", _schedule_state.value, team_name or "ALL")
        return
    await chat_room.activate_rooms(team_name)
    await _ensure_scheduling_room_jobs(team_name)
    await _start_agents_with_unfinished_jobs(team_name)
    logger.info("开始调度完成: team=%s", team_name or "ALL")


@serviceUtil.service_stop_wrapper(s_status)
def shutdown() -> None:
    """清空调度状态。"""
    _reset()


def stop_scheduler_team(team_id: int) -> None:
    """停止指定 Team 的所有运行中消费 task。"""
    team_agents = agentService.get_team_agents(team_id)
    for agent in team_agents:
        agent.stop_consumer_task()
    logger.info(f"Team ID={team_id} 的 {len(team_agents)} 个 Agent 已停止")


# ─── 协作任务事件源（TASK_CHANGED / TASK_EVENT_APPENDED）───────────


def _enum_text(value) -> str | None:
    """枚举 → 字符串（事件 dict 里已是字符串，模型里是枚举，统一成字符串口径）。"""
    if value is None:
        return None
    return value.value if hasattr(value, "value") else str(value)


def _build_latest_event_text(
    *,
    action_type: str | None,
    from_status: str | None,
    to_status: str | None,
    content: str,
) -> str:
    """把一条任务事件压成单行摘要，写进 `job.task_data["latest_event"]`（「任务有更新」标记）。"""
    transition_parts: list[str] = []
    if action_type:
        transition_parts.append(str(action_type))
    if from_status or to_status:
        transition_parts.append(f"{from_status or '-'}→{to_status or '-'}")
    transition = " ".join(transition_parts)
    text = " ".join((content or "").split())  # 折叠换行 / 连续空白 → 单行
    if len(text) > EVENT_CONTENT_MAX_CHARS:
        text = text[:EVENT_CONTENT_MAX_CHARS] + EVENT_TRUNCATED_SUFFIX
    if transition and text:
        return f"{transition}: {text}"
    return transition or text or "任务有更新"


async def _get_latest_task_event(task_id: int):
    """取该任务最新一条事件（含认领事件）；无事件返回 None。

    `TASK_CHANGED` 载荷不带 actor，用它补足「自操作 / 认领事件」过滤口径
    （事件路径与 TASK_CHANGED 路径共用同一套判定）。
    """
    events = await gtAgentTaskEventManager.list_events(task_id, limit=1)
    return events[0] if events else None


async def _schedule_for_task_change(
    task: GtAgentTask,
    *,
    actor_id: int | None,
    action_type: str | None,
    from_status: str | None,
    to_status: str | None,
    content: str,
) -> None:
    """任务变化 → job 的**唯一判定点**（step2_technical.md §3.1）。

    顺序：终态先清理（取消未认领 job），再依次过滤非触发事件，最后为当前持棒人 `ensure_job`。
    """
    # 1) 终态（DONE / CANCELLED）：取消该任务名下未认领（PENDING / NOTIFIED）的 job；
    #    已认领（RUNNING）的保持不动，让 Agent 自己 confirm_job 收尾——把它凭空置 CANCELLED
    #    会让 Agent 接下来的 confirm_job 因「状态不是 RUNNING」被永久拒绝。
    if task.status in (TaskStatus.DONE, TaskStatus.CANCELLED):
        cancelled = await gtScheduleJobManager.cancel_unclaimed_jobs_for_task(task.id)
        if cancelled:
            logger.info(
                "任务进入终态，取消未认领调度任务: task_id=%s, status=%s, count=%s",
                task.id, task.status.value, cancelled,
            )
        return

    # 2) 过滤：前置依赖未满足的 PENDING 任务不派发（依赖满足转 TODO 时才产生 job）
    if task.status == TaskStatus.PENDING:
        return

    # 3) 过滤：系统认领事件（`claim_job` / `claim_task` 写入的 CLAIM）
    if action_type == TaskEventAction.CLAIM.value:
        return

    # 4) 过滤：持棒人缺失 / 特殊 Agent；以及 actor == 当前持棒人的自操作事件
    #    （如自己 hold / 自己 comment），防异步事件晚于 confirm_job 到达后自触发死循环
    owner_id = task.current_owner_id
    if owner_id is None or SpecialAgent.value_of(owner_id) is not None:
        return
    if actor_id is not None and actor_id == owner_id:
        logger.debug(
            "跳过自操作任务事件: task_id=%s, actor_id=%s, action_type=%s",
            task.id, actor_id, action_type,
        )
        return

    # 4b) 过滤：已离职（OFF_BOARD）的持棒人不派发任务。
    #     仅在明确查到 OFF_BOARD 时跳过；在职却未加载或不存在的 ID 仍交由 ensure_job -> get_agent 报错暴露。
    gt_owner = await gtAgentManager.get_agent_by_id(owner_id)
    if gt_owner is not None and gt_owner.employ_status == EmployStatus.OFF_BOARD:
        logger.info(
            "跳过已离职持棒人的任务调度: task_id=%s, owner_id=%s, action_type=%s",
            task.id, owner_id, action_type,
        )
        return

    # 5) 其余活跃 / 搁置状态：取事件之后的 current_owner_id（唯一真值）调 ensure_job。
    #    创建指派、交棒、打回、评论、搁置、恢复、依赖满足七类变化全部归到这一条。
    await ensure_job(
        owner_id,
        ScheduleJobType.TODO_TASK,
        {
            "agent_task_id": task.id,
            "updated_at": _now_text(),
            "event_action": action_type or "",
            "event_content": " ".join((content or "").split()),
            "latest_event": _build_latest_event_text(
                action_type=action_type,
                from_status=from_status,
                to_status=to_status,
                content=content,
            ),
        },
    )


async def _on_task_event_appended(msg: EventBusMessage) -> None:
    """订阅 TASK_EVENT_APPENDED：任务事件落库后为当前持棒人调度 job（评论只发这一条）。"""
    if _schedule_state != ScheduleState.RUNNING:
        return
    task = msg.payload.get("task")
    if task is None:
        return
    event = msg.payload.get("task_event") or {}
    await _schedule_for_task_change(
        task,
        actor_id=event.get("actor_id"),
        action_type=event.get("action_type"),
        from_status=event.get("from_status"),
        to_status=event.get("to_status"),
        content=event.get("content") or "",
    )


async def _on_task_changed(msg: EventBusMessage) -> None:
    """订阅 TASK_CHANGED：任务主表 / 节点链变化后为当前持棒人调度 job。

    - 纯文件夹移动（`move_task_folder`）只发 TASK_CHANGED、且 `old_status` 与当前状态
      相同：按这条特征先滤掉，不产生 job。
    - 载荷不带 actor（`actor_id` 只在事件载荷里）：取该任务最新一条事件补足，
      让「自操作 / CLAIM 过滤」与事件路径同一口径。同一动作两路都会调 `ensure_job`，
      由 `ensure_job` 的串行化 + 未完成 job 去重收敛成同一条 job（只刷新 task_data）。
    """
    if _schedule_state != ScheduleState.RUNNING:
        return
    task = msg.payload.get("task")
    if task is None:
        return
    if msg.payload.get("old_status") == task.status.value:
        return
    latest = await _get_latest_task_event(task.id)
    await _schedule_for_task_change(
        task,
        actor_id=getattr(latest, "actor_id", None),
        action_type=_enum_text(getattr(latest, "action_type", None)),
        from_status=_enum_text(getattr(latest, "from_status", None)),
        to_status=_enum_text(getattr(latest, "to_status", None)),
        content=getattr(latest, "content", None) or "",
    )
