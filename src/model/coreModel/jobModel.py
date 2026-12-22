"""调度任务（Job）结构化载荷与结果模型。

供 `agentTurnRunner` / `tools.finish_job` 组装结构化业务数据并交由 `agentService.promptBuilder` 渲染文案。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any

from constants import ScheduleJobStatus, ScheduleJobType


@dataclass
class ScheduleJobData:
    """`schedule_jobs.job_data` JSON 载荷的结构化模型（由 `JsonFieldWithClass` 自动序列化）。"""

    room_id: int | None = None
    agent_task_id: int | None = None
    task_event_id: int | None = None

    def merge(self, other: ScheduleJobData | None) -> ScheduleJobData:
        if other is None:
            return self
        return ScheduleJobData(
            room_id=other.room_id if other.room_id is not None else self.room_id,
            agent_task_id=other.agent_task_id if other.agent_task_id is not None else self.agent_task_id,
            task_event_id=other.task_event_id if other.task_event_id is not None else self.task_event_id,
        )

    def to_json(self) -> dict[str, int]:
        return {k: v for k, v in self.__dict__.items() if v is not None}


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
    created_at: datetime | None = None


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
    woken_unread: bool = False
