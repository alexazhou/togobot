from __future__ import annotations

import peewee

from .base import DbModelBase


class GtTaskFolder(DbModelBase):
    """任务文件夹（同团队内构成目录树，`parent_id IS NULL` 为根目录）。

    层级深度（最多 4 层）、同级重名及防成环约束由 `taskFolderService` 校验。
    """

    team_id:   int        = peewee.IntegerField()
    name:      str        = peewee.TextField()
    parent_id: int | None = peewee.IntegerField(null=True)

    class Meta:
        table_name = "task_folders"
        indexes = (
            (("team_id", "parent_id"), False),
        )
