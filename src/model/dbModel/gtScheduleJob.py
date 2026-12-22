from __future__ import annotations

from dataclasses import dataclass

import peewee

from constants import ScheduleJobStatus, ScheduleJobType

from .base import DbModelBase, EnumField, JsonFieldWithClass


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


class GtScheduleJob(DbModelBase):
    """Agent 调度任务记录（scheduler 投递的一次执行单元）。"""
    agent_id: int = peewee.IntegerField()
    job_type: ScheduleJobType = EnumField(ScheduleJobType, default=ScheduleJobType.ROOM_MESSAGE)
    ref_id: int | None = peewee.IntegerField(null=True)
    job_data: ScheduleJobData = JsonFieldWithClass(ScheduleJobData, default=ScheduleJobData)
    status: ScheduleJobStatus = EnumField(ScheduleJobStatus, default=ScheduleJobStatus.PENDING)
    error_message: str | None = peewee.TextField(null=True)

    class Meta:
        table_name = "schedule_jobs"
        indexes = (
            (("agent_id", "status"), False),
            (("agent_id", "job_type", "ref_id"), False),
            (("job_type", "ref_id"), False),
        )
