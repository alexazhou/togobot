"""调度任务（Job）结构化载荷与结果模型。

供 `agentTurnRunner` / `tools.finish_job` 组装结构化业务数据并交由 `agentService.promptBuilder` 渲染文案。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any

from constants import ScheduleJobStatus, ScheduleJobType


class ClaimedJobKind(str, Enum):
    ROOM_MESSAGES = "room_messages"
    ROOM_EMPTY = "room_empty"
    TASK_DETAIL = "task_detail"


@dataclass
class TaskEventSnapshot:
    actor_name: str
    from_status: Any
    to_status: Any
    content: str
    # 该事件自己的 event id（`gt_agent_task_event.id`）：注入通知的事件行在时间戳之后带上
    # `#<id>`，Agent 可直接拿它调 `get_task_event` 取完整原文，不必先 `get_task_detail` 反查。
    event_id: int
    created_at: datetime | None = None
    # 动作类型（`TaskEventAction` 或字符串）。**同态流转**（如
    # `REVIEWING→REVIEWING` 的打回 vs 交棒）只有它能把四个状态字段区分开；
    # 历史事件该列为 NULL ⇒ None，由渲染层回退到状态推导。
    action_type: Any = None
    # 本条事件携带的附件元信息（由 `taskService` 批量解析好，含资源被删后的
    # `missing: True` 降级项）。渲染层用它补出附件提示行。
    attachments: list[dict] = field(default_factory=list)


@dataclass
class ClaimedJob:
    job_id: int
    job_type: str
    kind: ClaimedJobKind
    # 房间消息载荷
    room_id: int | None = None
    room_name: str = ""
    messages: list[Any] = field(default_factory=list)
    agent_id: int | None = None
    # 协作任务载荷
    agent_task_id: int | None = None
    task_title: str = ""
    task_description: str = ""
    task_status_value: str = ""
    stage_context: dict = field(default_factory=dict)
    can_cancel: bool = False
    latest_event: TaskEventSnapshot | None = None
    # 任务自身挂的附件（`agent_tasks.resource_ids` 解析后的元信息列表）：
    # 唤醒通知里让 Agent 直接看到「这张单带着哪些材料、可用 download_resource 读取」。
    task_attachments: list[dict] = field(default_factory=list)


class FinishJobReason(str, Enum):
    OK = "ok"
    NOT_FOUND = "not_found"
    NOT_OWNER = "not_owner"
    INVALID_STATUS = "invalid_status"
    TASK_STILL_HOLDING = "task_still_holding"
    ROOM_SPOKEN_WITH_CONFIRM = "room_spoken_with_confirm"
    ROOM_NOT_SPOKEN = "room_not_spoken"
    CAS_CONFLICT = "cas_conflict"


@dataclass
class FinishJobResult:
    ok: bool
    reason: FinishJobReason
    job_id: int
    job_type: ScheduleJobType | None = None
    job_status: ScheduleJobStatus | None = None
    job_error_message: str | None = None
    current_status_name: str | None = None
    task_id: int | None = None
    task_title: str = ""
    task_status_value: str = ""
    task_current_stage: int = 0
    can_cancel: bool = False
    room_id: int | None = None
    room_name: str = ""
