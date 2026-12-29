from __future__ import annotations

import peewee

from constants import TaskPriority, TaskStatus

from .base import DbModelBase, EnumField, JsonField, ResourceIdListField, ResourceIdListMixin


class GtAgentTask(ResourceIdListMixin, DbModelBase):
    """协作任务记录（Agent 间结构化任务管理）。"""

    team_id:      int            = peewee.IntegerField()
    title:        str            = peewee.TextField()
    description:  str            = peewee.TextField(default='')
    assignee_id:  int            = peewee.IntegerField()
    creator_id:   int            = peewee.IntegerField()
    reviewer_id:  int | None     = peewee.IntegerField(null=True)
    status:       TaskStatus     = EnumField(TaskStatus, default=TaskStatus.TODO)
    priority:     TaskPriority   = EnumField(TaskPriority, default=TaskPriority.NORMAL)
    parent_id:    int | None     = peewee.IntegerField(null=True)
    depends_on:   list[int]      = JsonField(default=list)   # 依赖的 task_id 列表
    room_id:      int | None     = peewee.IntegerField(null=True)
    folder_id:    int | None     = peewee.IntegerField(null=True)   # 所属任务目录（task_folders.id）；NULL 表示未归类
    # 任务附件：`resources.id` 的 JSON 整数数组（纯引用、不做快照）；NULL = 无附件（读侧统一成 []）
    resource_ids: list[int] | None = ResourceIdListField(null=True)

    # 单棒接力游标（真值在 agent_task_stages，此处为列表索引快照）
    current_stage:    int        = peewee.IntegerField(default=0)
    current_owner_id: int | None = peewee.IntegerField(null=True)

    def to_json(self) -> dict:
        """序列化：`resource_ids` 恒为数组（无附件 / NULL 一律返回 `[]`）。"""
        payload = super().to_json()
        resource_ids = payload.get("resource_ids")
        payload["resource_ids"] = resource_ids if isinstance(resource_ids, list) else []
        return payload

    class Meta:
        table_name = "agent_tasks"
        indexes = (
            (("team_id", "status"), False),
            (("team_id", "assignee_id"), False),
            (("team_id", "current_owner_id", "status"), False),
            (("team_id", "folder_id"), False),
        )
