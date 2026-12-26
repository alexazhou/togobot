"""`console` 的解析层：切词、认子命令、校验输入来源；路由与鉴权都不在这里。

选项白名单与开关集合均从 `ResolvedCommand`（由被转发工具的 JSON Schema 派生）自动派生，
不在此手写。权限也不在这里判，而是把调用转发给等价的原工具，由 `AgentToolRegistry.execute_tool_call`
统一鉴权，保证两条入口权限一致。

切词只用 `shlex`，不 `eval`、不调 shell；内联 JSON 与 `--from payload` 二选一且互斥。
选项名同时支持 kebab 形态与 `Arg.alias`，归一留给路由层。
"""

from __future__ import annotations

import shlex
from typing import Any, Optional, Protocol

from . import consoleCommands as cc


class CommandSpecLike(Protocol):
    """解析层用得到的命令面（结构匹配 `consoleRegistry.ResolvedCommand`）。

    为什么不直接 import `ResolvedCommand`：`consoleRegistry` 顶层就 import
    `consoleCommands`，解析层再反向依赖注册表会把包内 import 方向搞成环。P0 之后真正
    流进解析层的是 `ResolvedCommand`（它按契约兼容原 `CommandSpec` 的选项面，见其
    类 docstring），所以这里只声明**用得上的那几个成员**——两边不必为一个共同基类
    互相拉扯，mypy 用结构匹配就能对上（`consoleTool` 因此不再需要 `cast(Any, cmd)`）。
    """

    @property
    def key(self) -> str: ...

    @property
    def example(self) -> str: ...

    @property
    def option_tip(self) -> str: ...

    @property
    def options(self) -> tuple[str, ...]: ...

    @property
    def boolean_options(self) -> frozenset[str]: ...

    @property
    def option_kinds(self) -> dict[str, str]: ...

    @property
    def positional_param_names(self) -> frozenset[str]: ...

    def normalize_option(self, name: str) -> str: ...

# ---------------------------------------------------------------------------
# 解析
# ---------------------------------------------------------------------------

class ConsoleError(Exception):
    """console 层的结构化错误。`code` 直接作为返回体的 `error_code`。"""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra


def _error_payload(exc: ConsoleError) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "success": False,
        "error_code": exc.code,
        "message": exc.message,
    }
    payload.update(exc.extra)
    return payload


def _tokenize(command: str) -> list[str]:
    try:
        return shlex.split(command, posix=True)
    except ValueError as exc:  # 未闭合引号等
        raise ConsoleError(
            "invalid_command_syntax",
            f"命令引号/转义不合法：{exc}",
            example="dept ls",
        ) from exc


#: 全局「请求帮助」开关：`--help` / `-h` 可以出现在任何位置，命中即短路返回帮助且不占用选项白名单。
#:
#: 为什么保留裸 `help` 命令：`help task update` 这种「先看命令再问细节」的写法既有
#: 用例与提示词都在用；`--help` 是给「已经把命令敲到一半」的场景。
HELP_FLAGS = ("--help", "-h")


_TRUE_VALUES = frozenset({"true", "1", "yes", "on"})
_FALSE_VALUES = frozenset({"false", "0", "no", "off"})


def parse_boolean_value(raw: str, *, name: str, command: str) -> bool:
    """`--flag=<文本>` 的布尔解析。

    裸 `--flag` 是 True；显式 `=false` 必须真的关闭（`role update` 的
    `overwrite` 依赖这一点，否则写了 false 反而被当成 true）。
    """
    normalized = raw.strip().lower()
    if normalized in _TRUE_VALUES:
        return True
    if normalized in _FALSE_VALUES:
        return False
    raise ConsoleError(
        "invalid_option_value",
        f"--{name} 只接受 true/false（也接受 1/0、yes/no、on/off），收到 {raw!r}。",
        example=f"{command} --{name} false",
    )


def positional_option_hint(spec: CommandSpecLike, name: str, value: str) -> str:
    """位置槽参数被写成 `--选项` 时的等价写法提示（唯一文案来源）。

    位置槽参数不在选项白名单中，会先命中 `unknown_option`，因此在此给出等价位置写法提示。
    """
    text = str(value).strip()
    quoted = f"'{text}'" if (not text or " " in text) else text
    return (
        f"。注意：--{cc.to_kebab(name)} 是定位参数，`{spec.key}` 的定位只接受位置参数形态"
        f"（不接受 --选项 写法）；等价写法：`{spec.key} {quoted}`"
        f"（其余 --选项 照原样保留在命令尾部）"
    )


def _unknown_option_error(spec: CommandSpecLike, name: str, *, value: str | None = None) -> ConsoleError:
    """未知选项 / 「位置参数被写成选项」的唯一构造点。

    示例与领域说明都来自命令自己（`ResolvedCommand.example` / `option_tip`）——没有
    example 的命令只报「未知选项：--x。」，不借用其他命令的文案。
    `value` 非空且命中的是该命令的位置槽参数时，追加 `positional_option_hint` 的等价写法，
    错误码仍保持 `unknown_option`。
    """
    hint = ""
    if value is not None and spec.normalize_option(name) in spec.positional_param_names:
        hint = positional_option_hint(spec, name, value)
    # hint 自带句读（「。注意：…」），拼装时不能再补一个句号，否则出现「：--dept-id。。注意」。
    unknown_text = f"未知选项：--{name}" + (hint if hint else "。")
    if not spec.example:
        # 无示例可给的命令：只报名字（`example=spec.key` 保留）。
        return ConsoleError("unknown_option", unknown_text, example=spec.key)
    return ConsoleError(
        "unknown_option",
        f"{unknown_text}{spec.option_tip or ''}正确调用：\n  {spec.example}",
        example=spec.example,
    )


def _parse_options(
    spec: CommandSpecLike, tokens: list[str]
) -> tuple[list[str], dict[str, Any], str | None]:
    """把 token 拆成 (位置参数, 选项, 输入来源)；`--from` 单独提取，不进 `options`。

    同一个选项重复出现不能直接覆盖，否则前一个值被悄悄丢掉；别名与真名混写（`--kw a --title_keyword b`）还要归一，不然转发参数里会留两个同义键。去重按换算后的目标名计数：数组型按出现顺序聚合、标量型报 `duplicate_option`、布尔开关幂等（末次生效），聚合键取首次写下的原名。

    别在这里拆逗号：CSV 拆分与去重保序由 `consoleTool._split_csv` 做，本层只把每次出现的原始字符串按顺序存进列表。
    """
    positional: list[str] = []
    options: dict[str, Any] = {}
    input_source: str | None = None

    boolean_options = spec.boolean_options
    allowed = spec.options
    kinds = spec.option_kinds
    #: 归一后的目标名 → `options` 里实际使用的键（首次写下的原名）
    first_name: dict[str, str] = {}

    def _store(name: str, value: Any) -> None:
        """把一次出现的选项值落到 `options`（重复语义见本函数 docstring）。"""
        target = spec.normalize_option(name)
        kind = kinds.get(target) or kinds.get(name) or "string"
        existing = first_name.get(target)
        if existing is None:
            first_name[target] = name
            options[name] = value
            return
        if kind == "array":
            current = options[existing]
            options[existing] = [current, value] if not isinstance(current, list) else current + [value]
            return
        if kind == "boolean":
            options[existing] = value
            return
        # 这里 kind 一定是标量（数组型已聚合、布尔型已幂等），
        # 只提示原因与改法、不给 `suggestion` 字段（标量不适用逗号/重复写法）。
        raise ConsoleError(
            "duplicate_option",
            # 展示 kebab 归一名：兼容旧下划线写法但报错统一提示主形态。
            f"--{cc.to_kebab(target)} 重复出现：它是 {kind} 型**标量**参数，只能给一次；"
            f"后一次会覆盖前一次、静默丢掉数据，因此直接拒绝。"
            f"请检查是否多写（只有数组型参数支持逗号分隔或重复出现并按顺序聚合）。",
            option=target,
            kind=kind,
        )

    idx = 0
    while idx < len(tokens):
        token = tokens[idx]
        if token.startswith("--"):
            name, sep, inline_value = token[2:].partition("=")
            name = name.strip()
            if name == "from":
                value = inline_value or (tokens[idx + 1] if idx + 1 < len(tokens) else "")
                if not value:
                    raise ConsoleError(
                        "missing_argument",
                        "--from 需要一个来源值，正确写法：--from payload",
                        example=f"{spec.key} --from payload",
                    )
                if not sep:
                    idx += 1
                input_source = value.strip()
                idx += 1
                continue
            if name not in allowed:
                raise _unknown_option_error(spec, name)
            # 位置槽参数被写成 `--选项` 一律拒绝，并取出值以给出等价位置写法提示；
            # 若位置参数已给出则交由后续冲突检查报 `ambiguous_input_source`。
            if not positional and spec.normalize_option(name) in spec.positional_param_names:
                raw_value = inline_value if sep else (tokens[idx + 1] if idx + 1 < len(tokens) else "")
                raise _unknown_option_error(spec, name, value=raw_value)
            if name in boolean_options:
                _store(
                    name,
                    parse_boolean_value(inline_value, name=name, command=spec.key)
                    if sep
                    else True,
                )
                idx += 1
                continue
            if sep:
                _store(name, inline_value)
                idx += 1
                continue
            if idx + 1 >= len(tokens):
                raise ConsoleError(
                    "missing_argument",
                    f"--{cc.to_kebab(name)} 需要一个值",
                    example=f"{spec.key} ... --{cc.to_kebab(name)} <值>",
                )
            _store(name, tokens[idx + 1])
            idx += 2
            continue
        positional.append(token)
        idx += 1

    return positional, options, input_source


# ---------------------------------------------------------------------------
# 配置输入（内联 JSON + --from payload）
# ---------------------------------------------------------------------------

def _resolve_input_payload(
    config_tokens: list[str],
    payload: dict[str, Any] | None,
    *,
    input_source: str | None,
    command_key: str,
) -> dict[str, Any]:
    """按 D1 与 CC3 解析配置输入，返回最终的 JSON object。

    `config_tokens` 是**已经剥掉 target** 的位置参数（create 的全部、update 的第 1 位
    之后）；调用方负责切分，本函数不再需要构造一个临时的包装对象来「跳过
    target」——那层克隆只是把同一件事又描述了一遍。

    四种情形**必须严格区分**（含糊报「解析失败」等于让模型没法自查）：
    - `--from payload` + 无 payload → `missing_payload`
    - `--from payload` + 内联 JSON 同时出现 → `ambiguous_input_source`
    - 未用 `--from` 却传了 payload → `ambiguous_input_source`
    - `--from local:...` / heredoc → `unsupported_input_source`（v1 明确不支持）
    """
    if input_source is not None:
        normalized = input_source.strip()
        if normalized.startswith("local:"):
            raise ConsoleError(
                "unsupported_input_source",
                "v1 暂不支持 local:<path> 文件来源；请改用内联 JSON 或 --from payload。",
                supported=list(cc.SUPPORTED_FROM_SOURCES),
            )
        if normalized.startswith("<<"):
            raise ConsoleError(
                "unsupported_input_source",
                "v1 暂不支持 heredoc 多行输入；请改用内联 JSON 或 --from payload。",
                supported=list(cc.SUPPORTED_FROM_SOURCES),
            )
        if normalized != "payload":
            raise ConsoleError(
                "unsupported_input_source",
                f"未知的输入来源：{normalized!r}；v1 只支持 payload。",
                supported=list(cc.SUPPORTED_FROM_SOURCES),
            )
        # --from payload
        if config_tokens:
            raise ConsoleError(
                "ambiguous_input_source",
                "--from payload 与内联 JSON 不能同时使用。",
                example=f"{command_key} --from payload   （配置放 payload 字段）",
            )
        if payload is None:
            raise ConsoleError(
                "missing_payload",
                "使用 --from payload 时必须在 payload 字段提供配置对象。",
                example=f"{command_key} --from payload",
            )
        return _require_json_object(payload)

    # 未使用 --from
    if payload is not None:
        raise ConsoleError(
            "ambiguous_input_source",
            "提供了 payload 但命令没有用 --from payload；请二选一。",
            example=f"{command_key} --from payload   或   {command_key} '{{...}}'",
        )

    if not config_tokens:
        # 没有配置输入在解析层是合法的：create/update 都可以只用 `--选项`。
        # 「create 连选项也没有」= `missing_input_source`、「update 没有动作」=
        # `no_update_action`，都属于**命令的业务语义**，由路由层判定 —— 解析层只回答
        # 「输入来源是否合法」，不认识某条命令需要哪些字段。
        return {}
    if len(config_tokens) > 1:
        raise ConsoleError(
            "ambiguous_input_source",
            f"只能提供一个配置输入，收到 {len(config_tokens)} 段：{config_tokens!r}",
        )
    raw = config_tokens[0]
    if raw.lstrip().startswith("<<"):
        raise ConsoleError(
            "unsupported_input_source",
            "v1 暂不支持 heredoc 多行输入；请改用内联 JSON 或 --from payload。",
            supported=list(cc.SUPPORTED_FROM_SOURCES),
        )
    return _parse_inline_json(raw)


def _parse_inline_json(raw: str) -> dict[str, Any]:
    import json as _json

    try:
        data = _json.loads(raw)
    except _json.JSONDecodeError as exc:
        raise ConsoleError(
            "invalid_source_json",
            f"内联 JSON 解析失败：{exc.msg}（第 {exc.lineno} 行第 {exc.colno} 列）",
            example="dept create '{\"name\":\"x\",\"responsibility\":\"y\"}'",
        ) from exc
    return _require_json_object(data)


def _require_json_object(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise ConsoleError(
            "invalid_payload_field",
            f"配置必须是 JSON object，收到 {type(data).__name__}。",
        )
    return data


# 目标定位全部由 `Arg.positional` / `Target` 声明、`consoleTool` 的流水线一处翻译成
# 工具参数；同名消歧已下沉到 `tools.update_agent`（工具层对直接调用同样生效）。
# `console*` 各模块不再 import `dal`。
