"""#666 T4：`config` 命令组 Console 集成测试（step3_tasks.md §4.2）。

走**真入口** `console("config ...")` → 拦下 `ForwardToolCall` → 调第 2 跳的目标工具函数
（与 `test_create_task_folder_console.py` 同口径），覆盖：

- Console 路由与输出：`config ls`（文本 / `--section` / `--json`）、`config get`（标量 / 敏感叶 /
  父对象 / 带点号模型名的下标写法）、`config validate`（合法 + 非法一次列全）、`config test`
  （成功两种文案 + 失败体透传）；
- 错误码：`unknown_config_section` / `invalid_config_path` / `config_path_not_found` /
  `invalid_test_target` / `provider_not_found` / `model_not_found` / `no_enabled_model` /
  `llm_test_failed`；
- 脱敏：任何输出里都不出现样例配置埋的敏感明文；
- Help 与自中断：`help` 摘要含 `config`，`help config` / `config get --help` 正常渲染，
  全部 `config` 命令 `console_triggers_self_interrupt` 为 False；
- 只读不变性：跑完所有命令后 `setting.json` 文件字节与内存 `setting` 均无任何变更。
"""

from __future__ import annotations

import hashlib
import importlib
import inspect
import json
from typing import Any

import pytest

from constants import ToolVisibility
from exception import ForwardToolCall
from service import configService as config_service
from service.agentService import toolRegistry
from service.funcToolService import core as funcCore
from service.funcToolService.configTool import (
    config_get,
    config_ls,
    config_test,
    config_validate,
)
from service.funcToolService.consoleTool import console, console_triggers_self_interrupt
from service.roomService.core import ToolCallContext
from util import configUtil, llmApiUtil
from util.configUtil.configTypes import SettingConfig

#: 样例配置里埋的敏感值：任何输出 / 错误文本里都**绝不能**出现明文。
SECRET_VALUES = (
    "auth-token-secret-123",
    "deepseek-secret-key-123",
    "sk-provider-secret-123",
    "Bearer header-secret-123456",
    "sk-dotted-provider-secret",
    "sk-off-provider-123456",
)

CTX = ToolCallContext(team_id=2, agent_id=7)

_TOOLS = {
    "config_ls": config_ls,
    "config_get": config_get,
    "config_validate": config_validate,
    "config_test": config_test,
}


# --------------------------------------------------------------------------- #
# 造数与夹具：真写一份 setting.json 到 tmp_path 并 `configUtil.load`（只读，不落盘写）
# --------------------------------------------------------------------------- #

def _setting_dict(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "version": "v2",
        "language": "en",
        "bind_host": "0.0.0.0",
        "bind_port": 8180,
        "max_resource_size_mb": 50,
        "auth": {"enabled": True, "token": "auth-token-secret-123"},
        "third_party_services": {
            "deepseek": {"enabled": True, "api_key": "deepseek-secret-key-123"},
            "xiaomi_mimo": {"enabled": False, "api_key": ""},
        },
        "default_models": {"primary": "glm-5.4@default"},
        "llm_providers": [
            {
                "name": "default",
                "type": "openai",
                "api_key": "sk-provider-secret-123",
                "urls": {"openai": "https://api.example.com/v1/chat/completions"},
                "models": [
                    {
                        "name": "glm-5.4",
                        "protocol": "openai",
                        "enabled": True,
                        "temperature": 0.4,
                        "extra_headers": {
                            "User-Agent": "opencode",
                            "Authorization": "Bearer header-secret-123456",
                        },
                        "context_config": {"context_window_tokens": 111111},
                    },
                    {
                        "name": "plain-model",
                        "protocol": "openai",
                        "enabled": False,
                        "input": ["text", "image"],
                    },
                ],
            },
            {
                "name": "my.provider",
                "type": "anthropic",
                "api_key": "sk-dotted-provider-secret",
                "urls": {"anthropic": "https://api.example.com/v1/messages"},
                "models": [{"name": "claude-3.5-sonnet", "protocol": "anthropic"}],
            },
            {
                "name": "off-prov",
                "type": "openai",
                "api_key": "sk-off-provider-123456",
                "urls": {"openai": "https://api.example.com/v1/chat/completions"},
                "models": [{"name": "off-model", "protocol": "openai", "enabled": False}],
            },
        ],
    }
    data.update(overrides)
    return data


def _load_setting(tmp_path, data: dict[str, Any]) -> None:
    (tmp_path / "setting.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    configUtil.load(str(tmp_path))


@pytest.fixture
def loaded_config(tmp_path):
    """把样例配置写进 tmp_path 并 load 进内存；用例结束恢复进程级配置缓存。"""
    saved = {
        name: getattr(configUtil, name)
        for name in ("_cached_app_config", "_cached_config_dir", "_cached_preset_dir")
    }
    _load_setting(tmp_path, _setting_dict())
    try:
        yield tmp_path
    finally:
        for name, value in saved.items():
            setattr(configUtil, name, value)


def _assert_no_secret_leak(payload: Any) -> None:
    blob = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, default=str)
    leaked = [secret for secret in SECRET_VALUES if secret in blob]
    assert not leaked, f"输出里出现敏感明文：{leaked}"


async def _run_console(command: str) -> tuple[str, dict[str, Any], dict[str, Any]]:
    """真入口 `console(...)` → 拦下 `ForwardToolCall` → 调第 2 跳目标工具函数。

    返回 `(转发目标工具名, 转发参数, 工具返回体)`。`console()` 不抛 `ForwardToolCall`
    就直接返回（说明命令被短路：help / 解析报错）会当场失败 —— 这几条命令必须走转发。
    """
    with pytest.raises(ForwardToolCall) as caught:
        await console(command, _context=CTX)
    forward = caught.value
    func = _TOOLS.get(forward.tool_name)
    assert func is not None, f"转发到了非 config 工具：{forward.tool_name}"
    result = func(**dict(forward.tool_args))
    if inspect.isawaitable(result):
        result = await result
    assert isinstance(result, dict)
    return forward.tool_name, dict(forward.tool_args), result


# --------------------------------------------------------------------------- #
# 可见性：4 个工具 CONSOLE_ONLY，不进模型顶层工具表
# --------------------------------------------------------------------------- #

def test_config_tools_are_console_only_and_not_exposed() -> None:
    funcCore.load_func_tools()
    registry = toolRegistry.AgentToolRegistry()
    for tool in funcCore.get_all_tools(include_container_tools=True):
        registry.register(tool, funcCore.run_tool_call)
    exposed = {item.function.name for item in funcCore.get_tools()}
    for name in _TOOLS:
        registered = registry.get_registered_tool(name)
        assert registered is not None, name
        assert registered.effective_visibility == ToolVisibility.CONSOLE_ONLY, name
        assert name not in exposed, name


# --------------------------------------------------------------------------- #
# config ls：文本 / --section / --json
# --------------------------------------------------------------------------- #

async def test_console_config_ls_text_via_two_hops(loaded_config) -> None:
    target, args, result = await _run_console("config ls")
    assert target == "config_ls"
    assert args == {}
    assert result["success"] is True
    message = result["message"]
    assert isinstance(message, str) and message

    # 按 setting.json 顶层分段分组
    lines = message.splitlines()
    assert "[llm_providers]" in lines
    assert "[auth]" in lines
    assert "[default_models]" in lines
    assert "[third_party_services]" in lines
    # #736 范式 1：分段头已标明分段，段内路径不再重复 `<section>.` 前缀
    assert not any(line.strip().startswith(("llm_providers.", "default_models.")) for line in lines)
    # #736 范式 2：按 name 寻址的模型列表项抽作分组行，其下只写相对该列表项的字段路径
    assert "  default:" in lines
    assert '    models["glm-5.4"]:' in lines
    assert "    models.plain-model:" in lines
    assert "    type = openai" in lines
    assert "      protocol = openai" in lines
    assert "    urls.openai = https://api.example.com/v1/chat/completions" in lines
    # 列表项自身的 `name` 叶不再重复打印（它就是分组标题）
    assert "name = glm-5.4" not in message and "name = default" not in message
    # #736 范式 3：空默认值不打印（plain-model 未设 temperature / 所有模型未设 thinking_default）
    assert "temperature = 0.4" in message  # glm-5.4 显式设了 → 仍打印（custom，无尾标）
    assert message.count("temperature") == 1  # plain-model 的空默认不打印
    assert "thinking_default" not in message
    assert "context_config" in message  # glm-5.4 设了模型级 context_config → 仍打印
    assert "plain-model" in message
    # #736 范式 4：custom 不带尾标，只有落到默认值的非空项标 `  [default]`
    assert "    enable = true  [default]" in lines
    assert "[custom]" not in message
    # #736 范式 5：敏感项统一 `***`（不再 `<已设置>`，也不列 header 键名）
    assert "    api_key = ***" in lines
    assert "  token = ***" in lines
    assert "      extra_headers = ***" in lines
    assert "<已设置>" not in message
    assert "Authorization" not in message and "User-Agent" not in message
    # 两种来源标记都按新口径出现（判据不能只靠个别行）
    assert "[default]" in message
    # 缩进只按分组层级展开（分段字段 2 空格、列表项字段 4、嵌套模型字段 6）
    indent = {line.strip(): len(line) - len(line.lstrip(" ")) for line in lines if line.strip()}
    assert indent["language = en"] == 2
    assert indent["default:"] == 2
    assert indent["type = openai"] == 4
    assert indent['models["glm-5.4"]:'] == 4
    assert indent["protocol = openai"] == 6

    _assert_no_secret_leak(result)


async def test_console_config_ls_section_json_via_two_hops(loaded_config) -> None:
    target, args, result = await _run_console("config ls --section llm_providers --json")
    assert target == "config_ls"
    assert args == {"section": "llm_providers", "json": True}
    assert result["success"] is True
    assert "message" not in result
    sections = result["sections"]
    assert [section["name"] for section in sections] == ["llm_providers"]
    entries = sections[0]["entries"]
    assert entries and all(set(entry) == {"path", "value", "source"} for entry in entries)
    by_path = {entry["path"]: entry for entry in entries}
    # 敏感项是脱敏对象，不是明文
    assert by_path["llm_providers.default.api_key"]["value"] == {"sensitive": True, "is_set": True}
    assert by_path['llm_providers.default.models["glm-5.4"].extra_headers']["value"] == {
        "sensitive": True,
        "is_set": True,
        "keys": ["Authorization", "User-Agent"],
    }
    assert by_path["llm_providers.default.name"] == {
        "path": "llm_providers.default.name",
        "value": "default",
        "source": "custom",
    }
    assert by_path["llm_providers.default.enable"]["source"] == "default"
    _assert_no_secret_leak(result)


async def test_console_config_ls_unknown_section_maps_error_code(loaded_config) -> None:
    target, args, result = await _run_console("config ls --section nope")
    assert target == "config_ls"
    assert args == {"section": "nope"}
    assert result["success"] is False
    assert result["error_code"] == "unknown_config_section"
    # 附合法取值（extra 原样带出）
    assert "llm_providers" in result["message"]
    assert "sections" in result


# --------------------------------------------------------------------------- #
# config get：标量 / 敏感叶 / 父对象 / 带点号模型名 / 两类路径错误
# --------------------------------------------------------------------------- #

async def test_console_config_get_scalar_via_two_hops(loaded_config) -> None:
    target, args, result = await _run_console("config get default_models.primary")
    assert target == "config_get"
    assert args == {"path": "default_models.primary"}
    assert result == {
        "success": True,
        "path": "default_models.primary",
        "value": "glm-5.4@default",
        "source": "custom",
    }


async def test_console_config_get_masks_leaf_and_parent_objects(loaded_config) -> None:
    _, _, leaf = await _run_console("config get llm_providers.default.api_key")
    assert leaf["success"] is True
    assert leaf["value"] == {"sensitive": True, "is_set": True}
    _assert_no_secret_leak(leaf)

    _, _, parent = await _run_console("config get llm_providers.default")
    assert parent["success"] is True
    assert parent["path"] == "llm_providers.default"
    assert isinstance(parent["value"], dict)
    assert parent["value"]["api_key"] == {"sensitive": True, "is_set": True}
    model = next(m for m in parent["value"]["models"] if m["name"] == "glm-5.4")
    assert model["extra_headers"] == {
        "sensitive": True,
        "is_set": True,
        "keys": ["Authorization", "User-Agent"],
    }
    _assert_no_secret_leak(parent)


async def test_console_config_get_dotted_model_name_with_quoted_path(loaded_config) -> None:
    """名称含 `.` 的模型：下标写法要**用单引号包住整条路径**。

    `console` 的参数分词是 `shlex.split(posix=True)`（shell 语义）：直接写
    `...models["glm-5.4"].protocol` 会被 shell 吃掉双引号、变成 `models[glm-5.4]`，
    配置路径解析器按设计（step2 §3.1）要求下标名必须带引号 ⇒ `invalid_config_path`。
    用单引号把整条路径包起来，双引号才能原样落到路径里。
    """
    _, args, result = await _run_console(
        """config get 'llm_providers.default.models["glm-5.4"].protocol'"""
    )
    assert args == {"path": 'llm_providers.default.models["glm-5.4"].protocol'}
    assert result["success"] is True
    assert result["value"] == "openai"
    assert result["path"] == 'llm_providers.default.models["glm-5.4"].protocol'

    # 带点号的供应商名同样可用
    _, _, provider = await _run_console("""config get 'llm_providers["my.provider"].name'""")
    assert provider["success"] is True
    assert provider["value"] == "my.provider"


async def test_console_config_get_invalid_path_and_not_found(loaded_config) -> None:
    _, _, invalid = await _run_console("config get a..b")
    assert invalid["success"] is False
    assert invalid["error_code"] == "invalid_config_path"
    assert "message" in invalid

    _, _, missing = await _run_console("config get default_models.not_exist")
    assert missing["success"] is False
    assert missing["error_code"] == "config_path_not_found"
    assert missing["path"] == "default_models.not_exist"
    assert "primary" in missing["message"]  # 缺失提示列出可用字段名（不含敏感值）
    _assert_no_secret_leak(missing)


# --------------------------------------------------------------------------- #
# config validate：合法 + 非法（一次列全）
# --------------------------------------------------------------------------- #

async def test_console_config_validate_ok_via_two_hops(loaded_config) -> None:
    target, args, result = await _run_console("config validate")
    assert target == "config_validate"
    assert args == {}
    assert result == {"success": True, "valid": True, "issues": [], "message": "配置合法"}


async def test_console_config_validate_lists_all_issues_at_once(tmp_path) -> None:
    saved = {
        name: getattr(configUtil, name)
        for name in ("_cached_app_config", "_cached_config_dir", "_cached_preset_dir")
    }
    data = _setting_dict(
        language="xx-YY",                       # 非法语言
        bind_host="  ",                          # 空 host
        bind_port=70000,                         # 端口越界
        max_resource_size_mb=0,                  # 必须 > 0
        auth={"enabled": True, "token": "   "},  # 启用 auth 缺 token
        third_party_services={
            "deepseek": {"enabled": True, "api_key": ""},  # 启用三方服务缺 key
            "xiaomi_mimo": {"enabled": False, "api_key": ""},
        },
        default_models={"primary": "ghost@nowhere"},       # 槽位引用不存在的 模型@供应商
    )
    try:
        _load_setting(tmp_path, data)
        _, _, result = await _run_console("config validate")
    finally:
        for name, value in saved.items():
            setattr(configUtil, name, value)

    assert result["success"] is True
    assert result["valid"] is False
    issues = result["issues"]
    assert len(issues) >= 4, issues
    assert all(set(issue) == {"path", "code", "message"} for issue in issues)
    assert len(result["issues"]) == len(issues)
    # 一次调用收全：不同类别的校验项各自出现在 issues 里（不是遇错即停）
    paths = {issue["path"] for issue in issues}
    assert "language" in paths
    assert "max_resource_size_mb" in paths
    assert any("auth" in path for path in paths), paths
    assert any("deepseek" in path for path in paths), paths
    # 文本摘要与结构化 issues 一致
    assert result["message"].startswith(f"配置存在 {len(issues)} 项问题：")
    for index, issue in enumerate(issues, 1):
        assert f"{index}. {issue['path']}（{issue['code']}）：{issue['message']}" in result["message"]


# --------------------------------------------------------------------------- #
# config test：成功两种文案 / 失败体透传 / 服务层错误码
# --------------------------------------------------------------------------- #

async def test_console_config_test_success_message_forms(loaded_config, monkeypatch: pytest.MonkeyPatch) -> None:
    origin = config_service.test_llm_target

    async def fake_target(setting, target):
        if target == "glm-5.4@default":
            return {
                "success": True,
                "provider": "default",
                "model": "glm-5.4",
                "protocol": "openai",
                "duration_ms": 620,
                "response_preview": "pong",
                "usage": None,
                "auto_selected_model": None,
            }
        return {
            "success": True,
            "provider": "default",
            "model": "glm-5.4",
            "protocol": "openai",
            "duration_ms": 610,
            "response_preview": "pong",
            "usage": None,
            "auto_selected_model": "glm-5.4",
        }

    monkeypatch.setattr(config_service, "test_llm_target", fake_target)
    try:
        target, args, explicit = await _run_console("config test glm-5.4@default")
        assert target == "config_test"
        assert args == {"target": "glm-5.4@default"}
        assert explicit["success"] is True
        assert explicit["message"] == "成功（耗时 620ms）"

        _, args2, auto = await _run_console("config test llm_providers.default")
        assert args2 == {"target": "llm_providers.default"}
        assert auto["success"] is True
        assert auto["auto_selected_model"] == "glm-5.4"
        assert auto["message"] == "使用第一个启用模型 glm-5.4@default：成功（耗时 610ms）"
    finally:
        monkeypatch.setattr(config_service, "test_llm_target", origin)


async def test_console_config_test_failure_payload_passthrough(loaded_config, monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_target(setting, target):
        return {
            "success": False,
            "error_code": "llm_test_failed",
            "message": "连接失败（已脱敏）",
            "provider": "default",
            "model": "glm-5.4",
            "protocol": "openai",
        }

    monkeypatch.setattr(config_service, "test_llm_target", fake_target)
    _, _, result = await _run_console("config test glm-5.4@default")
    assert result["success"] is False
    assert result["error_code"] == "llm_test_failed"
    assert result["message"] == "连接失败（已脱敏）"
    assert "使用第一个启用模型" not in result.get("message", "")


async def test_console_config_test_invalid_target_and_provider_not_found(loaded_config) -> None:
    _, _, invalid = await _run_console("config test ???")
    assert invalid["success"] is False
    assert invalid["error_code"] == "invalid_test_target"
    assert "glm-5.4@default" in invalid["message"]  # 提示两种合法写法
    assert invalid["target"] == "???"

    _, _, missing_provider = await _run_console("config test m@ghost")
    assert missing_provider["success"] is False
    assert missing_provider["error_code"] == "provider_not_found"
    assert "ghost" in missing_provider["message"]

    _, _, missing_model = await _run_console("config test ghost-model@default")
    assert missing_model["success"] is False
    assert missing_model["error_code"] == "model_not_found"


async def test_console_config_test_no_enabled_model(loaded_config) -> None:
    _, _, result = await _run_console("config test llm_providers.off-prov")
    assert result["success"] is False
    assert result["error_code"] == "no_enabled_model"
    assert "config test" in result["message"]  # 提示改用 模型@供应商 指定


async def test_console_config_test_llm_failed_message_is_sanitized(loaded_config, monkeypatch: pytest.MonkeyPatch) -> None:
    async def failing_stream(request, url, api_key, custom_llm_provider=None, extra_headers=None):
        raise RuntimeError("boom Authorization: Bearer header-secret-123456 sk=sk-provider-secret-123")

    monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", failing_stream)
    _, _, result = await _run_console("config test glm-5.4@default")
    assert result["success"] is False
    assert result["error_code"] == "llm_test_failed"
    assert "boom" in result["message"]
    _assert_no_secret_leak(result)


# --------------------------------------------------------------------------- #
# Help 与自中断
# --------------------------------------------------------------------------- #

async def test_help_summary_and_config_detail_render() -> None:
    summary = await console("help", _context=CTX)
    assert summary["success"] is True
    assert "config" in summary["text"]
    assert any(line.startswith("config") and "ls" in line and "validate" in line
               for line in summary["text"].splitlines())

    detail = await console("help config", _context=CTX)
    text = detail["text"]
    for cmd in ("config ls", "config get", "config test", "config validate"):
        assert cmd in text, cmd
    assert "config ls [--选项 ...]" in text  # 有选项的命令 usage 印占位
    assert "config get <名称>" in text  # 位置槽
    assert "详情：help config <操作>" in text

    for command, needle in (
        ("config ls --help", "--section"),
        ("config ls --help", "--json"),
        ("config get --help", "配置路径"),
        ("config validate --help", "validate"),
        ("config test --help", "目标"),
    ):
        help_result = await console(command, _context=CTX)
        assert help_result["success"] is True, command
        assert needle in help_result["text"], command


@pytest.mark.parametrize(
    "command",
    [
        "config ls",
        "config ls --section llm_providers --json",
        "config get default_models.primary",
        "config validate",
        "config test glm-5.4@default",
        "config test llm_providers.default",
        # 错误写法也**不能**触发自中断（解析期失败 ⇒ 到不了转发）
        "config ls --section",
        "config get",
        "config test",
    ],
)
def test_config_commands_never_trigger_self_interrupt(command: str) -> None:
    tool_call = llmApiUtil.OpenAIToolCall(
        id="tc_config_self_interrupt",
        function={"name": "console", "arguments": json.dumps({"command": command})},
    )
    assert console_triggers_self_interrupt(tool_call) is False, command


# --------------------------------------------------------------------------- #
# 只读不变性：跑完全部命令，setting.json 与内存 setting 均不变
# --------------------------------------------------------------------------- #

async def test_config_commands_are_read_only(loaded_config, monkeypatch: pytest.MonkeyPatch) -> None:
    setting_path = loaded_config / "setting.json"

    def _forbidden(*args: Any, **kwargs: Any):
        raise AssertionError("config 只读命令不得写盘 / 改内存配置")

    # 武装写入口：任何写入都会当场炸（不是只比最终内容）
    config_util_core = importlib.import_module("util.configUtil.core")
    monkeypatch.setattr(config_util_core, "update_setting", _forbidden)
    monkeypatch.setattr(config_util_core, "_save_setting_to_file", _forbidden)
    monkeypatch.setattr(configUtil, "update_setting", _forbidden)

    before_file = hashlib.sha256(setting_path.read_bytes()).hexdigest()
    before_memory = configUtil.get_app_config().setting.model_dump_json()

    async def fake_target(setting, target):
        return {"success": True, "provider": "default", "model": "glm-5.4", "protocol": "openai",
                "duration_ms": 1, "response_preview": "pong", "usage": None, "auto_selected_model": None}

    monkeypatch.setattr(config_service, "test_llm_target", fake_target)

    for command in (
        "config ls",
        "config ls --section llm_providers --json",
        "config get default_models.primary",
        "config get llm_providers.default",
        "config validate",
        "config test glm-5.4@default",
        "config ls --section nope",  # 错误路径同样不得写
        "config get a..b",
    ):
        await _run_console(command)

    assert hashlib.sha256(setting_path.read_bytes()).hexdigest() == before_file
    assert configUtil.get_app_config().setting.model_dump_json() == before_memory
    assert config_service.get_config("language").value == "en"
