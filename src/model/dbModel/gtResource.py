"""团队资源元数据（表 `resources`）。

物理文件保存在磁盘 `RESOURCES_ROOT/team_<id>/...`，数据库仅存元数据与相对路径 `storage_rel_path`（不对外序列化）。
"""

from __future__ import annotations

import peewee

from .base import DbModelBase


class GtResource(DbModelBase):
    """一条团队资源记录（元数据）。"""

    team_id:          int = peewee.IntegerField()
    creator_id:       int = peewee.IntegerField()
    resource_path:    str = peewee.TextField()
    mime_type:        str = peewee.TextField()
    size_bytes:       int = peewee.BigIntegerField()
    sha256:           str = peewee.TextField()
    description:      str = peewee.TextField(default="")
    storage_rel_path: str = peewee.TextField()

    #: `storage_rel_path` 是实现细节，不进对外 JSON（服务层直接复用本模型的序列化）。
    JSON_EXCLUDE = ["storage_rel_path"]

    def to_json(self) -> dict:
        """序列化时排除 `JSON_EXCLUDE` 字段（`model_to_dict` 的 `exclude` 不匹配字符串字段名）。"""
        payload = super().to_json()
        for name in self.JSON_EXCLUDE:
            payload.pop(name, None)
        return payload

    class Meta:
        table_name = "resources"
        indexes = (
            (("team_id", "resource_path"), False),
            (("team_id", "mime_type"), False),
            (("team_id", "creator_id"), False),
        )
