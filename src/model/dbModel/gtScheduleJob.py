from __future__ import annotations

import peewee

from constants import ScheduleJobStatus, ScheduleJobType
from model.coreModel.jobModel import ScheduleJobData

from .base import DbModelBase, EnumField, JsonFieldWithClass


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
