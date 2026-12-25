"""Console 配置只读命令（`config` 命令组 Phase 1，#665 T3）。

设计依据：`docs/design/2026-12-09-console-config/step2_technical.md` §6。

4 个工具全部 `ToolVisibility.CONSOLE_ONLY`（只从 console `config ...` 可达、不进入模型顶层
工具表），且不声明 `self_interrupt`（只读命令不触发 turn 自中断）。本模块只是薄封装：
查询 / 路径解析 / 脱敏 / 校验 / LLM 测试全部在 `service.configService`（T1、T2），这里只做
「参数 → configService 只读 API → 工具返回体」与文本 / 结构化输出格式化：

- `config ls`       → `config_ls`：`configService.list_config`，文本或 `--json` 结构化输出；
- `config get <path>` → `config_get`：`configService.get_config`，返回 `path` / `value` / `source`；
- `config validate` → `config_validate`：`configService.validate_setting`，返回 `valid` / `issues`；
- `config test <target>` → `config_test`：`configService.test_llm_target`。

**只读**：不写盘、不改内存里的配置、不触发 reload。错误码取自 `configService` 的结构化异常
`code`（`unknown_config_section` / `invalid_config_path` / `config_path_not_found` /
`invalid_test_target` / `provider_not_found` / `model_not_found` / `no_enabled_model` /
`llm_test_failed`），失败体统一 `{"success": False, "error_code", "message", ...extra}`。
"""

from __future__ import annotations

from typing import Any, Optional, Sequence

from constants import ToolVisibility
from service import configService

from .toolSpec import Arg, ConsoleCommand, Target, tool

__all__ = ["config_get", "config_ls", "config_test", "config_validate"]


# ---------------------------------------------------------------------------
# 返回体构造
# ---------------------------------------------------------------------------


def _error_payload(exc: configService.ConfigServiceError) -> dict:
    """`ConfigServiceError` → 工具失败体：`error_code` 沿用服务层 code，extra 原样带出。

    `message` 过一遍 `sanitize_error_message`（step2 §4.2）：正常情况下服务层文案不含值，
    这里是兜底 —— 若未来某条错误文案拼进了异常原文，也不至于把密钥带出去。
    """
    payload: dict[str, Any] = {
        "success": False,
        "error_code": exc.code,
        "message": configService.sanitize_error_message(exc.message),
    }
    for key, value in exc.extra.items():
        if key not in payload:
            payload[key] = value
    return payload


def _entry_to_dict(entry: configService.ConfigEntry) -> dict:
    return {"path": entry.path, "value": entry.value, "source": entry.source}


def _section_to_dict(section: configService.ConfigSection) -> dict:
    return {
        "name": section.name,
        "kind": section.kind,
        "entries": [_entry_to_dict(entry) for entry in section.entries],
    }


#: 一层缩进（`config ls` 文本模式：#736 起按「列表项分组」而非路径段数缩进）。
_INDENT_UNIT = "  "

#: 敏感项未设置时的文本（已设置统一 `configService.MASKED_PLACEHOLDER`）。
_UNSET_SENSITIVE_TEXT = "<未设置>"


def _format_masked_value_text(value: Any) -> str:
    """文本模式的值：敏感项统一 `***`（与 `MASKED_PLACEHOLDER` 对齐），其余沿用服务层口径。

    点分敏感项（`api_key` / `token` / `extra_headers` 单项）与整张 `extra_headers` 都是
    `mask_config_tree` 产出的脱敏对象，这里一律出 `***`，不再出 `<已设置>` /
    `<已设置（N 项：...）>`（#736 范式 5）。
    """
    if isinstance(value, dict) and value.get("sensitive") is True:
        return configService.MASKED_PLACEHOLDER if value.get("is_set") else _UNSET_SENSITIVE_TEXT
    return configService.format_config_value_text(value)


def _is_empty_value(value: Any) -> bool:
    """「空值」判据：敏感项看 `is_set`，容器看是否为空，标量看 `None` / 空串。

    只用来判「`default` 来源是否还值得打印」（#736 范式 3）；`False` / `0` 不算空。
    """
    if isinstance(value, dict):
        if value.get("sensitive") is True:
            return not value.get("is_set")
        return not value
    if isinstance(value, (list, tuple, str)):
        return not value
    return value is None


def _render_section_lines(section: configService.ConfigSection) -> list[str]:
    """把一个分段渲染成 `config ls` 文本行——五条通用范式，零特判（#736）。

    1. **剥段名前缀**：分段头 `[<section>]` 已标明分段，行内路径去掉第 1 段 `<section>`；
    2. **列表项抽作分组标题**：按 `name` 寻址的模型列表项（`llm_providers.<供应商>`、
       `...models.<模型>`）单独出一行 `<相对路径>:`，其下字段再内缩一层、只写相对该列表项的
       字段路径；列表项自身的 `name` 叶不再重复打印（它就是分组标题）；
    3. **隐藏空默认**：`source == default` 且值为空（`None` / `{}` / `[]` / `""` / 未设置
       敏感项）的行不打印；
    4. **只标 `[default]`**：`custom` 不带尾标，只有落到系统默认值的非空项标 `  [default]`；
    5. **敏感项出 `***`**（`_format_masked_value_text`）。

    缩进只由「分组层级」决定（分组行 = 父层级 + 1，其字段再 + 1），不再按路径段数叠加。
    """
    lines = [f"[{section.name}]"]
    #: 当前已打开的分组链（每个元素是该列表项相对分段根的段 key 元组，由外到内）。
    open_groups: list[tuple[str, ...]] = []
    for entry in section.entries:
        if entry.source == configService.SOURCE_DEFAULT and _is_empty_value(entry.value):
            continue
        segments = configService.parse_config_path(entry.path)
        stripped = 1 if len(segments) > 1 and segments[0].key == section.name else 0
        segments = segments[stripped:]
        item_indexes = [
            index - stripped for index in configService.model_list_item_indexes(entry.path)
        ]
        if item_indexes and item_indexes[-1] == len(segments) - 2 and segments[-1].key == "name":
            continue
        chain = [tuple(segment.key for segment in segments[: index + 1]) for index in item_indexes]
        shared = 0
        while shared < len(open_groups) and shared < len(chain) and open_groups[shared] == chain[shared]:
            shared += 1
        open_groups = open_groups[:shared]
        for depth in range(shared, len(chain)):
            parent_end = item_indexes[depth - 1] + 1 if depth else 0
            label = configService.format_config_path(segments[parent_end : item_indexes[depth] + 1])
            lines.append(f"{_INDENT_UNIT * (depth + 1)}{label}:")
            open_groups.append(chain[depth])
        field_start = item_indexes[-1] + 1 if item_indexes else 0
        value_text = _format_masked_value_text(entry.value)
        suffix = "  [default]" if entry.source == configService.SOURCE_DEFAULT else ""
        lines.append(
            f"{_INDENT_UNIT * (len(chain) + 1)}"
            f"{configService.format_config_path(segments[field_start:])} = {value_text}{suffix}"
        )
    return lines


def _render_sections_text(sections: Sequence[configService.ConfigSection]) -> str:
    """`config ls` 文本模式：分段之间空行分隔，段内走 `_render_section_lines` 的分组缩进。"""
    lines: list[str] = []
    for index, section in enumerate(sections):
        if index:
            lines.append("")
        lines.extend(_render_section_lines(section))
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 工具声明（CONSOLE_ONLY；不声明 self_interrupt）
# ---------------------------------------------------------------------------


@tool(
    visibility=ToolVisibility.CONSOLE_ONLY,
    console=(
        ConsoleCommand(
            "config",
            "ls",
            args=(
                Arg(Target("section")),
                Arg(Target("json")),
            ),
        ),
    ),
)
def config_ls(section: Optional[str] = None, json: bool = False) -> dict:
    """列出当前生效的系统配置（敏感项已脱敏，只读）。

    按 `setting.json` 顶层分段分组：默认返回文本（分段头 `[<分段>]`，段内剥掉分段名前缀、
    列表项抽成分组行并内缩、隐藏空默认、只标 `[default]`、敏感项出 `***`）；
    `--json` 返回结构化 `sections`；`--section` 只看指定分段。

    Args:
        section: 只看指定分段：顶层分段名（llm_providers / default_models / context_config / availability_config / third_party_services / auth / demo_mode / dev）、general（顶层标量聚合视图）或具体顶层标量字段名（如 language）；省略表示全部分段。
        json: true 时返回结构化 JSON（`sections`，每项含 `name` / `kind` / `entries`，`entries` 每项含 `path` / `value` / `source`）；false（默认）返回分组文本。
    """
    try:
        sections = configService.list_config(section=section)
    except configService.ConfigServiceError as exc:
        return _error_payload(exc)

    if json:
        return {"success": True, "sections": [_section_to_dict(item) for item in sections]}
    return {"success": True, "message": _render_sections_text(sections)}


@tool(
    visibility=ToolVisibility.CONSOLE_ONLY,
    console=(
        ConsoleCommand(
            "config",
            "get",
            args=(Arg(Target("path"), required=True, positional=True),),
        ),
    ),
)
def config_get(path: str) -> dict:
    """按配置路径查询单个生效值（已脱敏）及其来源（custom / default）。

    路径直接对应 `setting.json` 结构：点号分隔；名称含点号等特殊字符时用下标写法，
    如 `llm_providers.default.models["glm-5.4"].protocol`。返回 `path` / `value` / `source`。

    Args:
        path: 配置路径，如 default_models.primary、language、llm_providers.default.api_key。
    """
    try:
        entry = configService.get_config(path)
    except configService.ConfigServiceError as exc:
        return _error_payload(exc)

    return {
        "success": True,
        "path": entry.path,
        "value": entry.value,
        "source": entry.source,
    }


@tool(
    visibility=ToolVisibility.CONSOLE_ONLY,
    console=(ConsoleCommand("config", "validate"),),
)
def config_validate() -> dict:
    """检查当前已保存配置的合法性（与设置页同一套校验规则，只读）。

    合法时返回 `valid: true` 与 message「配置合法」；不合法时一次列出全部问题：
    `issues` 每项含 `path` / `code` / `message`。
    """
    issues = configService.validate_setting()
    if not issues:
        return {"success": True, "valid": True, "issues": [], "message": "配置合法"}

    lines = [f"配置存在 {len(issues)} 项问题："]
    for index, issue in enumerate(issues, 1):
        lines.append(f"{index}. {issue.path}（{issue.code}）：{issue.message}")
    return {
        "success": True,
        "valid": False,
        "issues": [issue.to_dict() for issue in issues],
        "message": "\n".join(lines),
    }


@tool(
    visibility=ToolVisibility.CONSOLE_ONLY,
    console=(
        ConsoleCommand(
            "config",
            "test",
            args=(Arg(Target("target"), required=True, positional=True),),
        ),
    ),
)
async def config_test(target: str) -> dict:
    """测试指定模型或供应商的 LLM 连通性（与设置页「测试」按钮同一实现，只读）。

    目标两种写法：`<模型名>@<供应商名>`（如 `glm-5.4@default`），或
    `llm_providers.<供应商名>`（自动选该供应商下第一个启用的模型）。
    成功返回耗时与 `response_preview`（已脱敏截断）；失败返回 `error_code` 与原因。

    Args:
        target: 测试目标：`<模型名>@<供应商名>` 或 `llm_providers.<供应商名>`。
    """
    try:
        result = await configService.test_llm_target(None, target)
    except configService.ConfigServiceError as exc:
        return _error_payload(exc)

    if not result.get("success"):
        # 服务层已按设置页口径做过敏感值兜底脱敏与 error_code=llm_test_failed 标记。
        return result

    if result.get("auto_selected_model"):
        message = (
            f"使用第一个启用模型 {result.get('model')}@{result.get('provider')}："
            f"成功（耗时 {result.get('duration_ms')}ms）"
        )
    else:
        message = f"成功（耗时 {result.get('duration_ms')}ms）"
    return {**result, "message": message}
