"""#736：`console config ls` 文本输出的五条通用范式（零特判）。

需求文档 `need_improve_7.md`：
1. `[<section>]` 头以下的行剥掉第 1 段 `<section>` 前缀（`general` / 单段路径不变）；
2. 按 `name` 寻址的模型列表项（`list[BaseModel]`）抽作分组行（`qwen:` /
   `models.deepseek-flash:` / `models["mimo-v2.6-pro"]:`），其下只写相对该列表项的字段路径，
   列表项自身的 `name` 叶不再重复打印；
3. `source == "default"` 且值为空（`None` / `{}` / `[]` / `""` / 未设置敏感项）默认不打印；
4. 只标 `[default]`，`custom` 不带尾标；
5. 敏感项统一 `***`（`configService.MASKED_PLACEHOLDER`），不再出 `<已设置>`。

判据直接打在文本渲染入口 `configTool._render_section_lines` / `_render_sections_text` 上；
另有一条走 `configService.list_config` 的真实结构（对齐文档的「范式渲染示例」），
以及一条确认 `--json` 结构化输出未被带动（路径仍是全路径、值仍是脱敏对象）。
"""

from __future__ import annotations

from typing import Any

from service import configService
from service.funcToolService import configTool
from util.configUtil.configTypes import (
    AuthConfig,
    DefaultModelSlots,
    LlmContextConfig,
    LlmModelConfig,
    LlmProviderConfig,
    SettingConfig,
)

_SOURCE_CUSTOM = configService.SOURCE_CUSTOM
_SOURCE_DEFAULT = configService.SOURCE_DEFAULT


def _entry(
    path: str, value: Any, source: str = _SOURCE_CUSTOM
) -> configService.ConfigEntry:
    return configService.ConfigEntry(path=path, value=value, source=source)


def _section(name: str, kind: str, entries: list[configService.ConfigEntry]) -> configService.ConfigSection:
    return configService.ConfigSection(name=name, kind=kind, entries=tuple(entries))


# --------------------------------------------------------------------------- #
# 范式 1：剥段名前缀（`general` / 单段路径不受影响）
# --------------------------------------------------------------------------- #

def test_section_prefix_is_stripped_but_single_segment_paths_stay() -> None:
    lines = configTool._render_section_lines(
        _section(
            "default_models",
            "object",
            [
                _entry("default_models.primary", "glm-5.4@default"),
                _entry("default_models.lite", "", _SOURCE_DEFAULT),  # 空默认 → 隐藏（范式 3）
            ],
        )
    )
    assert lines == ["[default_models]", "  primary = glm-5.4@default"]

    # `general` 段的字段本来就是 1 段（顶层标量），保持不变
    assert configTool._render_section_lines(
        _section("general", "general", [_entry("language", "en")])
    ) == ["[general]", "  language = en"]

    # `--section <顶层标量字段>`（scalar 视图）：路径只有 1 段，同样保持不变
    assert configTool._render_section_lines(
        _section("language", "scalar", [_entry("language", "en")])
    ) == ["[language]", "  language = en"]


# --------------------------------------------------------------------------- #
# 范式 2：模型列表项抽作分组行 + 相对字段路径 + 不打印 `name` 叶
# --------------------------------------------------------------------------- #

def test_model_list_items_become_group_lines_with_relative_paths() -> None:
    lines = configTool._render_section_lines(
        _section(
            "llm_providers",
            "list",
            [
                _entry("llm_providers.qwen.name", "qwen"),
                _entry("llm_providers.qwen.type", "aliyun"),
                _entry("llm_providers.qwen.urls.openai", "https://dashscope.example/v1"),
                _entry("llm_providers.qwen.models.qwen-plus.name", "qwen-plus"),
                _entry("llm_providers.qwen.models.qwen-plus.protocol", "openai"),
                _entry(
                    "llm_providers.qwen.models.qwen-plus.extra_params.reasoning_effort",
                    "high",
                ),
                _entry('llm_providers["my.provider"].name', "my.provider"),
                _entry('llm_providers["my.provider"].type', "anthropic"),
                _entry(
                    'llm_providers["my.provider"].models["mimo-v2.6-pro"].name',
                    "mimo-v2.6-pro",
                ),
                _entry(
                    'llm_providers["my.provider"].models["mimo-v2.6-pro"].protocol',
                    "openai",
                ),
            ],
        )
    )
    assert lines == [
        "[llm_providers]",
        "  qwen:",
        "    type = aliyun",
        "    urls.openai = https://dashscope.example/v1",
        "    models.qwen-plus:",
        "      protocol = openai",
        "      extra_params.reasoning_effort = high",
        '  ["my.provider"]:',
        "    type = anthropic",
        '    models["mimo-v2.6-pro"]:',
        "      protocol = openai",
    ]
    # 列表项自身的 `name` 叶被分组标题吸收，不再单独成行
    assert not any(line.strip().startswith("name = ") for line in lines)
    # 全路径前缀不再出现
    assert not any(line.strip().startswith(("llm_providers.", 'llm_providers["')) for line in lines)


def test_model_list_item_indexes_walks_the_schema_generically() -> None:
    assert configService.model_list_item_indexes(
        'llm_providers.default.models["mimo-v2.6-pro"].protocol'
    ) == (1, 3)
    # 字典键（`urls.openai`）不是列表项
    assert configService.model_list_item_indexes("llm_providers.default.urls.openai") == (1,)
    assert configService.model_list_item_indexes("language") == ()
    assert configService.model_list_item_indexes("context_config.nope") == ()
    # 非法路径不抛错（返回已确定的前缀）
    assert configService.model_list_item_indexes("a..b") == ()


# --------------------------------------------------------------------------- #
# 范式 3 + 4：空默认隐藏；只标 `[default]`
# --------------------------------------------------------------------------- #

def test_empty_default_values_are_hidden_and_only_default_is_marked() -> None:
    lines = configTool._render_section_lines(
        _section(
            "context_config",
            "object",
            [
                _entry("context_config.context_window_tokens", 262144, _SOURCE_DEFAULT),
                _entry("context_config.reserve_output_tokens", None, _SOURCE_DEFAULT),
                _entry("context_config.compact_trigger_ratio", {}, _SOURCE_DEFAULT),
                _entry("context_config.compact_summary_max_tokens", [], _SOURCE_DEFAULT),
                _entry("context_config.empty_string_default", "", _SOURCE_DEFAULT),
                _entry(
                    "context_config.unset_sensitive_default",
                    {"sensitive": True, "is_set": False},
                    _SOURCE_DEFAULT,
                ),
                # `False` / `0` 不是「空值」：默认值照打，且标 `[default]`
                _entry("context_config.false_default", False, _SOURCE_DEFAULT),
                _entry("context_config.zero_default", 0, _SOURCE_DEFAULT),
                # custom 的空值不属于「空默认」，照打且不带尾标
                _entry("context_config.custom_none", None, _SOURCE_CUSTOM),
                _entry("context_config.custom_value", 450000, _SOURCE_CUSTOM),
            ],
        )
    )
    assert lines == [
        "[context_config]",
        "  context_window_tokens = 262144  [default]",
        "  false_default = false  [default]",
        "  zero_default = 0  [default]",
        "  custom_none = null",
        "  custom_value = 450000",
    ]
    assert "[custom]" not in "\n".join(lines)


# --------------------------------------------------------------------------- #
# 范式 5：敏感项统一 `***`
# --------------------------------------------------------------------------- #

def test_sensitive_values_render_as_mask_placeholder() -> None:
    lines = configTool._render_section_lines(
        _section(
            "llm_providers",
            "list",
            [
                _entry("llm_providers.qwen.name", "qwen"),
                _entry(
                    "llm_providers.qwen.api_key",
                    {"sensitive": True, "is_set": True},
                ),
                _entry("llm_providers.qwen.models.qwen-plus.name", "qwen-plus"),
                _entry(
                    "llm_providers.qwen.models.qwen-plus.extra_headers",
                    {
                        "sensitive": True,
                        "is_set": True,
                        "keys": ["Authorization", "User-Agent"],
                    },
                ),
            ],
        )
    )
    assert lines == [
        "[llm_providers]",
        "  qwen:",
        "    api_key = ***",
        "    models.qwen-plus:",
        "      extra_headers = ***",
    ]
    text = "\n".join(lines)
    assert configService.MASKED_PLACEHOLDER == "***"  # 与集中式脱敏占位符同一份
    assert "<已设置" not in text
    # header 键名不进文本（`--json` 的 `keys` 仍在）
    assert "Authorization" not in text and "User-Agent" not in text

    # 未设置的敏感项（且非空默认 → 没被隐藏）仍明确标为未设置
    assert configTool._render_section_lines(
        _section(
            "auth",
            "object",
            [_entry("auth.token", {"sensitive": True, "is_set": False}, _SOURCE_CUSTOM)],
        )
    ) == ["[auth]", "  token = <未设置>"]


# --------------------------------------------------------------------------- #
# 文档「范式渲染示例」对齐（走 configService.list_config 的真实结构）
# --------------------------------------------------------------------------- #

def _doc_example_setting() -> SettingConfig:
    """按 `need_improve_7.md` 的范式渲染示例造一份配置（枚举值用合法取值）。"""
    setting = SettingConfig(
        llm_providers=[
            LlmProviderConfig(
                name="default",
                type="openai",
                api_key="sk-secret-value-123456",
                urls={"openai": "http://127.0.0.1:6722/llm/v1/chat/completions"},
                models=[
                    LlmModelConfig(
                        name="mimo-v2.6-pro",
                        protocol="openai",
                        input=["text", "image"],
                    ),
                    LlmModelConfig(
                        name="deepseek-flash",
                        protocol="openai",
                        input=["text", "image"],
                        extra_params={
                            "reasoning_effort": "high",
                            "thinking": {"type": "enabled"},
                        },
                    ),
                ],
            )
        ],
        default_models=DefaultModelSlots(
            primary="MiniMax-M4@default",
            lite="kimi-k3.2-flash@default",
            vision="deepseek-flash@default",
            advanced="gemini-4-argon@default",
        ),
        context_config=LlmContextConfig(context_window_tokens=450000),
        auth=AuthConfig(enabled=True, token="auth-token-secret-123456"),
    )
    return setting


def test_doc_example_render_matches_the_avowed_paradigm() -> None:
    setting = _doc_example_setting()
    sections = [
        section
        for section in configService.list_config(setting)
        if section.name in ("llm_providers", "default_models", "context_config", "auth")
    ]
    assert configTool._render_sections_text(sections) == (
        "[llm_providers]\n"
        "  default:\n"
        "    type = openai\n"
        "    api_key = ***\n"
        "    enable = true  [default]\n"
        "    urls.openai = http://127.0.0.1:6722/llm/v1/chat/completions\n"
        '    models["mimo-v2.6-pro"]:\n'
        "      protocol = openai\n"
        "      enabled = true  [default]\n"
        '      input = ["text", "image"]\n'
        "    models.deepseek-flash:\n"
        "      protocol = openai\n"
        "      enabled = true  [default]\n"
        '      input = ["text", "image"]\n'
        "      extra_params.reasoning_effort = high\n"
        "      extra_params.thinking.type = enabled\n"
        "\n"
        "[default_models]\n"
        "  primary = MiniMax-M4@default\n"
        "  lite = kimi-k3.2-flash@default\n"
        "  vision = deepseek-flash@default\n"
        "  advanced = gemini-4-argon@default\n"
        "\n"
        "[context_config]\n"
        "  context_window_tokens = 450000\n"
        "  reserve_output_tokens = 24576  [default]\n"
        "  compact_trigger_ratio = 0.85  [default]\n"
        "  compact_summary_max_tokens = 6144  [default]\n"
        "\n"
        "[auth]\n"
        "  enabled = true\n"
        "  token = ***"
    )


# --------------------------------------------------------------------------- #
# `--json` 结构化输出未被带动
# --------------------------------------------------------------------------- #

def test_json_output_keeps_full_paths_and_masked_objects(monkeypatch) -> None:
    sections = configService.list_config(_doc_example_setting(), section="llm_providers")

    def fake_list_config(setting=None, section=None):
        return sections

    monkeypatch.setattr(configService, "list_config", fake_list_config)

    json_result = configTool.config_ls(section="llm_providers", json=True)
    assert json_result["success"] is True
    assert "message" not in json_result
    entries = json_result["sections"][0]["entries"]
    by_path = {entry["path"]: entry for entry in entries}
    # 路径仍是全路径（不剥前缀），值仍是脱敏对象（不是文本 `***`）
    assert by_path["llm_providers.default.api_key"] == {
        "path": "llm_providers.default.api_key",
        "value": {"sensitive": True, "is_set": True},
        "source": "custom",
    }
    assert 'llm_providers.default.models["mimo-v2.6-pro"].protocol' in by_path
    assert all(set(entry) == {"path", "value", "source"} for entry in entries)

    text_result = configTool.config_ls(section="llm_providers")
    assert text_result["success"] is True
    text = text_result["message"]
    assert text.startswith("[llm_providers]\n  default:\n")
    assert "llm_providers." not in text
    assert "api_key = ***" in text
