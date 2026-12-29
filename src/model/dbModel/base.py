from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime
import json
import logging
from typing import Any, AsyncIterator, Generic, List, TypeVar, cast, get_origin

import peewee
import peewee_async
from pydantic import BaseModel
from playhouse.shortcuts import model_to_dict
from constants import EnhanceEnum
from model.dbModel.auto_timestamp_mixin import AutoTimestampMixin
from util import jsonUtil

TJson = TypeVar("TJson")
TEnum = TypeVar("TEnum", bound="EnhanceEnum")
TClassJson = TypeVar("TClassJson")
TPydanticModel = TypeVar("TPydanticModel", bound=BaseModel)

_database_proxy: peewee.DatabaseProxy = peewee.DatabaseProxy()
logger = logging.getLogger(__name__)


def bind_database(database: peewee.Database) -> None:
    _database_proxy.initialize(database)


def unbind_database() -> None:
    """解除 peewee DatabaseProxy 的绑定（peewee 未提供官方 unbind）。

    用于服务停机 / 启动失败回滚，避免 proxy 残留指向已 close 的库（「悬空绑定」）。
    仅解除绑定，不销毁传入的 database 对象。
    """
    _database_proxy.initialize(None)


def database_bound() -> bool:
    """代理是否已绑库（未绑时任何查询都会抛「Cannot use uninitialized Proxy.」）。

    注册表不可用（未绑库）时，依赖代理的增量解析（如 `mcp_call` 别名解析）应跳过并按未命中透传。
    """
    return _database_proxy.obj is not None


@asynccontextmanager
async def atomic() -> AsyncIterator[None]:
    """跨表写操作的公共事务边界（所有模型共用同一个 `_database_proxy`）。

    把需要在同一事务内提交的多条写入包进来：

        async with atomic():
            await task.aio_save(only=[GtAgentTask.status])
            await event.aio_save(force_insert=True)

    事务**提交后**再做副作用（如 publish 消息总线事件）——回滚时副作用不应发生。
    """
    async with _database_proxy.aio_atomic():
        yield


class JsonField(peewee.TextField, Generic[TJson]):
    """将 JSON 值（dict/list 等）与 TEXT(JSON) 自动互转。"""

    def db_value(self, value: TJson | None) -> str | None:
        if value is None:
            return None
        return json.dumps(value, ensure_ascii=False, sort_keys=True)

    def python_value(self, value) -> TJson | None:
        if value is None:
            return None
        if isinstance(value, (dict, list)):
            return cast(TJson, value)
        try:
            return cast(TJson, json.loads(value))
        except (TypeError, ValueError) as exc:
            field_name = getattr(self, "name", None) or "<unknown>"
            logger.warning("JsonField parse failed for field '%s', returning None: value=%r, error=%s", field_name, value, exc)
            return None


class ResourceIdListField(JsonField):
    """`resource_ids` 列的读写边界：只保留正整数、去重保序；`NULL` 归一成 `[]`。

    `NULL ≡ []`（任务与事件附件设计 D1）：**DB 里「无附件」仍落 `NULL`**
    （`db_value(None)` / `db_value([])` 都写 NULL），但**读出来的值恒是 `[]`**。

    为什么读侧不返回 `None`：任务的对外回复有 7 处直接走
    `model_to_dict(task, recurse=False)`（`get_task` / `list_tasks` /
    `update_task` 各动作回执），不经过 `to_json()`。若这里把 NULL 原样返回，
    这些出口会出 `resource_ids: null`，与 WS 推送的 `[]` 不一致。
    在读边界统一归一，一处改动覆盖全部出口。

    属性访问（`task.resource_ids`，`model_to_dict` 走的就是它）也归一 ——
    只在 `python_value` 里归一的话，「内存里刚 new 出来、字段还没落库」的对象
    （属性是 `None`）仍会漏出 `null`，同一份数据两条路径两种答案。
    """

    def db_value(self, value):
        if value is None or value == []:
            return None
        return super().db_value(value)

    def python_value(self, value):
        data = super().python_value(value)
        if data is None:
            return []
        if not isinstance(data, list):
            return []
        result: list[int] = []
        for item in data:
            # `bool` 是 `int` 的子类：`True` 不能当资源 id 混进来
            if isinstance(item, bool) or not isinstance(item, int) or item <= 0:
                continue
            if item not in result:
                result.append(item)
        return result


class _ResourceIdListAccessor(peewee.FieldAccessor):
    """`resource_ids` 的属性访问边界：非列表（含内存对象上的 `None`）一律读成 `[]`。

    peewee 的写路径读 `instance.__data__`（不经 accessor），所以这层只影响读 ——
    落库仍由 `db_value` 决定（`None` / `[]` 都写 NULL）。
    """

    def __get__(self, instance, instance_type=None):
        if instance is None:
            return self.field
        value = instance.__data__.get(self.name)
        return value if isinstance(value, list) else []


ResourceIdListField.accessor_class = _ResourceIdListAccessor


class ResourceIdListMixin:
    """带 `resource_ids` 列的模型共用的构造期归一。

    为什么还要这一层：`model_to_dict`（`get_task` / `list_tasks` / `update_task` 回执
    等 7 处出口）读的是 `__data__`，**绕过字段的 accessor**。内存里刚 new 出来、
    字段尚未落库的对象若属性是 `None`，这些出口就会漏出 `null`。
    构造后立刻把非列表收成 `[]`，内存态与 DB 回读态（`python_value` 归一）保持一致。
    """

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        if not isinstance(self.__data__.get("resource_ids"), list):
            self.__data__["resource_ids"] = []


class JsonFieldWithClass(peewee.TextField, Generic[TClassJson]):
    """将自定义类对象与 TEXT(JSON) 自动互转。"""

    def __init__(
        self,
        json_cls: type[TClassJson],
        json_config: dict[jsonUtil.JSONConfig, Any] | None = None,
        *args,
        **kwargs,
    ):
        self.json_cls = json_cls
        self.json_config = json_config
        super().__init__(*args, **kwargs)

    def db_value(self, value: TClassJson | None) -> str | None:
        if value is None:
            return None
        return jsonUtil.json_dump(value, config=self.json_config)

    def python_value(self, value) -> TClassJson | None:
        if value is None:
            return None
        check_type = get_origin(self.json_cls) or self.json_cls
        if isinstance(value, check_type):
            return value
        else:
            try:
                if isinstance(value, str):
                    return cast(TClassJson, jsonUtil.json_load(value, self.json_cls, config=self.json_config))
                return cast(TClassJson, jsonUtil.json_data_to_object(value, self.json_cls, config=self.json_config))
            except Exception as exc:
                field_name = getattr(self, "name", None) or "<unknown>"
                logger.warning("JsonFieldWithClass parse failed for field '%s', returning None: value=%r, error=%s", field_name, value, exc)
                return None


class PydanticJsonField(peewee.TextField, Generic[TPydanticModel]):
    """将 Pydantic BaseModel 与 TEXT(JSON) 自动互转。"""

    def __init__(self, model_cls: type[TPydanticModel], *args, **kwargs):
        self.model_cls = model_cls
        super().__init__(*args, **kwargs)

    def db_value(self, value: TPydanticModel | dict[str, Any] | None) -> str | None:
        if value is None:
            return None
        if isinstance(value, self.model_cls):
            return value.model_dump_json(exclude_none=True)
        validated = self.model_cls.model_validate(value)
        return validated.model_dump_json(exclude_none=True)

    def python_value(self, value) -> TPydanticModel | None:
        if value is None:
            return None
        if isinstance(value, self.model_cls):
            return value
        try:
            if isinstance(value, str):
                return self.model_cls.model_validate_json(value)
            return self.model_cls.model_validate(value)
        except Exception as exc:
            field_name = getattr(self, "name", None) or "<unknown>"
            logger.warning("PydanticJsonField parse failed for field '%s', returning None: value=%r, error=%s", field_name, value, exc)
            return None


class EnumField(peewee.CharField, Generic[TEnum]):
    """枚举字段，用于在数据库中存储 EnhanceEnum 的 name。

    用法与 JsonField 一致，通过构造时传入枚举类来绑定类型：
        EnumField(EmployStatus, default=EmployStatus.ON_BOARD)
    """

    def __init__(self, enum_cls: type[TEnum], *args, **kwargs):
        self.enum = enum_cls
        super(EnumField, self).__init__(*args, **kwargs)

    def db_value(self, value: TEnum | None) -> str | None:
        if value is None:
            return None
        return value.name

    def python_value(self, value) -> TEnum | None:
        if value is None or value == "":
            return None
        return cast(TEnum, getattr(self.enum, value))


class EnumListField(JsonField[list[TEnum]], Generic[TEnum]):
    """枚举列表字段，用 JSON 数组存储枚举 name，读取时恢复为枚举对象列表。"""

    def __init__(self, enum_cls: type[TEnum], *args, **kwargs):
        self.enum = enum_cls
        super().__init__(*args, **kwargs)

    def db_value(self, value: list[TEnum] | list[str] | None) -> str | None:
        if value is None:
            return None

        names: list[str] = []
        for item in value:
            enum_value = self.enum.value_of(item)
            if enum_value is None:
                raise ValueError(f"invalid enum list item for {self.enum.__name__}: {item!r}")
            names.append(enum_value.name)

        return super().db_value(names)

    def python_value(self, value) -> list[TEnum] | None:
        raw_items = super().python_value(value)
        if raw_items is None:
            return None

        enum_items: list[TEnum] = []
        for item in raw_items:
            enum_value = self.enum.value_of(item)
            if enum_value is None:
                raise ValueError(f"invalid enum list item for {self.enum.__name__}: {item!r}")
            enum_items.append(cast(TEnum, enum_value))

        return enum_items


class DbModelBase(AutoTimestampMixin, peewee_async.AioModel):
    id:         int = peewee.AutoField()
    created_at: datetime = peewee.DateTimeField(default=datetime.now)
    updated_at: datetime = peewee.DateTimeField(default=datetime.now)

    JSON_EXCLUDE: List[str] = []  # 序列化时排除的字段

    class Meta:
        database = _database_proxy
        legacy_table_names = False

    def to_json(self) -> dict:
        """转换为 JSON 可序列化的字典。"""
        return model_to_dict(self, exclude=self.JSON_EXCLUDE)
