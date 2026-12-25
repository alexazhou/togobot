"""系统配置只读业务层（Console 配置管理 Phase 1 底座，#663 T1）。

设计依据：`docs/design/2026-12-09-console-config/step2_technical.md` §2–§4、§7。

**分层边界**：`funcToolService` 位于 service 层、**不得反向 import controller**，而配置查询 /
脱敏 / 路径解析原先只在各 controller 里；本模块把它们收拢成统一业务层，HTTP controller（T2 起）
与 console 工具（T3 起）都调这里，避免双份逻辑漂移。

**T1 只落地只读底座**：
1. 基于 `SettingConfig.model_fields` **动态反射**的分段映射（`list_config` / `list_section_names`），
   不写死字段清单：`SettingConfig` 新增字段会自动出现在对应分段或 `general` 聚合视图里；
2. 生效值 vs 系统默认值的判定（`ConfigEntry.source` = `custom` / `default`），
   口径是「当前生效值是否偏离默认实例 `SettingConfig()` 的对应值」，**不读磁盘原始 JSON**
   （避免受 `exclude_defaults=True` 裁剪与模板预填影响）；
3. 配置路径的词法解析与逐层导航（`parse_config_path` / `resolve_config_path` / `ConfigPathError`），
   支持点号段与 `models["glm-5.4"]` 单/双引号下标及转义；
4. 集中式敏感路径脱敏（`SENSITIVE_PATH_PATTERNS` 是唯一脱敏来源）：`mask_config_tree` 递归脱敏
   复合对象、`format_config_value_text` 出文本模式、`sanitize_error_message` 做异常文本兜底；
5. Phase 2 扩展预留：`READONLY_CONFIG_PATHS`（只读护栏清单）、`FIELD_METADATA` /
   `effective_timing_for`（字段生效时机元数据）、所有入口统一接受 `setting` 入参（草稿层抽象）。

**T2 增补（#664）**：
6. 校验逻辑收拢（step2 §5.1）：细粒度校验函数 `validate_model_slot_refs` / `validate_language` /
   `validate_third_party_services` / `validate_network_bind` / `validate_auth_config`（由三个
   controller 委托调用，`error_code` / `error_desc` 原样保留），以及一次收全问题的
   `validate_setting(setting)`（`ConfigValidationIssue(path, code, message)`）；
7. LLM 连通性测试（step2 §5.2）：`test_llm_service`（自 `settingController._test_llm_service`
   下沉）与目标解析 `test_llm_target(setting, target)`（`模型@供应商` / `llm_providers.<名>`）。

**不写盘**：本模块不写盘、不触发配置重载、不改内存里的 `setting`，只读它的属性；
唯一的对外副作用是 `test_llm_service` 主动发起一次 LLM 探针请求。
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from enum import Enum
from types import UnionType
from typing import Any, Iterator, List, Sequence, Union, get_args, get_origin

from pydantic import BaseModel, ValidationError

from constants import LlmProtocol
from service.llmService.core import get_provider_url
from util import assertUtil, configUtil, llmApiUtil
from util.configUtil.configTypes import (
    DefaultModelSlots,
    LlmModelConfig,
    LlmProviderConfig,
    SettingConfig,
    ThirdPartyServicesConfig,
)

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

#: 顶层独立分段的推荐展示顺序（step2 §2.1 表格）。**实际分段集合由 `SettingConfig.model_fields`
#: 动态反射得出**，这里只决定排序；未来新增的对象/模型列表字段会追加在后，不会被漏掉。
SECTION_DISPLAY_ORDER: tuple[str, ...] = (
    "llm_providers",
    "default_models",
    "context_config",
    "availability_config",
    "third_party_services",
    "auth",
    "demo_mode",
    "dev",
)

#: 顶层标量聚合视图的段名：`--section general`。未归入独立分段（对象 / 模型列表）的顶层字段
#: 自动归入这里，同时每个顶层标量字段名自身也可以直接当 `--section` 取值。
GENERAL_SECTION = "general"

#: `ConfigEntry.source` 的两个取值。
SOURCE_CUSTOM = "custom"
SOURCE_DEFAULT = "default"

#: 集中式敏感路径模式（**唯一脱敏来源**，step2 §4.1）。`*` 匹配任意单段（列表项名 / 字典键）。
#: 顺序有意义：更具体的模式在前。匹配语义见 `_sensitive_kind`。
SENSITIVE_PATH_PATTERNS: tuple[tuple[str, ...], ...] = (
    ("llm_providers", "*", "api_key"),
    ("third_party_services", "*", "api_key"),
    ("auth", "token"),
    ("llm_providers", "*", "models", "*", "extra_headers"),
    ("llm_providers", "*", "models", "*", "extra_headers", "*"),
)

#: 异常文本兜底脱敏时，只替换长度 ≥ 该阈值的敏感值（避免把短值当密钥误伤正常文本）。
SENSITIVE_MIN_LEN = 6

#: 异常文本兜底脱敏的替换占位符。
MASKED_PLACEHOLDER = "***"

#: `_MISSING`：默认结构里「没有对应节点 / 该字段无默认值（必填）」的哨兵。
_MISSING: Any = object()


# ---------------------------------------------------------------------------
# 错误
# ---------------------------------------------------------------------------

class ConfigServiceError(Exception):
    """配置服务层的结构化错误。`code` 直接作为返回体的 `error_code`。"""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra: dict[str, Any] = extra


class ConfigPathError(ConfigServiceError):
    """配置路径 / 分段解析错误。

    错误码：
    - `invalid_config_path`：路径语法非法（空路径、连续点号、未闭合的括号 / 引号等）；
    - `config_path_not_found`：语法合法但路径在配置里不存在（未知字段 / 供应商 / 模型 / 字典键）；
    - `unknown_config_section`：`--section` 传入不存在的分段名（`extra["sections"]` 附合法列表）。
    """


def _invalid_path(message: str) -> ConfigPathError:
    return ConfigPathError("invalid_config_path", f"配置路径不合法：{message}")


def _not_found(segments: Sequence["PathSegment"], detail: str) -> ConfigPathError:
    path = format_config_path(segments)
    return ConfigPathError(
        "config_path_not_found",
        f"配置路径不存在：{path}（{detail}）",
        path=path,
    )


# ---------------------------------------------------------------------------
# 配置路径：词法解析 / 格式化 / 逐层导航
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PathSegment:
    """路径段。`quoted=True` 表示该段来自 `["..."]` / `['...']` 下标写法。"""

    key: str
    quoted: bool = False


def parse_config_path(path: str) -> list[PathSegment]:
    """把配置路径文本解析成段序列。

    语法（step2 §3.1）：点号段 `a.b.c` + 下标段 `models["glm-5.4"]` / `models['glm-5.4']`
    （单双引号等价，引号内支持 `\\"` `\\'` `\\\\` 转义）。非法语法统一抛
    `ConfigPathError(code="invalid_config_path")`。
    """
    if not isinstance(path, str):
        raise _invalid_path("路径必须是字符串")
    if not path.strip():
        raise _invalid_path("路径不能为空")
    if path != path.strip():
        raise _invalid_path("路径首尾不能有空白字符")
    if path[0] == ".":
        raise _invalid_path("路径不能以点号开头")
    if path[0] == "[":
        raise _invalid_path('路径必须以字段名开头，不能以下标开头（例如 llm_providers["default"]）')
    if path[0] == "]":
        raise _invalid_path("多余的右括号 `]`")

    segments: list[PathSegment] = []
    i = 0
    n = len(path)
    while i < n:
        start = i
        while i < n and path[i] not in ".[]":
            i += 1
        if i == start:
            # 走到这里说明点号后面紧跟了 `.` / `[` / `]`（上面已拦截），保留兜底
            raise _invalid_path(f"字段名为空（位置 {i}）")
        segments.append(PathSegment(key=path[start:i]))
        if any(ch.isspace() for ch in path[start:i]):
            raise _invalid_path(
                "字段名不能含空白字符；名称含空白或点号时请用引号下标写法，例如 models[\"glm-5.4\"]"
            )
        while i < n and path[i] == "[":
            subscript, i = _parse_subscript(path, i)
            segments.append(subscript)
        if i >= n:
            break
        if path[i] == ".":
            i += 1
            if i >= n:
                raise _invalid_path("路径不能以点号结尾")
            if path[i] in ".[]":
                raise _invalid_path("出现连续点号，或点号后紧跟括号")
            continue
        # 下标之后只剩「点号 / 结束」两种合法后续
        raise _invalid_path(f"下标之后只能接点号或结束，遇到 {path[i]!r}")
    return segments


def _parse_subscript(path: str, start: int) -> tuple[PathSegment, int]:
    """解析 `["name"]` / `['name']`（`path[start] == '['`），返回 (段, 右括号之后的下标)。"""
    n = len(path)
    i = start + 1
    if i >= n:
        raise _invalid_path("未闭合的括号 `[`")
    quote = path[i]
    if quote not in ("'", '"'):
        raise _invalid_path('下标必须用单引号或双引号包裹名称，例如 models["glm-5.4"]')
    i += 1
    buf: list[str] = []
    closed = False
    while i < n:
        ch = path[i]
        if ch == "\\":
            if i + 1 >= n:
                raise _invalid_path("转义符 `\\` 后缺少字符")
            buf.append(path[i + 1])
            i += 2
            continue
        if ch == quote:
            closed = True
            i += 1
            break
        buf.append(ch)
        i += 1
    if not closed:
        raise _invalid_path("未闭合的引号")
    if i >= n or path[i] != "]":
        raise _invalid_path("未闭合的括号 `[`（缺少 `]`）")
    return PathSegment(key="".join(buf), quoted=True), i + 1


_QUOTE_NEEDED_CHARS = frozenset('.[]"\'\\ \t\r\n')


def _needs_quotes(key: str) -> bool:
    return (not key) or any(ch in _QUOTE_NEEDED_CHARS for ch in key)


def format_config_path(segments: Sequence[PathSegment]) -> str:
    """把段序列格式化成规范路径文本（含 `.` / 空白 / 引号的名称用双引号下标写法）。

    与 `parse_config_path` 互逆：`parse_config_path(format_config_path(segs))` 等价于 `segs`。
    """
    out = ""
    for seg in segments:
        if _needs_quotes(seg.key):
            escaped = seg.key.replace("\\", "\\\\").replace('"', '\\"')
            out += f'["{escaped}"]'
        elif out:
            out += f".{seg.key}"
        else:
            out = seg.key
    return out


def _strip_optional_annotation(annotation: Any) -> Any:
    """`Optional[X]` / `X | None` → `X`（其它注解原样返回）。"""
    if get_origin(annotation) in (Union, UnionType):
        remaining = [arg for arg in get_args(annotation) if arg is not type(None)]
        if len(remaining) == 1:
            return remaining[0]
    return annotation


def _dict_value_annotation(annotation: Any) -> Any:
    """`dict[str, X]` → `X`（字典的值注解）；不是字典注解返回 None。"""
    if get_origin(annotation) is dict:
        args = get_args(annotation)
        return args[1] if len(args) == 2 else Any
    return None


def model_list_item_indexes(path: str) -> tuple[int, ...]:
    """`path` 里「按 `name` 寻址的列表项段」的段下标（0-based，从第 1 段起算）。

    模型列表字段（`list[<BaseModel>]`，如 `llm_providers`、`llm_providers.*.models`）的
    **下一段**就是该项的 `name`（与 `resolve_config_path` 按 `name` 匹配同口径），这里叫
    「列表项段」。`config ls` 文本模式据此把列表项抽成缩进分组标题（`qwen:` /
    `models.deepseek-flash:`），不再重复打印全路径与 `.name = xxx`。

    例：`llm_providers.default.models["mimo-v2.6-pro"].protocol` → `(1, 3)`。
    路径不合法、或走到标量 / 非模型结构时，返回已经确定的前缀结果（不抛错）。
    """
    try:
        segments = parse_config_path(path)
    except ConfigServiceError:
        return ()
    indexes: list[int] = []
    annotation: Any = SettingConfig
    for index, segment in enumerate(segments):
        annotation = _strip_optional_annotation(annotation)
        if _is_model_annotation(annotation):
            info = annotation.model_fields.get(segment.key)
            if info is None:
                break
            annotation = info.annotation
            continue
        if _is_model_list_annotation(annotation):
            indexes.append(index)
            annotation = get_args(annotation)[0]
            continue
        dict_value = _dict_value_annotation(annotation)
        if dict_value is None:
            break
        annotation = dict_value
    return tuple(indexes)


def resolve_config_path(setting: SettingConfig, segments: Sequence[PathSegment]) -> Any:
    """按段序列逐层导航，返回对应节点（可能是标量、字典、列表或 Pydantic 模型）。

    导航规则（step2 §3.2）：模型按 `model_fields` 查字段；字典按键查；列表（`llm_providers` /
    `models`）按元素 `name` 精确匹配；标量之后还有剩余段也报不存在。
    """
    if not segments:
        raise _invalid_path("路径不能为空")
    node: Any = setting
    for index, seg in enumerate(segments):
        node = _step_into(node, seg, segments[: index + 1])
    return node


def _step_into(node: Any, seg: PathSegment, segments_so_far: Sequence[PathSegment]) -> Any:
    if isinstance(node, BaseModel):
        if seg.key not in type(node).model_fields:
            raise _not_found(
                segments_so_far,
                f"{type(node).__name__} 没有字段 {seg.key!r}，可用字段：{'、'.join(type(node).model_fields)}",
            )
        return getattr(node, seg.key)
    if isinstance(node, dict):
        if seg.key not in node:
            available = "、".join(sorted(str(k) for k in node)) or "（空）"
            raise _not_found(segments_so_far, f"字典里没有键 {seg.key!r}，可用键：{available}")
        return node[seg.key]
    if isinstance(node, list):
        for item in node:
            if isinstance(item, BaseModel) and getattr(item, "name", None) == seg.key:
                return item
        names = [
            str(getattr(item, "name"))
            for item in node
            if isinstance(item, BaseModel) and getattr(item, "name", None) is not None
        ]
        if names:
            raise _not_found(segments_so_far, f"列表里没有名为 {seg.key!r} 的项，可用名称：{'、'.join(names)}")
        raise _not_found(segments_so_far, f"列表里没有名为 {seg.key!r} 的项（该列表项不能按名称定位）")
    raise _not_found(
        segments_so_far,
        f"{format_config_path(segments_so_far[:-1]) or '根'} 是标量值，不能再往下取 {seg.key!r}",
    )


# ---------------------------------------------------------------------------
# 动态反射：顶层分段 / 标量字段
# ---------------------------------------------------------------------------

def _is_model_annotation(annotation: Any) -> bool:
    return isinstance(annotation, type) and issubclass(annotation, BaseModel)


def _is_model_list_annotation(annotation: Any) -> bool:
    if get_origin(annotation) not in (list, List):
        return False
    args = get_args(annotation)
    return bool(args) and isinstance(args[0], type) and issubclass(args[0], BaseModel)


def _is_segment_annotation(annotation: Any) -> bool:
    """顶层字段是否构成独立分段（对象段或模型列表段）。"""
    return _is_model_annotation(annotation) or _is_model_list_annotation(annotation)


def _top_level_sections() -> list[str]:
    """动态反射出的独立分段（对象段 / 模型列表段），按展示顺序排序。"""
    names = [
        name
        for name, info in SettingConfig.model_fields.items()
        if _is_segment_annotation(info.annotation)
    ]
    ordered = [name for name in SECTION_DISPLAY_ORDER if name in names]
    ordered += [name for name in names if name not in ordered]
    return ordered


def _scalar_top_level_fields() -> list[str]:
    """未归入独立分段的顶层字段（标量），按 `SettingConfig` 声明顺序，归 `general` 聚合视图。"""
    return [
        name
        for name, info in SettingConfig.model_fields.items()
        if not _is_segment_annotation(info.annotation)
    ]


def list_section_names() -> list[str]:
    """合法的 `--section` 取值：独立分段名 + `general` + 各顶层标量字段名。"""
    return [*_top_level_sections(), GENERAL_SECTION, *_scalar_top_level_fields()]


def _normalize_section(section: str) -> str:
    if section == GENERAL_SECTION or section in _top_level_sections() or section in _scalar_top_level_fields():
        return section
    raise ConfigPathError(
        "unknown_config_section",
        f"未知配置分段：{section!r}；合法取值：{'、'.join(list_section_names())}",
        sections=list_section_names(),
    )


# ---------------------------------------------------------------------------
# 查询结果结构
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ConfigEntry:
    """一条配置项：规范路径 + **已脱敏**的值（JSON 模式）+ 来源标注（`custom` / `default`）。"""

    path: str
    value: Any
    source: str


@dataclass(frozen=True)
class ConfigSection:
    """一个配置分段：`entries` 为该分段下全部叶子项（已脱敏）。

    `kind`：`list`（模型列表段，如 `llm_providers`）/ `object`（对象段）/ `general`（顶层标量
    聚合视图）/ `scalar`（`--section <顶层标量字段名>` 的单字段视图）。
    """

    name: str
    kind: str
    entries: tuple[ConfigEntry, ...]


# ---------------------------------------------------------------------------
# 脱敏：敏感路径判定 / JSON 模式 / 文本模式 / 异常文本兜底
# ---------------------------------------------------------------------------

def _match_sensitive_pattern(keys: Sequence[str], pattern: Sequence[str]) -> bool:
    if len(keys) != len(pattern):
        return False
    return all(expected == "*" or expected == key for expected, key in zip(pattern, keys))


def _sensitive_kind(segments: Sequence[PathSegment]) -> str | None:
    """返回敏感类型：`secret`（标量密钥 / 口令）、`extra_headers`（整张请求头字典）、
    `header_item`（请求头字典的单项）；非敏感返回 None。"""
    keys = [seg.key for seg in segments]
    for pattern in SENSITIVE_PATH_PATTERNS:
        if not _match_sensitive_pattern(keys, pattern):
            continue
        if pattern[-1] == "extra_headers":
            return "extra_headers"
        if len(pattern) >= 2 and pattern[-2] == "extra_headers":
            return "header_item"
        return "secret"
    return None


def is_sensitive_path(path: str) -> bool:
    """路径是否命中集中式敏感清单。"""
    return _sensitive_kind(parse_config_path(path)) is not None


def _is_set_scalar(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    return bool(value)


def _header_keys(value: Any) -> list[str]:
    if not isinstance(value, dict):
        return []
    return sorted(str(key) for key, item in value.items() if str(item).strip())


def _json_safe(value: Any) -> Any:
    """把 Pydantic 模型 / 枚举 / 容器转成 JSON 可序列化的原生结构（不脱敏，只做类型归一）。"""
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, BaseModel):
        return {name: _json_safe(getattr(value, name)) for name in type(value).model_fields}
    if isinstance(value, dict):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


def mask_config_tree(value: Any, segments: Sequence[PathSegment] = ()) -> Any:
    """把配置节点转成 JSON 可序列化且**已脱敏**的结构（step2 §4.1 JSON 模式 + §4.2 递归）。

    - 敏感标量 / 字典单项 → `{"sensitive": true, "is_set": bool}`；
    - `extra_headers` 字典整体 → `{"sensitive": true, "is_set": bool, "keys": [...]}`；
    - 复合对象（模型 / 字典 / 模型列表）逐层递归，**子节点密钥不会因取父对象而泄露**。
    """
    kind = _sensitive_kind(segments)
    if kind == "secret" or kind == "header_item":
        return {"sensitive": True, "is_set": _is_set_scalar(value)}
    if kind == "extra_headers":
        keys = _header_keys(value)
        return {"sensitive": True, "is_set": bool(keys), "keys": keys}
    if isinstance(value, BaseModel):
        return {
            name: mask_config_tree(getattr(value, name), (*segments, PathSegment(key=name)))
            for name in type(value).model_fields
        }
    if isinstance(value, dict):
        return {
            str(key): mask_config_tree(item, (*segments, PathSegment(key=str(key))))
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        if value and all(isinstance(item, BaseModel) and hasattr(item, "name") for item in value):
            return [
                mask_config_tree(item, (*segments, PathSegment(key=str(getattr(item, "name")))))
                for item in value
            ]
        return _json_safe(list(value))
    return _json_safe(value)


def format_config_value_text(value: Any) -> str:
    """把 `mask_config_tree` 产出的已脱敏值渲染成**文本模式**（step2 §4.1）。

    敏感项：`<已设置>` / `<未设置>`；`extra_headers` 整体：`<已设置（N 项：Key1, Key2）>`。
    其余：布尔 `true`/`false`，`None` → `null`，容器 → 紧凑 JSON。
    """
    if isinstance(value, dict) and value.get("sensitive") is True:
        if "keys" in value:
            keys = [str(key) for key in (value.get("keys") or [])]
            if not value.get("is_set") or not keys:
                return "<未设置>"
            return f"<已设置（{len(keys)} 项：{', '.join(keys)}）>"
        return "<已设置>" if value.get("is_set") else "<未设置>"
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)):
        return str(value)
    return json.dumps(value, ensure_ascii=False)


def _collect_sensitive_values(setting: SettingConfig) -> list[str]:
    """收集当前配置里全部非空敏感值（长度 ≥ `SENSITIVE_MIN_LEN`），按长度降序（长的先替换）。"""
    values: list[str] = []

    def add(value: Any) -> None:
        if not isinstance(value, str):
            return
        text = value.strip()
        if len(text) >= SENSITIVE_MIN_LEN:
            values.append(text)

    for provider in setting.llm_providers:
        add(provider.api_key)
        for model in provider.models:
            for header_value in (model.extra_headers or {}).values():
                add(header_value)
    for service_name in type(setting.third_party_services).model_fields:
        node = getattr(setting.third_party_services, service_name)
        if isinstance(node, BaseModel) and "api_key" in type(node).model_fields:
            add(getattr(node, "api_key", ""))
    add(setting.auth.token)
    return sorted(set(values), key=len, reverse=True)


def sanitize_error_message(message: str, setting: SettingConfig | None = None) -> str:
    """异常文本兜底脱敏：把消息里出现的任何非空敏感值替换为 `***`（step2 §4.2）。

    第三方 SDK / 网络库可能把 `api_key` 或 `Authorization` 头拼进异常字符串，所以在写日志与
    返回之前统一兜底一次。`setting` 缺省取当前已加载配置；配置未加载时原样返回（无值可泄）。
    """
    if not message:
        return message
    resolved: SettingConfig | None = setting
    if resolved is None:
        try:
            resolved = configUtil.get_app_config().setting
        except RuntimeError:
            return message
    for secret in _collect_sensitive_values(resolved):
        if secret in message:
            message = message.replace(secret, MASKED_PLACEHOLDER)
    return message


# ---------------------------------------------------------------------------
# 默认值比对：遍历叶子（生效值 + 对应默认值）
# ---------------------------------------------------------------------------

def _field_default(default_node: Any, name: str) -> Any:
    """从默认节点里取字段默认值；必填字段（`model_construct()` 未设）→ `_MISSING`。"""
    if isinstance(default_node, BaseModel) and name in type(default_node).model_fields:
        try:
            return getattr(default_node, name)
        except AttributeError:
            return _MISSING
    return _MISSING


def _find_named_item(default_node: Any, item_name: str, item_cls: type[BaseModel]) -> Any:
    """在默认列表里按名称找同项；找不到（用户新增的供应商 / 模型）→ 该类默认实例。

    `model_construct()` 不进校验、只为有默认值的字段填默认：必填字段取不到 → `_MISSING`，
    于是必填项（`name` / `type` / `protocol` / `api_key`）一律判为 `custom`（step2 §2.2）。
    """
    if isinstance(default_node, list):
        for item in default_node:
            if getattr(item, "name", None) == item_name:
                return item
    return item_cls.model_construct()


def _source_of(raw_value: Any, default_value: Any) -> str:
    if default_value is _MISSING:
        return SOURCE_CUSTOM
    return SOURCE_DEFAULT if _json_safe(raw_value) == _json_safe(default_value) else SOURCE_CUSTOM


def _iter_leaves_for_value(
    value: Any,
    default_value: Any,
    annotation: Any,
    segments: tuple[PathSegment, ...],
) -> Iterator[tuple[tuple[PathSegment, ...], Any, Any]]:
    """按字段注解决定展开方式：模型列表字段逐项按 `name` 展开，其余交给 `_walk_leaves`。"""
    if _is_model_list_annotation(annotation) and isinstance(value, list):
        for item in value:
            item_name = str(getattr(item, "name"))
            item_default = _find_named_item(default_value, item_name, type(item))
            yield from _walk_leaves(item, item_default, (*segments, PathSegment(key=item_name)))
        return
    yield from _walk_leaves(value, default_value, segments)


def _walk_leaves(
    node: Any,
    default_node: Any,
    segments: tuple[PathSegment, ...],
) -> Iterator[tuple[tuple[PathSegment, ...], Any, Any]]:
    """递归展开叶子项，逐个产出 `(路径段, 生效值, 对应默认值或 _MISSING)`。

    叶子口径：标量、标量列表（如 `input`）、以及敏感字典 `extra_headers`（整张表作为一个叶子，
    不展开到具体 header 键）；对象 / 模型列表 / 普通字典逐层展开。
    """
    if isinstance(node, BaseModel):
        if not isinstance(default_node, BaseModel):
            # 默认结构里没有该对象本体（可选子模型默认为 None，如模型级 context_config）：
            # 逐字段与「该子模型的字段默认值」比对
            default_node = type(node).model_construct()
        for name, info in type(node).model_fields.items():
            child = getattr(node, name)
            child_default = _field_default(default_node, name)
            child_segments = (*segments, PathSegment(key=name))
            yield from _iter_leaves_for_value(child, child_default, info.annotation, child_segments)
        return
    if isinstance(node, dict):
        if _sensitive_kind(segments) == "extra_headers":
            yield segments, node, default_node
            return
        for key, item in node.items():
            item_default = default_node.get(key, _MISSING) if isinstance(default_node, dict) else _MISSING
            yield from _walk_leaves(item, item_default, (*segments, PathSegment(key=str(key))))
        return
    if isinstance(node, (list, tuple)):
        # 走到这里的列表不是「模型列表」字段（上面已按注解展开），整份当叶子
        yield segments, node, default_node
        return
    yield segments, node, default_node


# ---------------------------------------------------------------------------
# 只读查询
# ---------------------------------------------------------------------------

def _resolve_setting(setting: SettingConfig | None) -> SettingConfig:
    """`setting` 入参抽象（step2 §7.3）：缺省取当前已加载的已保存配置。"""
    if setting is not None:
        return setting
    return configUtil.get_app_config().setting


def _make_entry(segments: tuple[PathSegment, ...], raw_value: Any, default_value: Any) -> ConfigEntry:
    return ConfigEntry(
        path=format_config_path(segments),
        value=mask_config_tree(raw_value, segments),
        source=_source_of(raw_value, default_value),
    )


def _build_section(setting: SettingConfig, default_setting: SettingConfig, name: str) -> ConfigSection:
    if name == GENERAL_SECTION:
        entries = tuple(
            _make_entry(
                (PathSegment(key=field),),
                getattr(setting, field),
                getattr(default_setting, field),
            )
            for field in _scalar_top_level_fields()
        )
        return ConfigSection(name=GENERAL_SECTION, kind="general", entries=entries)
    if name in _scalar_top_level_fields():
        entry = _make_entry(
            (PathSegment(key=name),),
            getattr(setting, name),
            getattr(default_setting, name),
        )
        return ConfigSection(name=name, kind="scalar", entries=(entry,))
    info = SettingConfig.model_fields[name]
    kind = "list" if _is_model_list_annotation(info.annotation) else "object"
    leaves = _iter_leaves_for_value(
        getattr(setting, name),
        getattr(default_setting, name),
        info.annotation,
        (PathSegment(key=name),),
    )
    return ConfigSection(
        name=name,
        kind=kind,
        entries=tuple(_make_entry(segs, raw, default) for segs, raw, default in leaves),
    )


def list_config(
    setting: SettingConfig | None = None,
    section: str | None = None,
) -> list[ConfigSection]:
    """列出（全部或指定分段的）生效配置：值已脱敏、来源已标注（step2 §2、§4）。

    Args:
        setting: 配置对象；缺省取当前已加载的 `AppConfig.setting`（Phase 2 草稿版在此叠加草稿）。
        section: 分段名（取值见 `list_section_names()`）；None 表示全部分段。
            支持对象 / 列表段名、`general`、以及具体顶层标量字段名（如 `language`）。

    未知分段抛 `ConfigPathError(code="unknown_config_section")`（`extra["sections"]` 附合法取值）。
    """
    resolved = _resolve_setting(setting)
    default_setting = SettingConfig()
    if section is None:
        names = [*_top_level_sections(), GENERAL_SECTION]
        return [_build_section(resolved, default_setting, name) for name in names]
    return [_build_section(resolved, default_setting, _normalize_section(section))]


def _default_node_at(segments: Sequence[PathSegment]) -> Any:
    """按路径回查「默认结构」里对应的节点；无对应节点返回 `_MISSING`。"""
    return _default_walk(SettingConfig(), SettingConfig, segments)


def _optional_model_class(annotation: Any) -> type[BaseModel] | None:
    """`Optional[X]` / `X | None` 里的模型类 X；不是可选模型注解返回 None。"""
    if get_origin(annotation) is None:
        return None
    for arg in get_args(annotation):
        if isinstance(arg, type) and issubclass(arg, BaseModel):
            return arg
    return None


def _default_walk(node: Any, annotation: Any, segments: Sequence[PathSegment]) -> Any:
    if segments:
        optional_cls = _optional_model_class(annotation)
        if node is None and optional_cls is not None:
            # 可选子模型默认为 None（如模型级 context_config）：逐字段回落到该子模型的字段默认值
            node = optional_cls.model_construct()
    if not segments:
        return node
    seg, rest = segments[0], segments[1:]
    if isinstance(node, BaseModel):
        info = type(node).model_fields.get(seg.key)
        if info is None:
            return _MISSING
        try:
            child = getattr(node, seg.key)
        except AttributeError:
            return _MISSING
        return _default_walk(child, info.annotation, rest)
    if isinstance(node, dict):
        if seg.key not in node:
            return _MISSING
        return _default_walk(node[seg.key], Any, rest)
    if isinstance(node, list):
        item_cls: type[BaseModel] | None = None
        if _is_model_list_annotation(annotation):
            args = get_args(annotation)
            if args and isinstance(args[0], type) and issubclass(args[0], BaseModel):
                item_cls = args[0]
        item: Any = None
        for candidate in node:
            if getattr(candidate, "name", None) == seg.key:
                item = candidate
                break
        if item is None:
            if item_cls is None:
                return _MISSING
            item = item_cls.model_construct()
        return _default_walk(item, item_cls or annotation, rest)
    return _MISSING


def _source_for_node(node: Any, default_node: Any, segments: tuple[PathSegment, ...]) -> str:
    """复合节点的来源：其下全部叶子都是 `default`（且非空）才算 `default`，否则 `custom`。"""
    if isinstance(node, BaseModel):
        if not isinstance(default_node, BaseModel):
            default_node = type(node).model_construct()
        sources = []
        for name, info in type(node).model_fields.items():
            child = getattr(node, name)
            child_default = _field_default(default_node, name)
            child_segments = (*segments, PathSegment(key=name))
            if _is_model_list_annotation(info.annotation) and isinstance(child, list):
                for item in child:
                    item_name = str(getattr(item, "name"))
                    item_default = _find_named_item(child_default, item_name, type(item))
                    sources.append(
                        _source_for_node(item, item_default, (*child_segments, PathSegment(key=item_name)))
                    )
            else:
                sources.append(_source_for_node(child, child_default, child_segments))
        return SOURCE_DEFAULT if sources and all(s == SOURCE_DEFAULT for s in sources) else SOURCE_CUSTOM
    if isinstance(node, dict):
        if _sensitive_kind(segments) == "extra_headers" or not node:
            return _source_of(node, default_node)
        sources = []
        for key, item in node.items():
            item_default = default_node.get(key, _MISSING) if isinstance(default_node, dict) else _MISSING
            sources.append(
                _source_for_node(item, item_default, (*segments, PathSegment(key=str(key))))
            )
        return SOURCE_DEFAULT if all(s == SOURCE_DEFAULT for s in sources) else SOURCE_CUSTOM
    if isinstance(node, (list, tuple)):
        if not node or not all(isinstance(item, BaseModel) for item in node):
            return _source_of(node, default_node)
        sources = []
        for item in node:
            item_name = str(getattr(item, "name", ""))
            item_default = _find_named_item(default_node, item_name, type(item))
            sources.append(
                _source_for_node(item, item_default, (*segments, PathSegment(key=item_name)))
            )
        return SOURCE_DEFAULT if all(s == SOURCE_DEFAULT for s in sources) else SOURCE_CUSTOM
    return _source_of(node, default_node)


def get_config(path: str, setting: SettingConfig | None = None) -> ConfigEntry:
    """按配置路径取单个节点（叶子或复合对象）：值已脱敏、来源已标注（step2 §6.2）。

    - 复合对象（如 `llm_providers.default`、`auth`）会**递归脱敏**其下全部敏感子节点；
    - 来源口径与 `list_config` 一致：全部叶子都等于默认值才算 `default`，否则 `custom`。
    """
    resolved = _resolve_setting(setting)
    segments = parse_config_path(path)
    node = resolve_config_path(resolved, segments)
    default_node = _default_node_at(segments)
    return ConfigEntry(
        path=format_config_path(segments),
        value=mask_config_tree(node, segments),
        source=_source_for_node(node, default_node, tuple(segments)),
    )


# ---------------------------------------------------------------------------
# Phase 2 扩展预留（Phase 1 不参与任何输出，仅供 Phase 2 复用）
# ---------------------------------------------------------------------------

#: Phase 2 写入护栏：这些路径永远禁止通过 console 修改（step2 §7.1）。
READONLY_CONFIG_PATHS: tuple[str, ...] = ("version",)


class EffectiveTiming(str, Enum):
    """字段生效时机（step2 §7.2）。"""

    IMMEDIATE = "immediate"                    # 立即生效
    NEXT_USE = "next_use"                      # 下次使用配置时生效
    RELOAD_REQUIRED = "reload_required"        # 需 `config reload` 后生效
    RESTART_REQUIRED = "restart_required"      # 需重启后端后生效


@dataclass(frozen=True)
class ConfigFieldMeta:
    """字段描述元数据（Phase 2）；`effective_timing` 供 `config save` 汇总提示用。"""

    description: str = ""
    effective_timing: EffectiveTiming = EffectiveTiming.IMMEDIATE


FIELD_METADATA: dict[str, ConfigFieldMeta] = {
    "version": ConfigFieldMeta("配置结构版本", EffectiveTiming.IMMEDIATE),
    "language": ConfigFieldMeta("界面语言", EffectiveTiming.IMMEDIATE),
    "development_mode": ConfigFieldMeta("前端开发模式", EffectiveTiming.IMMEDIATE),
    "demo_mode": ConfigFieldMeta("演示模式", EffectiveTiming.IMMEDIATE),
    "auth": ConfigFieldMeta("访问认证", EffectiveTiming.IMMEDIATE),
    "third_party_services": ConfigFieldMeta("三方服务配置", EffectiveTiming.NEXT_USE),
    "llm_providers": ConfigFieldMeta("LLM 供应商与模型", EffectiveTiming.NEXT_USE),
    "default_models": ConfigFieldMeta("默认模型槽位", EffectiveTiming.NEXT_USE),
    "context_config": ConfigFieldMeta("全局上下文与压缩配置", EffectiveTiming.NEXT_USE),
    "availability_config": ConfigFieldMeta("可用性重试配置", EffectiveTiming.NEXT_USE),
    "default_room_max_rounds": ConfigFieldMeta("房间默认最大轮数", EffectiveTiming.NEXT_USE),
    "db_path": ConfigFieldMeta("数据库路径", EffectiveTiming.RESTART_REQUIRED),
    "workspace_root": ConfigFieldMeta("工作区根目录", EffectiveTiming.RESTART_REQUIRED),
    "bind_host": ConfigFieldMeta("HTTP 监听地址", EffectiveTiming.RESTART_REQUIRED),
    "bind_port": ConfigFieldMeta("HTTP 监听端口", EffectiveTiming.RESTART_REQUIRED),
    "auto_check_update": ConfigFieldMeta("启动时自动检查更新", EffectiveTiming.NEXT_USE),
    "auto_vision_fallback": ConfigFieldMeta("主模型不支持视觉时自动回退", EffectiveTiming.NEXT_USE),
    "max_resource_size_mb": ConfigFieldMeta("团队资源单文件大小上限（MB）", EffectiveTiming.NEXT_USE),
    "light_theme": ConfigFieldMeta("亮色主题预设", EffectiveTiming.IMMEDIATE),
    "dark_theme": ConfigFieldMeta("暗色主题预设", EffectiveTiming.IMMEDIATE),
    "dev": ConfigFieldMeta("开发调试配置", EffectiveTiming.NEXT_USE),
}


def effective_timing_for(path: str) -> EffectiveTiming:
    """按配置路径取顶层字段的生效时机（无登记按 `immediate`）。"""
    segments = parse_config_path(path)
    meta = FIELD_METADATA.get(segments[0].key)
    return meta.effective_timing if meta else EffectiveTiming.IMMEDIATE


def is_readonly_config_path(path: str) -> bool:
    """路径是否落在 `READONLY_CONFIG_PATHS` 前缀内（按段比较，防 `version_x` 这种字符串误判）。"""
    keys = tuple(seg.key for seg in parse_config_path(path))
    for pattern in READONLY_CONFIG_PATHS:
        pattern_keys = tuple(seg.key for seg in parse_config_path(pattern))
        if keys[: len(pattern_keys)] == pattern_keys:
            return True
    return False


# ---------------------------------------------------------------------------
# 校验（#664 T2：step2 §5.1）
# ---------------------------------------------------------------------------

#: `default_models` 各槽位的中文标签。**顺序即报错优先级**（primary → lite → advanced → vision），
#: 与设置页 `settingController` 历史行为一致。
SLOT_LABELS: dict[str, str] = {
    "primary": "主模型",
    "lite": "轻量模型",
    "advanced": "高级模型",
    "vision": "视觉模型",
}

#: 界面语言合法值（自 `settingController._SUPPORTED_LANGUAGES` 下沉）。
SUPPORTED_LANGUAGES: frozenset[str] = frozenset({"zh-CN", "en"})

#: 三方搜索服务校验清单：`(配置字段名, 展示名)`，顺序与设置页「先 DeepSeek 后 Xiaomi MiMo」一致。
_THIRD_PARTY_KEY_CHECKS: tuple[tuple[str, str], ...] = (
    ("deepseek", "DeepSeek"),
    ("xiaomi_mimo", "Xiaomi MiMo"),
)


@dataclass(frozen=True)
class ConfigValidationIssue:
    """`validate_setting` 单条校验问题。

    - `path`：出问题的配置路径（点号写法，含特殊字符的段用 `"..."` 下标）；
    - `code`：问题分类码（同一校验项恒定，供程序化判断）；
    - `message`：面向人的可读描述（controller 的同名错误文案原样保留）。
    """

    path: str
    code: str
    message: str

    def to_dict(self) -> dict[str, str]:
        return {"path": self.path, "code": self.code, "message": self.message}


def _strip_text(value: Any) -> str:
    """只对字符串取 strip()（非字符串按空串处理，避免校验阶段因脏值抛 TypeError）。"""
    return value.strip() if isinstance(value, str) else ""


def _model_slot_issues(
    providers: Sequence[LlmProviderConfig],
    default_models: DefaultModelSlots,
) -> list[ConfigValidationIssue]:
    """逐个槽位检查 `default_models` 引用是否匹配 `模型名@供应商名`（全部槽位，不只报第一个）。"""
    valid_refs: set[str] = set()
    for provider in providers:
        for model in provider.models:
            valid_refs.add(f"{model.name}@{provider.name}")

    issues: list[ConfigValidationIssue] = []
    for slot_key, slot_label in SLOT_LABELS.items():
        ref = getattr(default_models, slot_key, "")
        if ref and ref not in valid_refs:
            issues.append(ConfigValidationIssue(
                path=f"default_models.{slot_key}",
                code="invalid_model_ref",
                message=f"{slot_label}引用的模型「{ref}」不存在，请检查服务商和模型配置",
            ))
    return issues


def validate_model_slot_refs(
    providers: Sequence[LlmProviderConfig],
    default_models: DefaultModelSlots,
) -> dict | None:
    """校验 `default_models` 各槽位引用的模型是否存在于 `providers` 中。

    返回 None 表示校验通过，否则返回 `return_with_error` 的参数字典（`error_code` +
    `error_desc`）。自 `settingController.validate_model_slot_refs` 下沉，文案与槽位顺序原样保留。
    """
    issues = _model_slot_issues(providers, default_models)
    if not issues:
        return None
    return {"error_code": "invalid_model_ref", "error_desc": issues[0].message}


def validate_language(language: str) -> None:
    """界面语言必须属于 `SUPPORTED_LANGUAGES`，否则抛 `MakeSureException(error_code="unsupported_language")`。

    下沉自 `settingController.LanguageHandler`（文案与错误码原样保留）。
    """
    assertUtil.assertTrue(
        language in SUPPORTED_LANGUAGES,
        error_message=f"不支持的语言：{language!r}，可选值：{sorted(SUPPORTED_LANGUAGES)}",
        error_code="unsupported_language",
    )


def _third_party_key_issues(services: ThirdPartyServicesConfig) -> list[ConfigValidationIssue]:
    issues: list[ConfigValidationIssue] = []
    for field_name, service_name in _THIRD_PARTY_KEY_CHECKS:
        node = getattr(services, field_name)
        if node.enabled and not _strip_text(node.api_key):
            issues.append(ConfigValidationIssue(
                path=f"third_party_services.{field_name}.api_key",
                code="missing_api_key",
                message=f"启用 {service_name} 搜索服务时必须配置 API Key",
            ))
    return issues


def validate_third_party_services(services: ThirdPartyServicesConfig) -> dict | None:
    """启用中的三方搜索服务必须配置非空 `api_key`（顺序 DeepSeek → Xiaomi MiMo）。

    返回 None 表示通过，否则返回 `return_with_error` 参数字典（统一 `error_code="validation_error"`）。
    """
    issues = _third_party_key_issues(services)
    if not issues:
        return None
    return {"error_code": "validation_error", "error_desc": issues[0].message}


def _network_bind_issues(bind_host: Any, bind_port: Any) -> list[ConfigValidationIssue]:
    issues: list[ConfigValidationIssue] = []
    if bind_host is not None:
        if not isinstance(bind_host, str) or not bind_host.strip():
            issues.append(ConfigValidationIssue(
                path="bind_host",
                code="invalid_bind_host",
                message="监听地址不能为空",
            ))
    if bind_port is not None:
        if isinstance(bind_port, bool) or not isinstance(bind_port, int) or not (1 <= bind_port <= 65535):
            issues.append(ConfigValidationIssue(
                path="bind_port",
                code="invalid_bind_port",
                message="监听端口必须是 1-65535 的整数",
            ))
    return issues


def validate_network_bind(bind_host: Any = None, bind_port: Any = None) -> dict | None:
    """校验 HTTP 监听地址 / 端口（None 表示本次不改该项，跳过）。

    返回 None 表示通过，否则返回 `return_with_error` 参数字典（统一 `error_code="validation_error"`，
    先地址后端口，与设置页历史行为一致）。自 `systemController.UpdateConfigHandler` 下沉。
    """
    issues = _network_bind_issues(bind_host, bind_port)
    if not issues:
        return None
    return {"error_code": "validation_error", "error_desc": issues[0].message}


def _auth_issues(enabled: bool, token: Any) -> list[ConfigValidationIssue]:
    if enabled and not _strip_text(token):
        return [ConfigValidationIssue(
            path="auth.token",
            code="auth_token_required",
            message="启用访问认证时必须设置非空的口令（token）",
        )]
    return []


def validate_auth_config(enabled: bool, token: str | None = None) -> dict | None:
    """启用访问认证时 `token` 必须非空。

    返回 None 表示通过，否则返回 `return_with_error` 参数字典（`error_code="auth_token_required"`）。
    自 `systemController.AuthSettingHandler` 下沉。
    """
    issues = _auth_issues(enabled, token)
    if not issues:
        return None
    return {"error_code": "auth_token_required", "error_desc": issues[0].message}


def _duplicate_name_issues(providers: Sequence[LlmProviderConfig]) -> list[ConfigValidationIssue]:
    """重名检查：`llm_providers` 的 name 不重复；同一供应商下 models 的 name 不重复（同名只报一次）。

    两趟走：先供应商重名、再各供应商内的模型重名（顺序固定，便于对账）。
    """
    issues: list[ConfigValidationIssue] = []
    reported_providers: set[str] = set()
    seen_providers: set[str] = set()
    for provider in providers:
        if provider.name in seen_providers and provider.name not in reported_providers:
            reported_providers.add(provider.name)
            issues.append(ConfigValidationIssue(
                path="llm_providers",
                code="duplicate_provider_name",
                message=f"供应商名称重复：{provider.name}",
            ))
        seen_providers.add(provider.name)

    for provider in providers:
        reported_models: set[str] = set()
        seen_models: set[str] = set()
        for model in provider.models:
            if model.name in seen_models and model.name not in reported_models:
                reported_models.add(model.name)
                issues.append(ConfigValidationIssue(
                    path=format_config_path([
                        PathSegment("llm_providers"),
                        PathSegment(provider.name),
                        PathSegment("models"),
                    ]),
                    code="duplicate_model_name",
                    message=f"供应商「{provider.name}」下模型名称重复：{model.name}",
                ))
            seen_models.add(model.name)
    return issues


def _schema_issues(setting: SettingConfig) -> list[ConfigValidationIssue]:
    """用 `SettingConfig.model_validate` 重跑基础 schema（字段类型 / 数值范围 / 保留字 / workspace_root）。"""
    try:
        SettingConfig.model_validate(setting.model_dump(mode="json"))
    except ValidationError as exc:
        issues: list[ConfigValidationIssue] = []
        for error in exc.errors():
            loc = ".".join(str(part) for part in error.get("loc", ()))
            issues.append(ConfigValidationIssue(
                path=loc or "setting",
                code="schema_error",
                message=error.get("msg", "配置项不合法"),
            ))
        return issues
    return []


def _max_resource_size_issues(setting: SettingConfig) -> list[ConfigValidationIssue]:
    value = setting.max_resource_size_mb
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        # 类型不对的情况已由 schema 校验报出，这里不重复报
        return []
    if value <= 0:
        return [ConfigValidationIssue(
            path="max_resource_size_mb",
            code="invalid_max_resource_size_mb",
            message=f"max_resource_size_mb 必须大于 0，当前为 {value}",
        )]
    return []


def validate_setting(setting: SettingConfig | None = None) -> list[ConfigValidationIssue]:
    """全量校验配置（step2 §5.1）：一次收集**全部**问题，不遇错即停。

    校验项与顺序：
      1. 基础 schema（`SettingConfig.model_validate`：字段类型、数值范围、`extra_params` 保留字、
         `workspace_root` 非 null）；
      2. 供应商与模型重名（`llm_providers` 下 name 不重复；同一供应商下 models 的 name 不重复）；
      3. 默认模型槽位引用（primary / lite / advanced / vision 必须匹配 `模型名@供应商名`）；
      4. 语言枚举（`SUPPORTED_LANGUAGES`）；
      5. 三方搜索服务密钥（启用中的服务必须配置 `api_key`）；
      6. 监听地址与端口（`bind_host` 非空、`bind_port` 为 1..65535 的整数）；
      7. 访问认证口令（`auth.enabled` 时 `auth.token` 非空）；
      8. `max_resource_size_mb > 0`。

    返回空列表表示配置合法；`setting` 缺省取当前已加载的已保存配置。**只读**：不改 `setting`。
    """
    resolved = _resolve_setting(setting)
    issues: list[ConfigValidationIssue] = []
    issues.extend(_schema_issues(resolved))
    issues.extend(_duplicate_name_issues(resolved.llm_providers))
    issues.extend(_model_slot_issues(resolved.llm_providers, resolved.default_models))
    if not isinstance(resolved.language, str) or resolved.language not in SUPPORTED_LANGUAGES:
        issues.append(ConfigValidationIssue(
            path="language",
            code="unsupported_language",
            message=f"不支持的语言：{resolved.language!r}，可选值：{sorted(SUPPORTED_LANGUAGES)}",
        ))
    issues.extend(_third_party_key_issues(resolved.third_party_services))
    issues.extend(_network_bind_issues(resolved.bind_host, resolved.bind_port))
    issues.extend(_auth_issues(resolved.auth.enabled, resolved.auth.token))
    issues.extend(_max_resource_size_issues(resolved))
    return issues


# ---------------------------------------------------------------------------
# LLM 连通性测试（#664 T2：step2 §5.2）
# ---------------------------------------------------------------------------

#: `config test` 响应预览的最大字符数（超出截断并追加省略号）。
LLM_TEST_PREVIEW_MAX_LEN = 200

#: `config test` 目标格式非法时的提示（两种合法写法，step2 §5.2）。
INVALID_TEST_TARGET_HINT = (
    "支持两种写法：<模型名>@<供应商名>（如 glm-5.4@default）"
    "或 llm_providers.<供应商名>（如 llm_providers.default）"
)


async def test_llm_service(provider: LlmProviderConfig, model: LlmModelConfig, protocol: str) -> dict:
    """LLM 连通性测试（自 `settingController._test_llm_service` 原样下沉）。

    走 `agent_probe_stream_with_tools` 探针：构造带工具声明的请求并流式聚合，返回模型名、
    响应文本、耗时与用量。异常原样抛出，由调用方决定如何包装（设置页 / console）。
    """
    url = get_provider_url(provider, LlmProtocol(protocol))
    request = llmApiUtil.build_agent_probe_request(
        model=model.name,
        extra_params=model.extra_params,
    )

    start_time = time.monotonic()
    response = await llmApiUtil.send_request_stream(
        request,
        url,
        provider.api_key,
        custom_llm_provider=protocol,
        extra_headers=model.extra_headers,
    )
    duration_ms = int((time.monotonic() - start_time) * 1000)

    message = response.choices[0].message if response.choices else None
    response_text = ""
    if message:
        response_text = message.text_content() or ""
        # 有些模型把内容放在 reasoning_content 里
        if not response_text and message.reasoning_content:
            response_text = message.reasoning_content
        # 如果 content 为空但有 tool_calls，显示 tool_calls 信息
        if not response_text and message.tool_calls:
            tool_names = [tc.function_name for tc in message.tool_calls]
            response_text = f"[tool_calls] {', '.join(tool_names)}"

    return {
        "model": model.name,
        "response_text": response_text,
        "duration_ms": duration_ms,
        "usage": response.usage.model_dump() if response.usage else None,
        "test_mode": "agent_probe_stream_with_tools",
    }


def _invalid_test_target(target: str) -> ConfigServiceError:
    return ConfigServiceError(
        "invalid_test_target",
        f"测试目标写法不合法：{target!r}；{INVALID_TEST_TARGET_HINT}",
        target=target,
    )


def _resolve_test_target(
    setting: SettingConfig,
    target: str,
) -> tuple[LlmProviderConfig, LlmModelConfig, str | None]:
    """把 `config test <target>` 的目标解析成 `(provider, model, auto_selected_model)`。

    - 形态 B `llm_providers.<供应商名>` / `llm_providers["<供应商名>"]`：经路径解析器定位供应商，
      取该供应商下**第一个 `enabled == True`** 的模型（`auto_selected_model` 记其名称）；
    - 形态 A `<模型名>@<供应商名>`：按**最后一个 `@`** 切分（兼容模型名含 `@`），
      再查 `setting.find_provider` / `provider.find_model`；
    - 其他：`invalid_test_target`。

    目标解析错误抛 `ConfigServiceError`（`invalid_test_target` / `provider_not_found` /
    `model_not_found` / `no_enabled_model`）。
    """
    text = (target or "").strip()
    if not text:
        raise _invalid_test_target(target)

    looks_like_provider_path = (
        text == "llm_providers"
        or text.startswith("llm_providers.")
        or text.startswith("llm_providers[")
    )
    if looks_like_provider_path:
        try:
            segments = parse_config_path(text)
        except ConfigPathError as exc:
            raise _invalid_test_target(target) from exc
        if len(segments) != 2 or segments[0].key != "llm_providers":
            raise _invalid_test_target(target)
        provider_name = segments[1].key
        try:
            node = resolve_config_path(setting, segments)
        except ConfigPathError as exc:
            raise ConfigServiceError(
                "provider_not_found",
                f"未找到 LLM 供应商：{provider_name!r}",
                provider=provider_name,
            ) from exc
        if not isinstance(node, LlmProviderConfig):
            raise _invalid_test_target(target)
        enabled_models = [model for model in node.models if model.enabled]
        if not enabled_models:
            raise ConfigServiceError(
                "no_enabled_model",
                "该供应商下没有启用的模型，请改用 `config test <模型名>@<供应商名>` 指定模型",
                provider=node.name,
            )
        selected = enabled_models[0]
        return node, selected, selected.name

    if "@" in text:
        model_name, _, provider_name = text.rpartition("@")
        model_name = model_name.strip()
        provider_name = provider_name.strip()
        if not model_name or not provider_name:
            raise _invalid_test_target(target)
        provider = setting.find_provider(provider_name)
        if provider is None:
            raise ConfigServiceError(
                "provider_not_found",
                f"未找到 LLM 供应商：{provider_name!r}",
                provider=provider_name,
            )
        model = provider.find_model(model_name)
        if model is None:
            raise ConfigServiceError(
                "model_not_found",
                f"供应商「{provider_name}」下未找到模型：{model_name!r}",
                provider=provider_name,
                model=model_name,
            )
        return provider, model, None

    raise _invalid_test_target(target)


def _llm_response_preview(text: str, setting: SettingConfig) -> str:
    """响应预览：先做敏感值兜底脱敏，再按 `LLM_TEST_PREVIEW_MAX_LEN` 截断。"""
    sanitized = sanitize_error_message(text or "", setting)
    if len(sanitized) <= LLM_TEST_PREVIEW_MAX_LEN:
        return sanitized
    return sanitized[:LLM_TEST_PREVIEW_MAX_LEN] + "…"


async def test_llm_target(setting: SettingConfig | None, target: str) -> dict:
    """`config test <target>` 的业务层实现（step2 §5.2）。

    目标形态见 `_resolve_test_target`；目标解析错误抛 `ConfigServiceError`
    （`invalid_test_target` / `provider_not_found` / `model_not_found` / `no_enabled_model`）。

    返回：
      - 成功：`{"success": True, "provider", "model", "protocol", "duration_ms",
        "response_preview", "usage", "auto_selected_model"}`——`response_preview` 已脱敏并截断，
        `auto_selected_model` 在形态 B 为自动选用的模型名、形态 A 为 None；
      - LLM 请求本身失败：`{"success": False, "error_code": "llm_test_failed", "message": ...}`，
        `message` 经敏感值兜底脱敏，文本口径与设置页 `LlmTestHandler` 的 `str(e)` 一致。

    `setting` 缺省（None）取当前已加载配置。
    """
    resolved = _resolve_setting(setting)
    provider, model, auto_selected_model = _resolve_test_target(resolved, target)
    protocol = model.protocol.value

    try:
        result = await test_llm_service(provider, model, protocol)
    except Exception as exc:
        return {
            "success": False,
            "error_code": "llm_test_failed",
            "message": sanitize_error_message(str(exc), resolved),
            "provider": provider.name,
            "model": model.name,
            "protocol": protocol,
            "auto_selected_model": auto_selected_model,
        }

    return {
        "success": True,
        "provider": provider.name,
        "model": model.name,
        "protocol": protocol,
        "duration_ms": result.get("duration_ms"),
        "response_preview": _llm_response_preview(result.get("response_text", ""), resolved),
        "usage": result.get("usage"),
        "auto_selected_model": auto_selected_model,
    }
