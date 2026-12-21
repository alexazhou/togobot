"""Agent Job 收件箱（T3）：`list_jobs` / `claim_job` / `confirm_job` 的业务实现与共用校验。

设计依据：`docs/design/2026-12-15-agent-job-inbox/step2_technical.md` §3.3 / §3.4 / §4。

**为什么单独一个模块**：这几件事在 T3 之后有两个调用方，且必须共用同一份判定：

| 判定 | 调用方 1 | 调用方 2 |
|------|---------|---------|
| `needs_task_attention`（接力棒是否在本人手上） | `confirm_job` 前置校验 | `AgentTurnRunner._needs_task_attention` |
| `build_task_stage_context` / `build_latest_task_event_line` | `claim_job` 组装任务详情 | `AgentTurnRunner` 组装任务通知 |
| `wake_next_turn_if_unread`（私聊未读尾唤醒） | `confirm_job` 推进房间轮次后 | `AgentTurnRunner` turn 结束 |
| `room_talk_gate_message` / `task_still_holding_message` | `confirm_job` 前置校验（唯一调用方） | — |

写成「与 Agent 实例无关」的纯函数后：`ToolCallContext` 不再需要 `chat_room` /
`schedule_job` 才能校验（这两个过渡字段已随 T6 删除），两处也只剩一份实现，不会各写一套漂移。

**不做的事**：不写 history（`claim_job` 把房间未读 / 任务详情当 `tool_result` 返回，
不往 `_history` 中途追加 `USER` 消息，避免并行 `tool_calls` 出现 `TOOL → USER → TOOL`
破坏协议）；不动房间轮次状态机（仍由 `ChatRoom.handle_finish_request` 负责）。
"""
from __future__ import annotations

import logging
from datetime import datetime
from typing import TYPE_CHECKING, Any, Optional

from constants import (
    AgentActivityStatus,
    AgentActivityType,
    RoomState,
    RoomType,
    ScheduleJobStatus,
    ScheduleJobType,
    TaskStatus,
)
from dal.db import (
    gtAgentManager,
    gtAgentTaskEventManager,
    gtAgentTaskManager,
    gtAgentTaskStageManager,
    gtScheduleJobManager,
)
from dal.db.gtScheduleJobManager import (
    CLAIMABLE_JOB_STATUSES,
    UNFINISHED_JOB_STATUSES,
    job_agent_task_id,
    job_room_id,
)
from model.dbModel.gtAgentTask import GtAgentTask
from model.dbModel.gtScheduleJob import GtScheduleJob
from service import agentActivityService, roomService
from service.agentActivityService import AgentActivityMeta
from service.agentService import promptBuilder
from service.agentService.prompts import (
    TODO_TASK_CANCEL_INSTRUCTION,
    TODO_TASK_NO_CANCEL_INSTRUCTION,
)
import toolResult

if TYPE_CHECKING:  # 只为类型标注：避免运行期对 roomService / ChatRoom 的强依赖
    from service.roomService import ChatRoom

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 共用判定（原 `AgentTurnRunner` 上的同名方法，收拢为纯函数）
# ---------------------------------------------------------------------------

def _stage_node_type_value(node_type: object) -> str:
    """把节点类型统一成 `"EXECUTION"` / `"REVIEW"` 字符串（枚举 / 裸值都吃）。"""
    value = getattr(node_type, "value", node_type)
    return str(value)


def needs_task_attention(agent_task: GtAgentTask, agent_id: int) -> bool:
    """门禁：接力棒此刻是否停在 `agent_id` 手上、且任务未进入终态/未搁置。

    唯一真值 = `current_owner_id == agent_id` **且** 状态在 `TODO / IN_PROGRESS / WAIT_REVIEW / REVIEWING`。
    - `assignee_id`（首棒负责人）与 `reviewer_id`（兼容快照列）**都不再参与判断**：
      多段执行/多级审核链上它们只代表首棒与某个审核节点，用它们放行会让
      「棒已交出去的人」被唤醒并重复处理，也可能漏掉中间棒次。
    - 其余状态（`DONE` / `CANCELLED` / `ON_HOLD` / `PENDING`）→ 不需要，跳过本回合，
      避免空转唤醒。
    """
    return (
        agent_task.current_owner_id == agent_id
        and agent_task.status in (
            TaskStatus.TODO, TaskStatus.IN_PROGRESS,
            TaskStatus.WAIT_REVIEW, TaskStatus.REVIEWING,
        )
    )


async def build_task_stage_context(agent_task: GtAgentTask) -> dict:
    """读取节点链，组装通知里要用的棒次信息；**任何异常都降级为不渲染**，绝不阻断回合。

    降级只会让通知少一行「当前节点 / 前序节点」，动作指引（advance / hold / cancel）
    仍然完整——通知是唤醒的唯一凭据，为它读库失败而放弃整个回合是本末倒置。

    Returns:
        `current_stage` / `total_stages` / `stage_label` / `node_type` / `prev_stages`
        （`prev_stages` 为 `[{"index", "owner_name", "node_label"}]`）。
    """
    cursor = max(0, int(agent_task.current_stage or 0))
    context: dict = {
        "current_stage": cursor,
        # 0 = 未知：节点链没读到时不能替模型判断「这是不是最后一棒」，交给模板走中性文案。
        "total_stages": 0,
        "stage_label": "",
        "node_type": None,
        "prev_stages": [],
    }
    try:
        stages = await gtAgentTaskStageManager.get_stages_by_task(agent_task.id)
        if not stages:
            return context
        context["total_stages"] = len(stages)
        if cursor >= len(stages):
            # 脏数据（游标越界）：只报总数，不渲染具体节点，避免把别人的名字挂到本棒上。
            return context
        current = stages[cursor]
        context["stage_label"] = current.name or ""
        context["node_type"] = _stage_node_type_value(current.node_type)
        prev = stages[:cursor]
        if not prev:
            return context
        prev_owners = await gtAgentManager.get_agents_by_ids([stage.owner_id for stage in prev])
        owner_names = {agent.id: agent.name for agent in prev_owners}
        context["prev_stages"] = [
            {
                "index": stage.stage_index,
                "owner_name": owner_names.get(stage.owner_id, f"agent#{stage.owner_id}"),
                "node_label": "审核" if _stage_node_type_value(stage.node_type) == "REVIEW" else "执行",
            }
            for stage in prev
        ]
        return context
    except Exception:  # noqa: BLE001 —— 节点链只影响文案，任何异常都必须降级而非中断回合
        logger.warning(
            "读取任务节点链失败，通知里将不渲染棒次信息: agent_task_id=%s",
            agent_task.id,
            exc_info=True,
        )
        return context


async def resolve_event_actor_name(actor_id: int) -> str:
    """事件 actor 的展示名：系统 / Operator / agent 的 display_name。"""
    from constants import SpecialAgent

    if actor_id == SpecialAgent.SYSTEM.value:
        return "系统"
    if actor_id == SpecialAgent.OPERATOR.value:
        return "Operator"
    agent = await gtAgentManager.get_agent_by_id(actor_id)
    return agent.display_name if agent is not None else f"Agent#{actor_id}"


async def build_latest_task_event_line(agent_task_id: int) -> str | None:
    """取该任务最后一条**非认领**事件，渲染为通知里「最近事件」的单行文本（无则返回 None）。

    只读：仅查事件与 actor 展示名，不改状态、不触发唤醒/通知。
    """
    # exclude_claim：跳过「执行人认领」这条系统噪声。认领由 `claim_job` 写入
    # （`taskService.claim_task`），必然是本任务最新一条，会把创建人刚写的说明挤出通知
    # ——#64 / #83 / #86 都实际发生过这种遮盖。
    events = await gtAgentTaskEventManager.list_events(agent_task_id, limit=1, exclude_claim=True)
    if not events:
        return None
    event = events[0]
    return promptBuilder.build_task_event_line(
        actor_name=await resolve_event_actor_name(event.actor_id),
        from_status=event.from_status,
        to_status=event.to_status,
        content=event.content,
        created_at=event.created_at,
    )


async def build_task_detail_prompt(
    agent_task: GtAgentTask,
    agent_id: int,
    *,
    job_id: int | None = None,
) -> str:
    """把协作任务渲染成「任务详情 prompt」。"""
    import service.taskService as taskService

    stage_context = await build_task_stage_context(agent_task)
    return promptBuilder.build_task_turn_prompt(
        task_id=agent_task.id,
        title=agent_task.title,
        description=agent_task.description,
        status_value=agent_task.status.value,
        current_stage=stage_context["current_stage"],
        total_stages=stage_context["total_stages"],
        stage_label=stage_context["stage_label"],
        node_type=stage_context["node_type"],
        prev_stages=stage_context["prev_stages"],
        # 取消权限单一口径见 `taskService.can_cancel`（认领后归当前持棒人）。
        can_cancel=await taskService.can_cancel(agent_task, agent_id),
        latest_event=await build_latest_task_event_line(agent_task.id),
        job_id=job_id,
    )


async def wake_next_turn_if_unread(room: "ChatRoom" | None, agent_id: int) -> bool:
    """Turn 结束后，若私聊控制房间仍有未读消息，唤醒下一轮（替代旧 flush_queued_messages）。

    三个限定条件，每个都有对应的事故背景：

    - `RoomType.PRIVATE`：群聊一轮结束后会推进到下一位 AI，state 仍是 SCHEDULING、
      current_turn_agent_id 是下一位 AI。此时调 handle_finish_request(OPERATOR)
      必然触发 `caller != current_id` 告警，纯噪声。
    - `state == RoomState.IDLE`：只有私聊单 AI 说完切回 IDLE 时，由 OPERATOR
      唤醒才正好进入下一轮调度；房间还在 SCHEDULING 说明后继有人接手，不该插队。
    - `has_unread_messages`：只对「还有正经消息没读」唤醒。若只按
      `insert_immediately` 唤醒，Agent 发完言后自己那条消息会把自己再叫醒一次（空转）。

    唤醒触发者传「房间内除自己外的另一成员」而非恒传 OPERATOR：
    双 AI 单聊 `[A, B]` 里 `handle_finish_request` 会把触发者记为 `_last_speaker_id` 并跳过，
    传 OPERATOR 会跳过 OPERATOR（不在房间里），于是从 index=0 开始 → 误唤醒发送方 A。
    传另一成员后，跳过它正好落到自己，`current_turn_agent_id` 为接收方 B。

    Returns:
        True 表示确实触发了尾唤醒。
    """
    if (
        room is not None
        and room.room_type == RoomType.PRIVATE
        and room.state == RoomState.IDLE
        and await room.has_unread_messages(agent_id)
    ):
        other_id = next(
            (aid for aid in room.get_agent_ids() if aid != agent_id),
            room.OPERATOR_MEMBER_ID,
        )
        await room.handle_finish_request(other_id)
        return True
    return False


# ---------------------------------------------------------------------------
# 拒绝文案（确认失败时给出可执行的下一步）
# ---------------------------------------------------------------------------

async def task_still_holding_message(
    agent_task: GtAgentTask,
    agent_id: int,
    *,
    job_id: int | None = None,
) -> str:
    """「接力棒当前仍在你手上」的拒绝文案：给出 advance / reject / hold / cancel 四条出路。"""
    import service.taskService as taskService

    # 取消权限与执行侧同源（`taskService.can_cancel` 内部走 `_is_claimed`）：
    # 给一条必然被拒的指令 → 重试耗尽 → Agent FAILED（#187 现场）。
    cancel_instruction = (
        TODO_TASK_CANCEL_INSTRUCTION
        if await taskService.can_cancel(agent_task, agent_id)
        else TODO_TASK_NO_CANCEL_INSTRUCTION
    )
    current_stage = agent_task.current_stage or 0
    reject_hint = ""
    if current_stage > 0:
        reject_hint = (
            f"- 审核不通过 / 需要前序返工：调用 `update_task(task_id={agent_task.id}, "
            f'action="reject", target_stage=0, note="打回原因")`'
            f"（target_stage 可选范围 0 .. {current_stage - 1}）。\n"
        )
    header = "finish_job 失败，接力棒当前仍在你手上"
    retry_call = f"完成后再调用 finish_job(job_id={job_id})。"
    return f"""\
{header}：任务【{agent_task.title}】状态为 {agent_task.status.value}，尚未处理完毕。

请先处理本棒：
- 完成本棒产出 / 审核通过：调用 `update_task(task_id={agent_task.id}, action="advance", note="结果说明")`；若当前已是最后一个节点，这一步会直接完成整单。
{reject_hint}- 若需暂缓（外部阻塞，本轮无法完成）：调用 `update_task(task_id={agent_task.id}, action="hold", note="阻塞原因")`。
{cancel_instruction}
{retry_call}"""


def room_talk_gate_message(
    room_name: str,
    *,
    has_spoken: bool,
    confirm_no_need_talk: bool,
    job_id: int | None = None,
) -> str | None:
    """房间消息 job 的发言校验文案（通过返回 None）。

    判定源：**本 agent 本轮在本房间发过言**（不是「调度器当前 turn 有内容」）。
    后者在「房间已不在该 agent 的 turn 上」（人工停止 / IDLE 唤醒 / 已推进到下一位）
    时会是假 False，于是消息明明已落库却报「未发言」——#307。
    """
    tool_name = "finish_job"
    prefix_fail = "finish_job 失败"
    retry_plain = f"请直接调用 finish_job(job_id={job_id})。"
    retry_no_need_talk = (
        f"请设置 confirm_no_need_talk=true 重新调用 finish_job(job_id={job_id}, confirm_no_need_talk=True)。"
    )

    if confirm_no_need_talk and has_spoken:
        return (
            f"{tool_name} 失败：你本轮在房间【{room_name}】已经通过 send_chat_msg 发过消息了，"
            f"不需要设置 confirm_no_need_talk=true。{retry_plain}"
        )

    if not confirm_no_need_talk and not has_spoken:
        return f"""\
{prefix_fail}，你本次行动中，未在收到消息的房间【{room_name}】发言。

1. 如果你忘记发言（或者是不小心用直接输出替代了向房间发言），那么请调用 send_chat_msg 发送消息。
2. 如果你确认不需要发言，{retry_no_need_talk}"""

    return None


# ---------------------------------------------------------------------------
# 活动记录（claim_job 记 MESSAGE_RECEIVED / TASK_RECEIVED；失败只记日志不阻断认领）
# ---------------------------------------------------------------------------

async def _add_activity(agent_id: int, activity_type: AgentActivityType, *, detail: str = "", metadata: AgentActivityMeta | None = None) -> None:
    try:
        gt_agent = await gtAgentManager.get_agent_by_id(agent_id)
        if gt_agent is None:
            return
        await agentActivityService.add_activity(
            gt_agent=gt_agent,
            activity_type=activity_type,
            status=AgentActivityStatus.SUCCEEDED,
            detail=detail,
            metadata=metadata,
        )
    except Exception:  # noqa: BLE001 —— 活动记录只是观测数据，不得阻断认领
        logger.warning(
            "写入活动记录失败（不影响认领）: agent_id=%s, activity_type=%s",
            agent_id, activity_type, exc_info=True,
        )


# ---------------------------------------------------------------------------
# list_jobs
# ---------------------------------------------------------------------------

_PREVIEW_MAX_CHARS = 50

_TASK_EVENT_ACTION_LABELS: dict[str, str] = {
    "CREATE": "新建任务事件",
    "ADVANCE": "任务交棒事件",
    "REJECT": "任务打回事件",
    "COMMENT": "任务评论事件",
    "HOLD": "任务暂缓事件",
    "RESUME": "任务恢复事件",
}


def _truncate_preview(text: str | None, max_chars: int = _PREVIEW_MAX_CHARS) -> str:
    collapsed = " ".join((text or "").split())
    if len(collapsed) <= max_chars:
        return collapsed
    return collapsed[:max_chars] + "..."


def _task_event_action_label(action_type: str | None) -> str:
    if not action_type:
        return "任务事件"
    return _TASK_EVENT_ACTION_LABELS.get(str(action_type).upper(), "任务事件")


async def _peek_room_preview(room: "ChatRoom", agent_id: int) -> str:
    """只读预览房间最新一条他人未读消息（不推进读游标）。"""
    peek_fn = getattr(room, "peek_unread_messages", None)
    if not callable(peek_fn):
        return ""
    try:
        unread = await peek_fn(agent_id)
    except Exception:  # noqa: BLE001 —— 预览失败降级为空，不影响队列展示
        return ""
    others = [m for m in (unread or []) if m.sender_id != agent_id]
    if not others:
        return ""
    latest = others[-1]
    body = _truncate_preview(latest.content)
    if not body and getattr(latest, "attachments", None):
        body = "[附件]"
    sender = getattr(latest, "sender_display_name", "") or ""
    if sender and body:
        return f"{sender}：{body}"
    return body or sender


def _format_time(value: Any) -> str:
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    return "" if value is None else str(value)


async def describe_job(job: GtScheduleJob) -> dict:
    """把一条 job 变成收件箱里的一行（`source` / `summary` / `display_line` 实时查）。"""
    task_data = job.task_data or {}
    latest_event = task_data.get("latest_event")
    row: dict = {
        "id": job.id,
        "job_type": job.job_type.name,
        "status": job.status.name,
        "created_at": _format_time(job.created_at),
        "source": "",
        "summary": "",
        "display_line": "",
    }
    if job.job_type == ScheduleJobType.TODO_TASK:
        task_id = job_agent_task_id(job)
        task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
        action_label = _task_event_action_label(task_data.get("event_action"))
        if task is None:
            row["source"] = f"任务#{task_id}"
            row["summary"] = "任务不存在（可能已被删除）"
            row["display_line"] = f"job #{job.id}：处理{action_label}：{row['source']}"
        else:
            row["source"] = task.title
            row["summary"] = latest_event or f"任务状态 {task.status.value}"
            preview_source = task_data.get("event_content") or latest_event or task.description
            preview = _truncate_preview(preview_source)
            detail = f"【{task.title}】{preview}" if preview else f"【{task.title}】"
            row["display_line"] = f"job #{job.id}：处理{action_label}：{detail}"
    else:
        room_id = job_room_id(job)
        room = roomService.get_room(room_id) if room_id is not None else None
        if room is None:
            row["source"] = f"房间#{room_id}"
            row["summary"] = "房间不存在（可能已被删除）"
            row["display_line"] = f"job #{job.id}：处理{row['source']}的消息"
        else:
            row["source"] = room.name
            preview = await _peek_room_preview(room, job.agent_id)
            row["summary"] = preview or latest_event or "房间有消息等待你处理"
            row["display_line"] = (
                f"job #{job.id}：处理房间【{room.name}】的消息：{preview}"
                if preview
                else f"job #{job.id}：处理房间【{room.name}】的消息"
            )
    return row


async def list_jobs_for_agent(agent_id: int) -> dict:
    """`list_jobs` 的实现：返回本人全部未完成 job（按 `id ASC`，= 到达先后）。"""
    jobs = await gtScheduleJobManager.get_jobs_by_status(agent_id, UNFINISHED_JOB_STATUSES)
    rows = [await describe_job(job) for job in jobs]
    if not rows:
        return {
            "success": True,
            "jobs": [],
            "total": 0,
            "message": "你当前没有未完成的 job（收件箱为空）。",
        }
    return {
        "success": True,
        "jobs": rows,
        "total": len(rows),
        "message": (
            f"你有 {len(rows)} 条未完成 job（按到达先后排列，id 升序）。"
            "系统会自动按顺序为你推送待处理 job；处理完当前 job 后请调用 finish_job(job_id=...) 结束。"
        ),
    }


# ---------------------------------------------------------------------------
# 系统自动认领与内容装载（供 AgentTurnRunner._inject_job_queue 调用）
# ---------------------------------------------------------------------------

def _finish_reject_reason(job: GtScheduleJob) -> str:
    """`finish_job` 遇到非 RUNNING 状态时的明确原因（仅本人 RUNNING job 可结束）。"""
    if job.status == ScheduleJobStatus.COMPLETED:
        return f"job #{job.id} 已完成（COMPLETED），无需重复结束。"
    if job.status == ScheduleJobStatus.CANCELLED:
        reason = f"：{job.error_message}" if job.error_message else ""
        return f"job #{job.id} 已被取消（CANCELLED{reason}），无法结束。"
    if job.status == ScheduleJobStatus.FAILED:
        return f"job #{job.id} 当前是 FAILED（上次处理被中断），无法直接结束。"
    return (
        f"job #{job.id} 尚未开始处理（当前状态 {job.status.name}）。"
        f"只有正在处理中（RUNNING）的 job 才能调用 finish_job。"
    )


async def _cancel_stale_job(job: GtScheduleJob, reason: str) -> None:
    """系统自动认领前预检发现失效 job（房间/任务不存在或任务已无需处理），原子标 CANCELLED 跳过。"""
    cancelled = await gtScheduleJobManager.transition_job_status(
        job.id, job.status, ScheduleJobStatus.CANCELLED, error_message=reason,
    )
    if cancelled is not None:
        logger.info(
            "失效 job 已自动跳过并取消: agent_id=%s, job_id=%s, job_type=%s, reason=%s",
            job.agent_id, job.id, job.job_type.name, reason,
        )


async def _check_job_stale_reason(job: GtScheduleJob, agent_id: int) -> str | None:
    """校验 job 是否已失效；失效返回取消原因，有效返回 None。"""
    if job.job_type == ScheduleJobType.TODO_TASK:
        task_id = job_agent_task_id(job)
        task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
        if task is None:
            return f"task not found (task_id={task_id})"
        if not needs_task_attention(task, agent_id):
            return f"task no longer needs attention (task_id={task.id}, status={task.status.value})"
        return None

    room_id = job_room_id(job)
    room = roomService.get_room(room_id) if room_id is not None else None
    if room is None:
        return f"room not found (room_id={room_id})"
    return None


async def _load_claimed_room_job(job: GtScheduleJob, agent_id: int) -> dict:
    """装载已认领的 `ROOM_MESSAGE` job：拉未读 → 推进读游标 → 广播 → 记活动 → 返回结构化载荷。"""
    room_id = job_room_id(job)
    room = roomService.get_room(room_id) if room_id is not None else None
    assert room is not None  # 已在预检中保证存在

    new_msgs = await room.get_unread_messages(agent_id)
    if new_msgs:
        room.publish_read_status()
    others = [m for m in new_msgs if m.sender_id != agent_id]
    logger.info(
        "自动推送收取房间消息: agent_id=%s, job_id=%s, room=%s, raw=%s, others=%s",
        agent_id, job.id, room.name, len(new_msgs), len(others),
    )
    if not others:
        return {
            "job_id": job.id,
            "job_type": job.job_type.name,
            "kind": "room_empty",
            "room_name": room.name,
            "body": "",
        }

    yaml_body = promptBuilder.build_room_messages_yaml(room.name, new_msgs, agent_id)
    await _add_activity(
        agent_id,
        AgentActivityType.MESSAGE_RECEIVED,
        metadata=AgentActivityMeta(
            task_room_id=room.room_id,
            messages=[{"sender": m.sender_display_name, "content": m.content} for m in others],
        ),
    )
    return {
        "job_id": job.id,
        "job_type": job.job_type.name,
        "kind": "room_messages",
        "room_name": room.name,
        "body": yaml_body,
    }


async def _load_claimed_task_job(job: GtScheduleJob, agent_id: int) -> dict:
    """装载已认领的 `TODO_TASK` job：`claim_task` 置位 → 记活动 → 返回结构化载荷。"""
    import service.taskService as taskService

    task_id = job_agent_task_id(job)
    task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
    assert task is not None  # 已在预检中保证存在且需要处理

    try:
        await taskService.claim_task(agent_id, task.id)
    except Exception as exc:  # noqa: BLE001 —— 认领置位失败不阻断本回合
        logger.warning(
            "协作任务认领置位失败（不影响本次推送）: agent_id=%s, agent_task_id=%s, error=%s",
            agent_id, task.id, exc,
        )
    refreshed = await gtAgentTaskManager.get_task(task.id) or task
    prompt_text = await build_task_detail_prompt(refreshed, agent_id, job_id=job.id)
    await _add_activity(agent_id, AgentActivityType.TASK_RECEIVED, detail=refreshed.title)
    return {
        "job_id": job.id,
        "job_type": job.job_type.name,
        "kind": "task_detail",
        "agent_task_id": refreshed.id,
        "task_title": refreshed.title,
        "body": prompt_text,
    }


async def auto_claim_next_job_for_agent(agent_id: int) -> dict | None:
    """自动认领队列中第一条有效未完成 job，并返回供 `job_queue.j2` 渲染的结构化载荷。

    - 若队列中已有 `RUNNING` job，优先校验并装载它；
    - 对房间/任务已不存在或任务已无需处理的失效 job，在认领前直接原子标记 `CANCELLED` 并跳过，
      不浪费一次 LLM 推理；
    - 队列已空或全部跳过时返回 `None`。
    """
    while True:
        jobs = await gtScheduleJobManager.get_jobs_by_status(agent_id, UNFINISHED_JOB_STATUSES)
        if not jobs:
            return None

        running = [j for j in jobs if j.status == ScheduleJobStatus.RUNNING]
        target = running[0] if running else next(
            (j for j in jobs if j.status in CLAIMABLE_JOB_STATUSES),
            None,
        )
        if target is None:
            return None

        stale_reason = await _check_job_stale_reason(target, agent_id)
        if stale_reason is not None:
            await _cancel_stale_job(target, stale_reason)
            continue

        claimed = target
        if target.status != ScheduleJobStatus.RUNNING:
            transitioned = await gtScheduleJobManager.transition_job_status(
                target.id, target.status, ScheduleJobStatus.RUNNING,
            )
            if transitioned is None:
                continue
            claimed = transitioned or target

        if claimed.job_type == ScheduleJobType.TODO_TASK:
            return await _load_claimed_task_job(claimed, agent_id)
        return await _load_claimed_room_job(claimed, agent_id)


# ---------------------------------------------------------------------------
# finish_job
# ---------------------------------------------------------------------------

async def finish_job_for_agent(agent_id: int, job_id: int, confirm_no_need_talk: bool = False) -> dict:
    """`finish_job` 的实现：归属/RUNNING 校验 → 前置门禁 → CAS 迁 `COMPLETED` → 房间推进轮次。"""
    job = await gtScheduleJobManager.get_job(job_id)
    if job is None:
        return toolResult.failure(f"job #{job_id} 不存在。可调用 list_jobs 查看你的队列。", toolResult.NOT_FOUND)
    if job.agent_id != agent_id:
        return toolResult.failure(f"job #{job_id} 不属于你，无法结束。", toolResult.PERMISSION_DENIED)
    if job.status != ScheduleJobStatus.RUNNING:
        return toolResult.failure(_finish_reject_reason(job), toolResult.INVALID_STATE)

    room: "ChatRoom" | None = None
    task: GtAgentTask | None = None
    if job.job_type == ScheduleJobType.TODO_TASK:
        task_id = job_agent_task_id(job)
        task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
        if task is not None and needs_task_attention(task, agent_id):
            logger.warning(
                "finish_job 被拒绝，接力棒仍在本 Agent 手上: agent_id=%s, job_id=%s, agent_task_id=%s, status=%s",
                agent_id, job.id, task.id, task.status.value,
            )
            return toolResult.failure(
                await task_still_holding_message(task, agent_id, job_id=job.id), toolResult.INVALID_STATE,
            )
    else:
        room_id = job_room_id(job)
        room = roomService.get_room(room_id) if room_id is not None else None
        if room is None:
            logger.warning(
                "finish_job: 房间已不存在，跳过发言校验: agent_id=%s, job_id=%s, room_id=%s",
                agent_id, job.id, room_id,
            )
        else:
            rejection = room_talk_gate_message(
                room.name,
                has_spoken=room.has_spoken_in_turn(agent_id),
                confirm_no_need_talk=confirm_no_need_talk,
                job_id=job.id,
            )
            if rejection is not None:
                return toolResult.failure(rejection, toolResult.INVALID_STATE)

    completed = await gtScheduleJobManager.transition_job_status(
        job.id, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    if completed is None:
        latest = await gtScheduleJobManager.get_job(job.id)
        current = latest.status.name if latest is not None else "未知"
        return toolResult.failure(
            f"结束 job #{job.id} 失败：状态已被改变（当前 {current}）。", toolResult.INVALID_STATE,
        )

    if job.job_type == ScheduleJobType.TODO_TASK:
        target = task.title if task is not None else f"任务#{job_agent_task_id(job)}"
        summary = f"{target} 任务变更"
    else:
        target = f"【{room.name}】" if room is not None else f"【房间#{job_room_id(job)}】"
        summary = f"{target}房间消息"

    result: dict = {
        "success": True,
        "job_id": job.id,
        "job_type": job.job_type.name,
        "status": ScheduleJobStatus.COMPLETED.name,
        "summary": summary,
    }
    if job.job_type == ScheduleJobType.ROOM_MESSAGE and room is not None:
        # 推进房间轮次 + 私聊未读尾唤醒：必须由这里接管，否则房间会永久停在该 Agent 的 turn 上。
        ok = await room.handle_finish_request(agent_id)
        if not ok:
            current_id = room.get_current_turn_agent_id()
            logger.warning(
                "handle_finish_request 被房间拒绝（发言位不匹配），但仍视为行动结束: agent_id=%s, "
                "current_turn_id=%s, room=%s",
                agent_id, current_id, room.name,
            )
        woken = await wake_next_turn_if_unread(room, agent_id)
        result["message"] = (
            f"{summary}处理完成，房间轮次已推进"
            f"{'（私聊未读消息已触发下一轮）' if woken else ''}。"
        )
    else:
        result["message"] = f"{summary}处理完成。"
    return result
