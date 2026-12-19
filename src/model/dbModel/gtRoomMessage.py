from __future__ import annotations

import logging
from datetime import datetime

import peewee

from .base import DbModelBase, JsonField

logger = logging.getLogger(__name__)


class AttachmentListField(JsonField):
    """`attachments` 列的读边界：仅放行 dict 元素，过滤脏数据，NULL 原样返回 None。"""

    def python_value(self, value):
        data = super().python_value(value)
        if data is None:
            return None
        if not isinstance(data, list):
            return []
        return [item for item in data if isinstance(item, dict)]


class GtRoomMessage(DbModelBase):
    room_id: int = peewee.IntegerField(null=False)
    sender_id: int = peewee.IntegerField(null=True)
    content: str = peewee.TextField(null=False)
    send_time: datetime = peewee.DateTimeField(null=False)
    insert_immediately: bool = peewee.BooleanField(null=False, default=False)
    seq: int | None = peewee.IntegerField(null=True, default=None)  # 房间内显示顺序；插队消息注入前为 NULL
    attachments: list[dict] | None = AttachmentListField(null=True)  # 附件元信息 [{resource_id, filename, mime_type}]；NULL 表示无附件

    # 非数据库字段，不持久化；由业务代码在创建或恢复消息时手动赋值
    sender_display_name: str = ""

    def to_json(self) -> dict:
        """序列化：`attachments` 恒为数组（无附件 / NULL 一律返回 `[]`）。"""
        payload = super().to_json()
        attachments = self.attachments
        payload["attachments"] = attachments if isinstance(attachments, list) else []
        return payload

    class Meta:
        table_name = "room_messages"
        indexes = (
            (("room_id", "seq", "id"), False),
        )
