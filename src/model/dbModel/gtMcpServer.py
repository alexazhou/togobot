"""全局 MCP server 注册表条目（表 `mcp_servers`，`name` 全局唯一）。

`config` 明文存储；对外展示（`to_json()`、摘要与日志）在输出前统一脱敏。
"""
from __future__ import annotations

import re

import peewee

from .base import DbModelBase, JsonField

#: 疑似内嵌凭证的长 token 模式（连续 >= 32 位）
_LONG_TOKEN_RE = re.compile(r"[A-Za-z0-9_\-]{32,}")

#: 凭证值展示时保留的识别前缀上限
_CREDENTIAL_VISIBLE_PREFIX = 8


def mask_target(target: str) -> str:
    """target 的展示形态：`?` 之后的整段、以及长 token 段替换为 `***`。

    URL query 是最常见的内嵌凭证位（`?api_key=…`），整段打码不做例外枚举——
    例外清单永远追不全新形态。
    """
    text = str(target or "")
    head, _, _query = text.partition("?")
    masked = _LONG_TOKEN_RE.sub("***", head)
    if _query:
        masked = f"{masked}?***"
    return masked


def mask_config_value(value: str) -> str:
    """单个凭证值的展示形态：保留识别前缀（上限 8 字符）+ `***`；短值整段打码。"""
    text = str(value or "")
    if not text:
        return "***"
    token = re.split(r"[\s:]", text, maxsplit=1)[0]
    prefix = token[:_CREDENTIAL_VISIBLE_PREFIX]
    if len(text) <= len(prefix):
        return "***"
    return f"{prefix}***"


def mask_config_for_display(config: dict) -> dict:
    """两层凭证结构的展示形态：逐值过 `mask_config_value`，空凭证统一 `{}`。"""
    if not config:
        return {}
    masked: dict[str, dict[str, str]] = {}
    for layer in ("headers", "env"):
        values = config.get(layer)
        if isinstance(values, dict) and values:
            masked[layer] = {str(k): mask_config_value(v) for k, v in values.items()}
    return masked


class GtMcpServer(DbModelBase):
    name:        str   = peewee.CharField()                # 全局唯一
    kind:        str        = peewee.CharField(default="mcp")   # mcp/openapi/graphql
    protocol:    str | None = peewee.CharField(null=True)       # stdio/sse/streamable_http（仅 kind=mcp 有效）
    target:      str   = peewee.TextField()
    note:        str   = peewee.TextField(default="")
    config: dict  = JsonField(default=dict)             # {"headers": {...}, "env": {...}}（明文存储）
    enable:      int   = peewee.IntegerField(default=1)    # 1=启用；0=禁用
    created_by:  int   = peewee.IntegerField(default=0)    # 登记的 agent_id（仅审计）

    class Meta:
        table_name = "mcp_servers"
        indexes = ((("name",), True),)

    def to_json(self) -> dict:
        """脱敏序列化：任何拿到模型对象转 JSON 的路径都不泄**完整**值（保留前缀掩码）。"""
        data = super().to_json()
        data["target_masked"] = mask_target(str(data.get("target") or ""))
        data.pop("target", None)
        data["config"] = mask_config_for_display(data.get("config") or {})
        return data


__all__ = [
    "GtMcpServer",
    "mask_target",
    "mask_config_for_display",
    "mask_config_value",
]
