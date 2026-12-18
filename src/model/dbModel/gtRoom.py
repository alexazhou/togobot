from __future__ import annotations

import peewee

from .base import DbModelBase, EnumField, JsonField
from constants import RoomType


class GtRoom(DbModelBase):
    team_id: int = peewee.IntegerField()
    name: str = peewee.CharField()
    type: RoomType = EnumField(RoomType, null=False)
    initial_topic: str = peewee.CharField(null=True)
    max_rounds: int | None = peewee.IntegerField(null=True, default=None, column_name='max_turns')  # 最大轮次；NULL 表示使用当前默认值；<=0 表示不限轮次；>0 表示最多进行 N 轮
    agent_ids: list[int] = JsonField(default=list)
    agent_read_index: dict[str, int] = JsonField(null=True)
    speaker_index: int | None = peewee.IntegerField(null=True, column_name='turn_pos')  # 当前发言位索引，重启后恢复；NULL 表示房间处于 IDLE
    biz_id: str | None = peewee.CharField(null=True)  # 业务标识，如 "DEPT:123"
    tags: list[str] = JsonField(default=list)  # 标签列表
    i18n: dict = JsonField(default=dict)  # 多语言数据，含 display_name/initial_topic
    # 置顶（#465，单列口径见 #472）：`pin_order` 是**唯一**的置顶真相源。
    # `NULL` = 未置顶；非 NULL = 已置顶，值即「置顶段内的位置」（0-based、升序即显示顺序）。
    # 原方案的 `pinned_at` 因与它重复（段内顺序一旦可手工调整，置顶时间就不再决定顺序）已删除。
    # 允许 NULL：存量行天然是「未置顶」，不需要回填。
    pin_order: int | None = peewee.IntegerField(null=True, default=None)

    # 房间「不显示」(hide，#633)：`True` = 已隐藏（会话列表不显示）、`False` = 显示中。
    # 只在两处被改写：Operator 的 `hide.json`（`roomService.set_room_hidden`）与新消息落库
    # 后的自动清除（`chatRoom._append_message` → `clear_room_hidden_on_new_message`）。
    # `save_room` 的字段白名单**不含**它 ⇒ 房间更新 / 置顶 / 团队重载都不会顺手把它冲掉。
    # `NOT NULL DEFAULT 0`（迁移 0032）：存量行天然是「显示中」，不需要回填。
    hidden: bool = peewee.BooleanField(null=False, default=False)

    # API 响应时排除的字段（内部状态和时间戳）
    JSON_EXCLUDE = ["created_at", "updated_at", "agent_read_index", "speaker_index"]

    class Meta:
        table_name = "rooms"
        indexes = (
            (('team_id', 'name'), True),
        )


__all__ = ["GtRoom"]
