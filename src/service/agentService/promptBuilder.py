"""Agent Prompt 组装与 Jinja2 模板渲染。"""
from __future__ import annotations

import logging
import os
import re
from datetime import datetime
from typing import Any

import jinja2
import jinja2.runtime
import yaml

import service.deptService as deptService
import service.roomService as roomService
import service.skillService as skillService
from constants import (
    EVENT_CONTENT_MAX_CHARS,
    EVENT_TRUNCATED_SUFFIX,
    ScheduleJobStatus,
    ScheduleJobType,
    TaskEventAction,
    TaskStatus,
)
from dal.db import gtAgentManager, gtAgentTaskEventManager, gtAgentTaskManager
from dal.db.gtScheduleJobManager import job_agent_task_id, job_room_id
from model.coreModel.jobModel import (
    ClaimedJob,
    ClaimedJobKind,
    FinishJobReason,
    FinishJobResult,
)
from model.dbModel.gtRoomMessage import GtRoomMessage
from model.dbModel.gtScheduleJob import GtScheduleJob
from util import configUtil, sysInfoUtil

logger = logging.getLogger(__name__)

_TEMPLATE_DIR = os.path.join(os.path.dirname(__file__), "templates")

# 协作任务处理 (TODO_TASK) 取消权限文案
TODO_TASK_CANCEL_INSTRUCTION = '- 若需取消，请调用 `update_task` 并传 `action="cancel"`。'
TODO_TASK_NO_CANCEL_INSTRUCTION = (
    '- 你无权自行取消任务：若确实无法继续，请先调用 `update_task` 并传 `action="hold"` 暂缓，'
    '并在房间说明原因，请创建人或当前持棒人取消。'
)


# ─── 1. Jinja2 / YAML 渲染引擎 ─────────────────────────────


class _PromptYamlDumper(yaml.Dumper):
    """YAML Dumper：多行字符串使用 literal block 样式（|），列表项保持缩进。"""

    def increase_indent(self, flow: bool = False, indentless: bool = False) -> None:
        return super().increase_indent(flow=flow, indentless=False)

    def _str_representer(dumper: yaml.Dumper, data: str) -> yaml.ScalarNode:
        if "\n" in data:
            return dumper.represent_scalar("tag:yaml.org,2002:str", data, style="|")
        return dumper.represent_scalar("tag:yaml.org,2002:str", data)

    def _undefined_representer(dumper: yaml.Dumper, data: Any) -> yaml.ScalarNode:
        return dumper.represent_scalar("tag:yaml.org,2002:null", "")

    def _dict_representer(dumper: yaml.Dumper, data: dict) -> yaml.MappingNode:
        cleaned = {
            k: v
            for k, v in data.items()
            if v is not None and not isinstance(v, jinja2.runtime.Undefined)
        }
        return dumper.represent_dict(cleaned.items())


_PromptYamlDumper.add_representer(str, _PromptYamlDumper._str_representer)
_PromptYamlDumper.add_representer(dict, _PromptYamlDumper._dict_representer)
_PromptYamlDumper.add_representer(jinja2.runtime.Undefined, _PromptYamlDumper._undefined_representer)


def to_yaml_filter(val: Any) -> str:
    """Jinja2 过滤器：将 Python 数据结构格式化为整洁的 YAML 字符串。"""
    if val is None:
        return ""
    return yaml.dump(
        val,
        Dumper=_PromptYamlDumper,
        allow_unicode=True,
        sort_keys=False,
        default_flow_style=False,
    ).strip()


_jinja_env = jinja2.Environment(
    loader=jinja2.FileSystemLoader(_TEMPLATE_DIR),
    autoescape=False,
    trim_blocks=True,
    lstrip_blocks=True,
    keep_trailing_newline=False,
)
_jinja_env.filters["to_yaml"] = to_yaml_filter


def render_prompt(__template_file: str, /, **context: Any) -> str:
    """渲染指定的 Jinja2 提示词模板。"""
    template = _jinja_env.get_template(__template_file)
    return template.render(**context).strip()


# ─── 2. 通用格式化辅助 ─────────────────────────────────────


def format_time(value: datetime | None) -> str:
    """时间（应用本地时区）格式化为 YYYY-MM-DD HH:MM:SS。"""
    if value is None:
        return ""
    if value.tzinfo is not None:
        value = value.astimezone()
    return value.strftime("%Y-%m-%d %H:%M:%S")


_format_time = format_time


def format_task_event_content(content: str, max_chars: int = EVENT_CONTENT_MAX_CHARS) -> str:
    """把事件内容压成单行并按共享上限截断（超出部分丢弃并加省略标记）。"""
    text = re.sub(r"\s+", " ", content or "").strip()
    if len(text) <= max_chars:
        return text
    return text[:max_chars] + EVENT_TRUNCATED_SUFFIX


def _status_text(status: TaskStatus | TaskEventAction | str | None) -> str | None:
    """状态 / 事件动作枚举或字符串 → 展示用字符串（None 原样返回）。

    入参含 `TaskEventAction`：任务事件摘要与收件箱行都要展示它（`event.action_type`）。
    取 `.value` 的分支仍然只针对 `TaskStatus`，动作枚举按 `str(...)` 渲染——这是既有行为，
    本次只补类型、不改输出。
    """
    if status is None:
        return None
    return status.value if isinstance(status, TaskStatus) else str(status)


def _format_attachment_line(attachment: dict) -> str:
    """单条附件提示行（格式固定）。"""
    return (
        f'[附件: resource_id={attachment.get("resource_id")}, '
        f'filename="{attachment.get("filename")}", '
        f'mime_type="{attachment.get("mime_type")}"]'
    )


def render_message_content(content: str, attachments: list[dict] | None) -> str:
    """把附件提示拼进渲染输出，不碰 `msg.content`。

    为什么在渲染层拼而不是在消息里存一份拼好的文本：`content` 是用户原始输入，
    一旦把附件提示写进去，前端展示、搜索结果、消息去重全都会被这行提示污染；
    而 Agent 需要的只是「这条消息带着哪些资源」，那是渲染期的事。

    纯图片消息（`content` 为空）渲染后只有附件行 —— 发送者与时间在 YAML 的
    `sender` / `sendTime` 字段里，不会因为正文为空而丢上下文。
    """
    lines = [_format_attachment_line(item) for item in (attachments or [])]
    if not lines:
        return content
    body = content or ""
    return "\n".join([body, *lines]) if body else "\n".join(lines)


# ─── 3. 房间消息与队列 Prompt ──────────────────────────────


OWN_MESSAGE_MAX_CHARS = 20
OWN_MESSAGE_OMITTED_SUFFIX = "...（自己的消息，已省略）"


def _format_own_message_content(content: str, attachments: list[dict] | None) -> str:
    """压缩 Agent 自己的消息正文：前 20 字 + 省略标记（附件提示行原样保留）。"""
    prefix = (content or "")[:OWN_MESSAGE_MAX_CHARS]
    compressed_body = f"{prefix}{OWN_MESSAGE_OMITTED_SUFFIX}"
    return render_message_content(compressed_body, attachments)


def _format_room_messages(
    messages: list[GtRoomMessage],
    self_agent_id: int,
) -> list[dict]:
    return [
        {
            "sender": msg.sender_display_name,
            "sendTime": format_time(msg.send_time),
            "content": (
                _format_own_message_content(msg.content, msg.attachments)
                if msg.sender_id == self_agent_id
                else render_message_content(msg.content, msg.attachments)
            ),
        }
        for msg in messages
    ]


def build_room_messages_yaml(
    room_name: str,
    messages: list[GtRoomMessage],
    exclude_agent_id: int,
) -> str:
    """构建纯房间未读消息 YAML 块（不含任何外层提示语），保留自身消息并压缩为前 20 字摘要。"""
    formatted = _format_room_messages(messages, exclude_agent_id)
    return to_yaml_filter({"roomName": room_name, "messages": formatted})


def build_turn_update_prompt(
    room_name: str,
    messages: list[GtRoomMessage],
    exclude_agent_id: int,
) -> str:
    """构建 turn update prompt（运行中补充消息），不含 ROOM_TURN_BEGIN 语义，自身消息压缩为前 20 字摘要。

    Args:
        room_name: 房间名称
        messages: 消息列表
        exclude_agent_id: 当前 Agent 自己的 agent_id
    """
    formatted = _format_room_messages(messages, exclude_agent_id)
    return render_prompt("turn_update.j2", room_name=room_name, messages=formatted)


def build_job_queue_prompt(
    jobs: list[dict],
    *,
    claimed_job: dict | None = None,
) -> str:
    """构建新行动开始时的推送提示（`job_queue.j2`，注入时带 `ROOM_TURN_BEGIN` 标签）。

    Args:
        jobs: 除当前已认领 job 外的其余待处理 job 列表（`claimed_job` 为 None 时为完整队列）。
        claimed_job: 系统自动认领的当前 job 结构化信息（`job_id` / `kind` / `room_name` / `task_title` / `body`）。
    """
    return render_prompt("job_queue.j2", jobs=jobs, claimed_job=claimed_job)


def build_job_notification_prompt(jobs: list[dict]) -> str:
    """构建运行中安全边界的新 job 提示（`job_notification.j2`，不带 turn 标签）。"""
    return render_prompt("job_notification.j2", jobs=jobs)


_PREVIEW_MAX_CHARS = 50

_TASK_EVENT_ACTION_LABELS: dict[TaskEventAction, str] = {
    TaskEventAction.CREATED: "新建任务事件",
    TaskEventAction.CLAIM: "认领任务事件",
    TaskEventAction.ADVANCE: "任务交棒事件",
    TaskEventAction.REJECT: "任务打回事件",
    TaskEventAction.HOLD: "任务暂缓事件",
    TaskEventAction.RESUME: "任务恢复事件",
    TaskEventAction.CANCEL: "任务取消事件",
    TaskEventAction.COMMENT: "任务评论事件",
    TaskEventAction.AUTO_TODO: "任务自动推进事件",
    TaskEventAction.STAGE_ADD: "节点加签事件",
    TaskEventAction.STAGE_REMOVE: "节点撤销事件",
    TaskEventAction.STAGE_REASSIGN: "节点换人事件",
}

#: 动作标签的兜底文案：`action_type is None`（历史事件）或无法识别的值。
_TASK_EVENT_ACTION_FALLBACK_LABEL = "任务事件"


def _truncate_preview(text: str | None, max_chars: int = _PREVIEW_MAX_CHARS) -> str:
    collapsed = " ".join((text or "").split())
    if len(collapsed) <= max_chars:
        return collapsed
    return collapsed[:max_chars] + "..."


def _task_event_action_label(action_type: TaskEventAction | str | None) -> str:
    """任务事件动作 → 展示用中文标签（`None` / 未知值回落「任务事件」）。

    键直接用枚举成员：`GtAgentTaskEvent.action_type` 是 `EnumField(TaskEventAction)`，
    读回来就是枚举实例；老实现拿 `str(action_type).upper()` 去查表，枚举被 `str()` 成
    `TaskEventAction.ADVANCE` 必查不中，表里的键还漂成了 `CREATE`（枚举值是 `CREATED`）
    并缺了六项 —— 结果所有值都退化成兜底文案。
    """
    if action_type is None:
        return _TASK_EVENT_ACTION_FALLBACK_LABEL
    action = action_type if isinstance(action_type, TaskEventAction) else TaskEventAction.value_of(action_type)
    if action is None:
        return _TASK_EVENT_ACTION_FALLBACK_LABEL
    return _TASK_EVENT_ACTION_LABELS.get(action, _TASK_EVENT_ACTION_FALLBACK_LABEL)


def _action_text(action_type: TaskEventAction | str | None) -> str | None:
    """摘要前缀用的动作名：枚举取 `.value`（`ADVANCE`），字符串原样，`None` 原样返回。

    摘要的既定格式是「`ACTION FROM→TO: content`」，其中 from/to 用状态 `value`
    （`IN_PROGRESS`），既有用例（`test_job_inbox_tools`）也钉着 `COMMENT: …` 这个形状 ——
    所以这里给机器可读的动作名，中文标签只用在收件箱行的 `处理{label}：` 上。
    老实现让 `action_type` 走 `_status_text`（对 `TaskStatus` 取 value、其它枚举 `str()`），
    于是摘要里出现 `TaskEventAction.ADVANCE` 这种带类名的串。
    """
    if action_type is None:
        return None
    return action_type.value if isinstance(action_type, TaskEventAction) else str(action_type)


def _format_task_event_summary(event) -> str:
    """把 `GtAgentTaskEvent` 压成单行摘要（`动作标签 FROM→TO: content`）。"""
    action_text = _action_text(event.action_type)
    from_text = _status_text(event.from_status)
    to_text = _status_text(event.to_status)
    transition_parts: list[str] = []
    if action_text:
        transition_parts.append(action_text)
    if from_text or to_text:
        transition_parts.append(f"{from_text or '-'}→{to_text or '-'}")
    transition = " ".join(transition_parts)
    text = format_task_event_content(event.content or "")
    if transition and text:
        return f"{transition}: {text}"
    return transition or text or "任务有更新"


async def build_job_row(job: GtScheduleJob) -> dict:
    """将一条 `GtScheduleJob` 补全来源信息并渲染为收件箱行（`source` / `summary` / `display_line`）。"""
    created_at_text = (
        format_time(job.created_at)
        if isinstance(job.created_at, datetime)
        else ("" if job.created_at is None else str(job.created_at))
    )
    row: dict = {
        "id": job.id,
        "job_type": job.job_type.name,
        "status": job.status.name,
        "created_at": created_at_text,
        "source": "",
        "summary": "",
        "display_line": "",
    }
    if job.job_type == ScheduleJobType.TODO_TASK:
        task_id = job_agent_task_id(job)
        task = await gtAgentTaskManager.get_task(task_id) if task_id is not None else None
        task_event_id = job.job_data.task_event_id
        event = await gtAgentTaskEventManager.get_event(task_event_id) if task_event_id is not None else None
        action_label = _task_event_action_label(event.action_type if event is not None else None)
        if task is None:
            row["source"] = f"任务#{task_id}"
            row["summary"] = "任务不存在（可能已被删除）"
            row["display_line"] = f"job #{job.id}：处理{action_label}：{row['source']}"
        else:
            event_summary = _format_task_event_summary(event) if event is not None else None
            event_content = (event.content or "") if event is not None else None
            row["source"] = task.title
            row["summary"] = event_summary or f"任务状态 {task.status.value}"
            preview_source = event_content or event_summary or task.description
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
            sender, content, has_attachments = await room.peek_latest_other_message(job.agent_id)
            body = _truncate_preview(content)
            if not body and has_attachments:
                body = "[附件]"
            if sender and body:
                preview = f"{sender}：{body}"
            else:
                preview = body or sender
            row["summary"] = preview or "房间有消息等待你处理"
            row["display_line"] = (
                f"job #{job.id}：处理房间【{room.name}】的消息：{preview}"
                if preview
                else f"job #{job.id}：处理房间【{room.name}】的消息"
            )
    return row


async def build_list_jobs_result(jobs: list[GtScheduleJob]) -> dict:
    """将未完成 job 列表渲染为 `list_jobs` 工具返回值（保持 C3 客户端契约）。"""
    rows = [await build_job_row(job) for job in jobs]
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


def build_claimed_job_payload(claimed: ClaimedJob) -> dict:
    """将结构化 `ClaimedJob` 渲染为 `job_queue.j2` 消费的字典载荷。"""
    if claimed.kind == ClaimedJobKind.ROOM_EMPTY:
        return {
            "job_id": claimed.job_id,
            "job_type": claimed.job_type,
            "kind": ClaimedJobKind.ROOM_EMPTY.value,
            "room_name": claimed.room_name,
            "body": "",
        }
    if claimed.kind == ClaimedJobKind.ROOM_MESSAGES:
        yaml_body = build_room_messages_yaml(
            claimed.room_name,
            claimed.messages,
            claimed.agent_id if claimed.agent_id is not None else 0,
        )
        return {
            "job_id": claimed.job_id,
            "job_type": claimed.job_type,
            "kind": ClaimedJobKind.ROOM_MESSAGES.value,
            "room_name": claimed.room_name,
            "body": yaml_body,
        }
    latest_event_line = (
        build_task_event_line(
            event_id=claimed.latest_event.event_id,
            actor_name=claimed.latest_event.actor_name,
            from_status=claimed.latest_event.from_status,
            to_status=claimed.latest_event.to_status,
            content=claimed.latest_event.content,
            created_at=claimed.latest_event.created_at,
            action_type=claimed.latest_event.action_type,
            attachments=claimed.latest_event.attachments,
        )
        if claimed.latest_event is not None
        else None
    )
    stage_context = claimed.stage_context or {}
    prompt_text = build_task_turn_prompt(
        task_id=claimed.agent_task_id if claimed.agent_task_id is not None else 0,
        title=claimed.task_title,
        description=claimed.task_description,
        status_value=claimed.task_status_value,
        current_stage=stage_context.get("current_stage", 0),
        total_stages=stage_context.get("total_stages", 0),
        stage_label=stage_context.get("stage_label", ""),
        node_type=stage_context.get("node_type"),
        prev_stages=stage_context.get("prev_stages"),
        can_cancel=claimed.can_cancel,
        latest_event=latest_event_line,
        job_id=claimed.job_id,
        task_attachments=claimed.task_attachments,
    )
    return {
        "job_id": claimed.job_id,
        "job_type": claimed.job_type,
        "kind": ClaimedJobKind.TASK_DETAIL.value,
        "agent_task_id": claimed.agent_task_id,
        "task_title": claimed.task_title,
        "body": prompt_text,
    }


def build_finish_job_rejection(res: FinishJobResult) -> str:
    """根据结构化 `FinishJobResult` 渲染 `finish_job` 拒绝文案。"""
    if res.reason == FinishJobReason.NOT_FOUND:
        return f"job #{res.job_id} 不存在。可调用 list_jobs 查看你的队列。"
    if res.reason == FinishJobReason.NOT_OWNER:
        return f"job #{res.job_id} 不属于你，无法结束。"
    if res.reason == FinishJobReason.INVALID_STATUS:
        if res.job_status == ScheduleJobStatus.COMPLETED:
            return f"job #{res.job_id} 已完成（COMPLETED），无需重复结束。"
        if res.job_status == ScheduleJobStatus.CANCELLED:
            reason = f"：{res.job_error_message}" if res.job_error_message else ""
            return f"job #{res.job_id} 已被取消（CANCELLED{reason}），无法结束。"
        if res.job_status == ScheduleJobStatus.FAILED:
            return f"job #{res.job_id} 当前是 FAILED（上次处理被中断），无法直接结束。"
        status_name = res.job_status.name if res.job_status is not None else "未知"
        return (
            f"job #{res.job_id} 尚未开始处理（当前状态 {status_name}）。"
            "只有正在处理中（RUNNING）的 job 才能调用 finish_job。"
        )
    if res.reason == FinishJobReason.TASK_STILL_HOLDING:
        cancel_instruction = (
            TODO_TASK_CANCEL_INSTRUCTION if res.can_cancel else TODO_TASK_NO_CANCEL_INSTRUCTION
        )
        current_stage = res.task_current_stage or 0
        reject_hint = ""
        if current_stage > 0:
            reject_hint = (
                f"- 审核不通过 / 需要前序返工：调用 `update_task(task_id={res.task_id}, "
                f'action="reject", target_stage=0, note="打回原因")`'
                f"（target_stage 可选范围 0 .. {current_stage - 1}）。\n"
            )
        header = "finish_job 失败，接力棒当前仍在你手上"
        retry_call = f"完成后再调用 finish_job(job_id={res.job_id})。"
        return f"""\
{header}：任务【{res.task_title}】状态为 {res.task_status_value}，尚未处理完毕。

请先处理本棒：
- 完成本棒产出 / 审核通过：调用 `update_task(task_id={res.task_id}, action="advance", note="结果说明")`；若当前已是最后一个节点，这一步会直接完成整单。
{reject_hint}- 若需暂缓（外部阻塞，本轮无法完成）：调用 `update_task(task_id={res.task_id}, action="hold", note="阻塞原因")`。
{cancel_instruction}
{retry_call}"""
    if res.reason == FinishJobReason.ROOM_SPOKEN_WITH_CONFIRM:
        retry_plain = f"请直接调用 finish_job(job_id={res.job_id})。"
        return (
            f"finish_job 失败：你本轮在房间【{res.room_name}】已经通过 send_chat_msg 发过消息了，"
            f"不需要设置 confirm_no_need_talk=true。{retry_plain}"
        )
    if res.reason == FinishJobReason.ROOM_NOT_SPOKEN:
        retry_no_need_talk = (
            f"请设置 confirm_no_need_talk=true 重新调用 finish_job(job_id={res.job_id}, confirm_no_need_talk=True)。"
        )
        return f"""\
finish_job 失败，你本次行动中，未在收到消息的房间【{res.room_name}】发言。

1. 如果你忘记发言（或者是不小心用直接输出替代了向房间发言），那么请调用 send_chat_msg 发送消息。
2. 如果你确认不需要发言，{retry_no_need_talk}"""
    current = res.current_status_name or "未知"
    return f"结束 job #{res.job_id} 失败：状态已被改变（当前 {current}）。"


def build_finish_job_success(res: FinishJobResult) -> dict:
    """根据成功的 `FinishJobResult` 渲染 `finish_job` 工具返回值（保持 C3 客户端契约）。"""
    job_type_name = res.job_type.name if res.job_type is not None else ""
    if res.job_type == ScheduleJobType.TODO_TASK:
        target = res.task_title if res.task_title else f"任务#{res.task_id}"
        summary = f"{target} 任务变更"
        message = f"{summary}处理完成。"
    else:
        target = f"【{res.room_name}】" if res.room_name else f"【房间#{res.room_id}】"
        summary = f"{target}房间消息"
        if res.room_name:
            message = f"{summary}处理完成，房间轮次已推进。"
        else:
            message = f"{summary}处理完成。"
    return {
        "success": True,
        "job_id": res.job_id,
        "job_type": job_type_name,
        "status": ScheduleJobStatus.COMPLETED.name,
        "summary": summary,
        "message": message,
    }


# ─── 4. 协作任务 Prompt ────────────────────────────────────

#: 注入行（`task_event_line.j2`）用的中文动作词：`- TIME #event_id 打回 REVIEWING→REVIEWING（李哥）：…`。
#:
#: 用中文短词而非机器可读名（`ADVANCE`）：与同句的「评论」「创建为 TODO」措辞一致。
#: 10 个流转/动作值全部列出、不给兜底词，确保新增枚举值时不会被静默吞掉。
#: `CREATED` / `COMMENT` 不在此表：它们的行文案由既有措辞承担（`创建为 X` / `评论`），
#: 再加动作词会拼出重复句。
_TASK_EVENT_LINE_ACTION_WORDS: dict[TaskEventAction, str] = {
    TaskEventAction.CLAIM: "认领",
    TaskEventAction.ADVANCE: "交棒",
    TaskEventAction.REJECT: "打回",
    TaskEventAction.HOLD: "暂缓",
    TaskEventAction.RESUME: "恢复",
    TaskEventAction.CANCEL: "取消",
    TaskEventAction.AUTO_TODO: "自动推进",
    TaskEventAction.STAGE_ADD: "加签节点",
    TaskEventAction.STAGE_REMOVE: "撤销节点",
    TaskEventAction.STAGE_REASSIGN: "换人",
}


def _task_event_action_word(action_type: TaskEventAction | str | None) -> str | None:
    """`TaskEventAction` → 注入行用的中文动作词（`None` / 未知值 / 无词项返回 `None`）。

    与 `_task_event_action_label`（收件箱行 `处理{label}：` 用的「任务交棒事件」）
    分表：那个标签要读作「处理任务交棒事件」，这里要读作「交棒 IN_PROGRESS→REVIEWING」，
    措辞与消费路径都不同。
    """
    if action_type is None:
        return None
    action = action_type if isinstance(action_type, TaskEventAction) else TaskEventAction.value_of(action_type)
    if action is None:
        return None
    return _TASK_EVENT_LINE_ACTION_WORDS.get(action)


def build_task_event_line(
    *,
    event_id: int,
    actor_name: str,
    from_status: TaskStatus | str | None,
    to_status: TaskStatus | str | None,
    content: str,
    created_at: datetime | None = None,
    action_type: TaskEventAction | str | None = None,
    attachments: list[dict] | None = None,
) -> str:
    """把一条任务事件渲染成注入通知的单行文本。

    - 流转事件（无 `action_type`）：``- 2026-10-26 02:41:35 #12345 REVIEWING→IN_PROGRESS（李哥）：打回原因``
    - 流转事件（带 `action_type`）：``- 2026-10-26 02:41:35 #12345 打回 REVIEWING→REVIEWING（李哥）：打回原因``
      —— 动作词在状态变迁之前（与摘要 `ACTION FROM→TO` 同序但用中文词）。
      **同态流转**（`REVIEWING→REVIEWING` 既可能是打回前序审核节点、也可能是交棒下一审核节点）
      四个状态字段完全相同，只有这个动作词能把「到底发生了什么」说清。
    - 评论事件：``- 2026-10-26 02:41:12 #12345 评论（李哥）：备注内容``
    - 创建事件：``- 2026-10-26 02:44:03 #12345 创建为 TODO（系统）``

    `event_id` 放在时间戳之后：该事件自己的 `gt_agent_task_event.id`，与
    `get_task_detail` / `list_task_events` 时间线里同一条事件的 id 一致，Agent 可直接拿它调
    `get_task_event` 取完整原文（不必先 `get_task_detail` 反查 id）。必填：通知里每条事件行
    都要有 id，不给「不传就没有」的静默退化。

    `action_type` 省略（v3 之前的历史事件该列为 NULL）时**只按状态推导**；带
    `action_type` 但状态本身已自明（异态流转）时也带上动作词——
    同一种事件只有一种行文，不按「这次是同态还是异态」切换格式。
    内容先压成单行（换行 / 连续空白折叠为一个空格），再按 ``EVENT_CONTENT_MAX_CHARS``
    截断；内容为空时不追加冒号与正文。

    `attachments` 非空时在事件行**下面**逐条追加附件提示行（格式复用
    `_format_attachment_line`，与聊天附件同款）。附件行不受 500 字截断影响 ——
    截断只作用 `content`，纯附件评论（正文为空）也必须让 Agent 看到带了什么材料。
    """
    from_text = _status_text(from_status)
    to_text = _status_text(to_status)
    word = _task_event_action_word(action_type)
    if to_text is None:
        action = "评论"
    elif from_text is None:
        action = f"创建为 {to_text}"
    elif word:
        action = f"{word} {from_text}→{to_text}"
    else:
        action = f"{from_text}→{to_text}"

    return render_prompt(
        "task_event_line.j2",
        event_id=event_id,
        time_text=format_time(created_at),
        action=action,
        actor_name=actor_name,
        body=format_task_event_content(content),
        # 附件行整块在这里拼好（模板 `trim_blocks=True` 会吃掉块标签后的换行，
        # 在模板里排换行排不准）；无附件时是空串，事件行与改动前逐字一致。
        attachment_block="".join(
            "\n" + _format_attachment_line(item) for item in (attachments or [])
        ),
    )


def build_task_turn_prompt(
    task_id: int,
    title: str,
    description: str,
    status_value: str,
    *,
    current_stage: int = 0,
    total_stages: int = 0,
    stage_label: str = "",
    node_type: str | None = None,
    prev_stages: list[dict] | None = None,
    can_cancel: bool = False,
    latest_event: str | list[str] | None = None,
    job_id: int | None = None,
    task_attachments: list[dict] | None = None,
) -> str:
    """构建协作任务（TODO_TASK）turn 的用户提示文本（单棒接力口径，单一模板）。

    执行棒与审核棒共用 `task_turn.j2`：正向完成一律 `action="advance"`，
    「交棒 / 结单」只体现在文案上（`is_last_stage`）；是否出现打回指引只看
    `current_stage > 0`（首棒无前序节点可打回）。不再有 `has_reviewer` 分支——
    多段执行链的 `reviewer_id` 本来就是 `None`，按它分支会误导首棒直接结单。

    `status_value` 为 `DONE` / `CANCELLED` 时渲染终态通知专用文案
    （「你创建的协作任务已完成 / 已取消，特此通知」+ 最近事件 + 只读指引），
    不出现 `advance` / `reject` / `hold` / `cancel` 等流转指引——终态任务再调
    `update_task` 只会撞 `task_already_terminal`。

    Args:
        task_id: 协作任务 ID。注入通知是为了让 Agent 直接调用 `update_task` /
            `get_task_detail`，不必先 `list_tasks` 反查自己的任务。
        current_stage: 当前棒次（0 起）。由调用方从 `agent_task.current_stage` 取。
        total_stages: 节点链总长。**0 = 未知**（节点链没读到）：此时不判断「是否最后一棒」，
            文案改成中性说法——`advance` 本身就知道该交棒还是结单，通知不该替它猜。
        stage_label: 当前节点的展示名（节点 `name`，空则整行不渲染）。
        node_type: `"EXECUTION"` / `"REVIEW"`，只用于「执行 / 审核」与收尾措辞。
        prev_stages: 前序节点简表 `[{"index", "owner_name", "node_label"}]`，空则不渲染。
        can_cancel: 收件人是否有权取消。判据在 `taskService.can_cancel`（认领后仅当前
            持棒人、认领前仅创建人），调用方 await 后传入——不给必然被拒的指令。
        latest_event: 最近事件文本（单条或列表）。传 None 或空时整段不出现「最近事件」。
        task_attachments: 任务自身挂的附件元信息列表；非空时在描述后渲染附件清单
            （格式复用 `_format_attachment_line`）并提示可用 `download_resource` 读取。
            终态分支（`DONE`/`CANCELLED`）不渲染它 —— 那时只关心最近事件带了什么。
    """
    if isinstance(latest_event, str):
        events = [latest_event.strip()] if latest_event.strip() else []
    elif isinstance(latest_event, list):
        events = [e.strip() for e in latest_event if e and e.strip()]
    else:
        events = []

    stage_index = max(0, int(current_stage or 0))
    stage_total = int(total_stages or 0)
    # `total_stages == 0` 表示节点链未知：判断不了「是否最后一棒」，交给模板走中性文案。
    is_last_stage = None if stage_total <= 0 else stage_index >= stage_total - 1

    return render_prompt(
        "task_turn.j2",
        task_id=task_id,
        title=title,
        description=description,
        status_value=status_value,
        current_stage=stage_index,
        total_stages=stage_total,
        stage_label=stage_label,
        node_type=node_type,
        node_label="审核" if node_type == "REVIEW" else "执行",
        prev_stages=prev_stages or [],
        is_last_stage=is_last_stage,
        can_cancel=can_cancel,
        events=events,
        max_chars=EVENT_CONTENT_MAX_CHARS,
        job_id=job_id,
        task_attachment_lines=[
            _format_attachment_line(item) for item in (task_attachments or [])
        ],
    )


# ─── 5. 上下文压缩 Prompt ──────────────────────────────────


def build_compact_instruction(max_tokens: int) -> str:
    return render_prompt("compact.j2", max_tokens=max_tokens)


def build_compact_resume_prompt(summary: str) -> str:
    return render_prompt("compact_resume.j2", summary=summary.strip())


# ─── 6. System Prompt 组装 ─────────────────────────────────


async def _build_dept_context(team_id: int, agent_name: str, agent_id: int | None = None) -> list[dict] | str:
    """获取 Agent 所在部门结构。未 mock 时返回结构化字典列表，由模板用 to_yaml 序列化。"""
    if agent_id is None:
        gt_agent = await gtAgentManager.get_agent(team_id, agent_name)
        assert gt_agent is not None, f"agent not found: team_id={team_id}, agent_name={agent_name}"
        agent_id = gt_agent.id

    agent_depts = await deptService.get_agent_depts(team_id, agent_id)
    if not agent_depts:
        return []

    gt_agents = await gtAgentManager.get_team_all_agents(team_id)
    agent_names = {m.id: m.name for m in gt_agents}

    entries = []
    for dept, path in agent_depts:
        is_manager = dept.manager_id == agent_id
        entry: dict = {
            "部门": path,
            "你在部门中的角色": "主管" if is_manager else "成员",
        }
        if dept.responsibility:
            entry["部门职责"] = dept.responsibility
        if not is_manager and dept.manager_id in agent_names:
            entry["本部门主管"] = f"{agent_names[dept.manager_id]}（ID：{dept.manager_id}）"
        others = [agent_names[mid] for mid in dept.agent_ids if mid in agent_names and mid != agent_id]
        if others:
            entry["部门中其他成员"] = others
        entries.append(entry)
    return entries


async def build_agent_system_prompt(
    team_id: int,
    agent_id: int,
    agent_name: str,
    agent_display_name: str,
    template_name: str,
    template_display_name: str,
    template_soul: str,
    workdir: str,
    shared_workdir: str | None = None,
    is_root_leader: bool = False,
    allow_skills: list[str] | None = None,
    base_prompt_tmpl: str | None = None,
    identity_prompt_tmpl: str | None = None,
    system_prompt_tmpl: str | None = None,
) -> str:
    """构建 Agent 系统级提示词（System Prompt）。

    纯数据装配层：拉取部门组织数据与已授权技能，统一委托给 system_prompt.j2 模板渲染。
    """
    dept_entries: list[dict] = []
    dept_context: str = ""
    if team_id > 0:
        try:
            res = await _build_dept_context(team_id, agent_name, agent_id=agent_id)
        except TypeError:
            res = await _build_dept_context(team_id, agent_name)

        if isinstance(res, list):
            dept_entries = res
        elif isinstance(res, str):
            dept_context = res

    skills_to_show = []
    if allow_skills is None:
        skills_to_show = skillService.get_all_skills()
    elif allow_skills:
        skills_to_show = [skillService.get_skill(name) for name in allow_skills]
        skills_to_show = [s for s in skills_to_show if s is not None]

    # 兼容测试传入的自定义模板（未传入时完全由模板原生渲染）
    custom_identity = ""
    if identity_prompt_tmpl:
        custom_identity = identity_prompt_tmpl.format(
            agent_id=agent_id,
            agent_name=agent_display_name,
            template_name=template_display_name,
            dept_context=dept_context,
            template_soul=template_soul,
        ).strip()

    custom_base_prompt = ""
    if base_prompt_tmpl and base_prompt_tmpl.strip():
        custom_base_prompt = base_prompt_tmpl.strip()

    is_leader = is_root_leader or any(entry.get("你在部门中的角色") == "主管" for entry in dept_entries)

    # 星标记忆快照：只有真正归属某个团队/Agent 时才拉（`team_id > 0 and agent_id > 0`），
    # 否则（如系统级 / 测试构造）保持不注入，模板里 `starred_memories` 为空即整段不渲染。
    starred_memories: list = []
    if team_id > 0 and agent_id > 0:
        try:
            import service.memoryService as memoryService

            starred_memories = await memoryService.get_starred_memories(team_id, agent_id)
        except Exception:
            # 记忆是增强能力：读失败不能拖垮整个 Agent 启动（Agent 起不来比少一段提示词严重得多）。
            logger.warning(
                "拉取星标记忆失败，本次不注入记忆快照: team_id=%d, agent_id=%d",
                team_id, agent_id, exc_info=True,
            )
            starred_memories = []

    return render_prompt(
        "system_prompt.j2",
        base_prompt=custom_base_prompt,
        identity_prompt=custom_identity,
        language=configUtil.get_language(),
        # 运行时实测的运行平台 / 时区（不是配置项）；取值不抛异常。
        system_info=sysInfoUtil.get_system_info(),
        agent_id=agent_id,
        agent_name=agent_display_name,
        template_name=template_display_name,
        dept_entries=dept_entries,
        dept_context=dept_context,
        template_soul=template_soul,
        workdir=workdir,
        shared_workdir=shared_workdir,
        is_leader=is_leader,
        is_root_leader=is_root_leader,
        skills=skills_to_show,
        starred_memories=starred_memories,
    )
