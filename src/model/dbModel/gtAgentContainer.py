from __future__ import annotations

import peewee

from .base import DbModelBase


class GtAgentContainer(DbModelBase):
    """Agent 自建容器记录（仅记录 `create_container` 创建的容器）。

    - `container_id`：Docker 12 位短 ID；创建时先插入 NULL 占位配额与名称，创建成功后再回填。
    - `deleted`：软删除标记（1=已删除），不物理删除行。
    """

    agent_id:       int          = peewee.IntegerField()
    container_id:   str | None   = peewee.CharField(null=True)
    container_name: str          = peewee.CharField()
    image:          str          = peewee.CharField()
    note:           str | None   = peewee.TextField(null=True)  # 创建时写入的只读说明；NULL 表示未填写
    deleted:        int          = peewee.IntegerField(default=0)

    class Meta:
        table_name = "agent_containers"
        indexes = (
            (("agent_id", "deleted"), False),
        )
