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


def _format_entry_line(entry: configService.ConfigEntry) -> str:
    """一行：`<路径> = <脱敏值>  [custom|default]`，按路径深度缩进（step2 §6.2）。

    缩进只用规范路径的段数（`parse_config_path` 与 `format_config_path` 互逆）——
    供应商字段 2 段、模型字段 5 段（含 `models` 与模型名），列表型分段因此「按供应商与
    模型缩进展开」；`general` / 标量段的字段 1 段，统一一级缩进。
    """
    depth = len(configService.parse_config_path(entry.path))
    value_text = configService.format_config_value_text(entry.value)
    return f"{'  ' * depth}{entry.path} = {value_text}  [{entry.source}]"


def _render_sections_text(sections: Sequence[configService.ConfigSection]) -> str:
    """`config ls` 文本模式：按分段分组，每行 `<路径> = <脱敏值>  [custom|default]`。"""
    lines: list[str] = []
    for index, section in enumerate(sections):
        if index:
            lines.append("")
        lines.append(f"[{section.name}]")
        lines.extend(_format_entry_line(entry) for entry in section.entries)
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

    按 `setting.json` 顶层分段分组：默认返回文本（每行 `<路径> = <脱敏值>  [custom|default]`），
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
