from __future__ import annotations

import peewee

from .base import DbModelBase


class GtTaskFolder(DbModelBase):
    """任务文件夹（任务视图的目录树，#557）。

    目录以 **Team** 为隔离边界：同团队内构成森林，`parent_id IS NULL` 为根级目录。
    一个任务最多归属一个目录（`GtAgentTask.folder_id`），不归属即「未归类」。

    约束都在 Service 层（`taskFolderService`）而非 DB 层，原因见迁移 `0030` 的注释：
    本库不使用 SQLite 外键，且「移动后子树不超深」「防成环」这类校验必须能读到整棵子树。
    - 最大深度 4 层（根级记为第 1 层）；
    - 同一父目录下名称不可重复（不同父目录下允许同名）；
    - 不允许把目录移入自身或其后代。
    """

    team_id:   int        = peewee.IntegerField()
    name:      str        = peewee.TextField()
    parent_id: int | None = peewee.IntegerField(null=True)

    class Meta:
        table_name = "task_folders"
        indexes = (
            # 目录树读取：按团队一次取全（前端本地构树）+ 按父目录取子目录。
            (("team_id", "parent_id"), False),
        )
