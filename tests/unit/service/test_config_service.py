"""`configService` 单元测试（#663 T1：step3_tasks.md §4.1 中与 T1 相关的条目）。

覆盖：分段映射与动态反射、自定义 vs 默认值判定、配置路径词法解析 / 导航、集中式脱敏与异常
兜底、Phase 2 预留结构。全量校验与 LLM 连通性测试属 T2 范围，不在本文件。
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any, List, get_origin

import pytest
from pydantic import BaseModel

from service import configService as config_service
from service.configService import (
    ConfigPathError,
    PathSegment,
    format_config_path,
    format_config_value_text,
    get_config,
    is_readonly_config_path,
    is_sensitive_path,
    list_config,
    list_section_names,
    parse_config_path,
    resolve_config_path,
    sanitize_error_message,
)
from util.configUtil.configTypes import SettingConfig

#: 样例配置里埋的敏感值：任何输出 / 错误文本里都**绝不能**出现明文。
SECRET_VALUES = (
    "auth-token-secret-123",
    "deepseek-secret-key-123",
    "sk-provider-secret-123",
    "Bearer header-secret-123456",
    "sk-dotted-provider-secret",
)


def _sample_setting() -> SettingConfig:
    return SettingConfig.model_validate({
        "language": "en",
        "bind_port": 9999,
        "max_resource_size_mb": 20,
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
        ],
    })


def _object_field_names() -> set[str]:
    """从 `SettingConfig.model_fields` 的注解里独立算出的「对象 / 模型列表」顶层字段名。"""
    names: set[str] = set()
    for name, info in SettingConfig.model_fields.items():
        annotation = info.annotation
        if isinstance(annotation, type) and issubclass(annotation, BaseModel):
            names.add(name)
        elif get_origin(annotation) in (list, List):
            names.add(name)
    return names


def _sections_blob(sections: Any) -> str:
    return json.dumps(
        [
            {
                "section": section.name,
                "kind": section.kind,
                "entries": [
                    {"path": entry.path, "value": entry.value, "source": entry.source}
                    for entry in section.entries
                ],
            }
            for section in sections
        ],
        ensure_ascii=False,
    )


# ---------------------------------------------------------------------------
# 分段映射与动态反射
# ---------------------------------------------------------------------------

def test_sections_are_reflected_from_setting_model_fields():
    object_fields = _object_field_names()
    # 独立分段就是「对象字段 + 模型列表字段」，不写死：新增顶层字段会自动进对应分段或 general
    assert set(config_service.SECTION_DISPLAY_ORDER) == object_fields
    assert len(object_fields) == 8

    sections = list_config(SettingConfig())
    assert [section.name for section in sections] == [*config_service.SECTION_DISPLAY_ORDER, "general"]

    scalar_fields = [name for name in SettingConfig.model_fields if name not in object_fields]
    general = sections[-1]
    assert general.kind == "general"
    assert [entry.path for entry in general.entries] == scalar_fields

    # 合法取值 = 独立分段 + general + 每个顶层标量字段名；全覆盖 SettingConfig.model_fields
    assert set(SettingConfig.model_fields) <= set(list_section_names())
    assert set(list_section_names()) == object_fields | set(scalar_fields) | {"general"}

    # 每个独立分段都能单独取，且 kind 与注解一致
    for name in object_fields:
        one = list_config(SettingConfig(), name)
        assert [section.name for section in one] == [name]
        expected_kind = "list" if get_origin(SettingConfig.model_fields[name].annotation) in (list, List) else "object"
        assert one[0].kind == expected_kind
    assert list_config(SettingConfig(), "llm_providers")[0].kind == "list"

    # 顶层标量字段名也能当 --section 用
    for field_name in scalar_fields:
        one = list_config(SettingConfig(), field_name)
        assert [(section.name, section.kind) for section in one] == [(field_name, "scalar")]
        assert [entry.path for entry in one[0].entries] == [field_name]

    # `--section general` 与默认视图里的 general 段一致
    assert list_config(SettingConfig(), "general")[0].entries == general.entries


def test_every_entry_path_stays_under_its_section():
    object_fields = _object_field_names()
    for section in list_config(_sample_setting()):
        for entry in section.entries:
            root = entry.path.split(".")[0].split("[")[0]
            if section.name == "general":
                assert root not in object_fields
            else:
                assert root == section.name


def test_unknown_section_raises_with_valid_section_list():
    with pytest.raises(ConfigPathError) as excinfo:
        list_config(SettingConfig(), "nope")
    err = excinfo.value
    assert err.code == "unknown_config_section"
    assert err.extra["sections"] == list_section_names()
    assert "nope" in err.message
    for name in ("llm_providers", "general", "language"):
        assert name in err.message


# ---------------------------------------------------------------------------
# 自定义值 vs 默认值判定
# ---------------------------------------------------------------------------

def test_default_setting_entries_are_all_marked_default():
    entries = [entry for section in list_config(SettingConfig()) for entry in section.entries]
    assert entries, "默认配置至少要展开出顶层标量项"
    assert all(entry.source == "default" for entry in entries)


@pytest.mark.parametrize(
    ("path", "source"),
    [
        ("language", "custom"),
        ("bind_host", "default"),
        ("bind_port", "custom"),
        ("max_resource_size_mb", "custom"),
        ("default_models.primary", "custom"),
        ("default_models.lite", "default"),
        ("auth.enabled", "custom"),
        ("auth.token", "custom"),
        ("third_party_services.deepseek.enabled", "custom"),
        ("third_party_services.deepseek.api_key", "custom"),
        ("third_party_services.xiaomi_mimo.enabled", "default"),
        ("demo_mode.enabled", "default"),
        # 列表项：无默认值的必填字段一律 custom；有默认值的可选字段与模型字段默认值比对
        ("llm_providers.default.name", "custom"),
        ("llm_providers.default.type", "custom"),
        ("llm_providers.default.api_key", "custom"),
        ("llm_providers.default.enable", "default"),
        ("llm_providers.default.urls.openai", "custom"),
        ('llm_providers.default.models["glm-5.4"].name', "custom"),
        ('llm_providers.default.models["glm-5.4"].protocol', "custom"),
        ('llm_providers.default.models["glm-5.4"].enabled', "default"),
        ('llm_providers.default.models["glm-5.4"].input', "default"),
        ('llm_providers.default.models["glm-5.4"].temperature', "custom"),
        ('llm_providers.default.models["glm-5.4"].thinking_default', "default"),
        ('llm_providers.default.models["glm-5.4"].context_config.context_window_tokens', "custom"),
        ('llm_providers.default.models["glm-5.4"].extra_headers', "custom"),
        ("llm_providers.default.models.plain-model.enabled", "custom"),
        ("llm_providers.default.models.plain-model.input", "custom"),
        ("llm_providers.default.models.plain-model.temperature", "default"),
        ('llm_providers["my.provider"].name', "custom"),
        ('llm_providers["my.provider"].models["claude-3.5-sonnet"].protocol', "custom"),
    ],
)
def test_custom_vs_default_source(path: str, source: str) -> None:
    entry = get_config(path, _sample_setting())
    assert entry.path == path
    assert entry.source == source


def test_list_config_entries_agree_with_get_config():
    setting = _sample_setting()
    entries = [entry for section in list_config(setting) for entry in section.entries]
    assert entries
    for entry in entries:
        got = get_config(entry.path, setting)
        assert (got.path, got.value, got.source) == (entry.path, entry.value, entry.source), entry.path


# ---------------------------------------------------------------------------
# 配置路径解析 / 导航
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("language", [PathSegment("language")]),
        ("default_models.primary", [PathSegment("default_models"), PathSegment("primary")]),
        (
            'llm_providers.default.models["glm-5.4"].protocol',
            [
                PathSegment("llm_providers"),
                PathSegment("default"),
                PathSegment("models"),
                PathSegment("glm-5.4", quoted=True),
                PathSegment("protocol"),
            ],
        ),
        (
            "llm_providers['my.prov'].urls.openai",
            [
                PathSegment("llm_providers"),
                PathSegment("my.prov", quoted=True),
                PathSegment("urls"),
                PathSegment("openai"),
            ],
        ),
        (
            'llm_providers.default.models["a\\"b"].name',
            [
                PathSegment("llm_providers"),
                PathSegment("default"),
                PathSegment("models"),
                PathSegment('a"b', quoted=True),
                PathSegment("name"),
            ],
        ),
        (
            "llm_providers.default.models['a\\'b'].name",
            [
                PathSegment("llm_providers"),
                PathSegment("default"),
                PathSegment("models"),
                PathSegment("a'b", quoted=True),
                PathSegment("name"),
            ],
        ),
        (
            'llm_providers.default.models["a\\\\b"].name',
            [
                PathSegment("llm_providers"),
                PathSegment("default"),
                PathSegment("models"),
                PathSegment("a\\b", quoted=True),
                PathSegment("name"),
            ],
        ),
    ],
)
def test_parse_config_path_valid_syntax(text: str, expected: list[PathSegment]) -> None:
    segments = parse_config_path(text)
    assert segments == expected
    # 规范化文本与解析器互逆（含转义字符）
    assert parse_config_path(format_config_path(segments)) == segments


@pytest.mark.parametrize(
    "text",
    [
        "",
        "   ",
        ".a",
        "a.",
        "a..b",
        "a.b.",
        'a["x"',
        "a['x]",
        'a["x]',
        "a[x]",
        "a]",
        '["x"]',
        "a .b",
        "a.b ",
        "a[\\",
        'a["x"]b',
    ],
)
def test_parse_config_path_invalid_syntax(text: str) -> None:
    with pytest.raises(ConfigPathError) as excinfo:
        parse_config_path(text)
    assert excinfo.value.code == "invalid_config_path"
    assert isinstance(excinfo.value.message, str) and excinfo.value.message


def test_resolve_config_path_walks_models_dicts_lists():
    setting = _sample_setting()
    assert resolve_config_path(setting, parse_config_path("language")) == "en"
    assert resolve_config_path(setting, parse_config_path("default_models.primary")) == "glm-5.4@default"

    provider = resolve_config_path(setting, parse_config_path("llm_providers.default"))
    assert provider.name == "default"
    assert resolve_config_path(setting, parse_config_path("llm_providers.default.urls.openai")).startswith("https://")

    protocol = resolve_config_path(setting, parse_config_path('llm_providers.default.models["glm-5.4"].protocol'))
    assert protocol.value == "openai"
    header = resolve_config_path(
        setting, parse_config_path('llm_providers.default.models["glm-5.4"].extra_headers.User-Agent')
    )
    assert header == "opencode"

    dotted = resolve_config_path(
        setting,
        parse_config_path("llm_providers['my.provider'].models[\"claude-3.5-sonnet\"].name"),
    )
    assert dotted == "claude-3.5-sonnet"


@pytest.mark.parametrize(
    "path",
    [
        "nope",
        "language.x",
        "llm_providers.nope.api_key",
        'llm_providers.default.models["nope"].protocol',
        "llm_providers.default.urls.anthropic",
        "third_party_services.default_service.api_key",
    ],
)
def test_resolve_missing_path_raises_not_found(path: str) -> None:
    with pytest.raises(ConfigPathError) as excinfo:
        resolve_config_path(_sample_setting(), parse_config_path(path))
    err = excinfo.value
    assert err.code == "config_path_not_found"
    assert err.extra["path"]


def test_not_found_message_lists_available_names_without_secrets():
    with pytest.raises(ConfigPathError) as excinfo:
        get_config("llm_providers.nope", _sample_setting())
    message = excinfo.value.message
    assert "default" in message and "my.provider" in message
    for secret in SECRET_VALUES:
        assert secret not in message


def test_resolve_empty_segments_is_invalid_path():
    with pytest.raises(ConfigPathError) as excinfo:
        resolve_config_path(SettingConfig(), [])
    assert excinfo.value.code == "invalid_config_path"


# ---------------------------------------------------------------------------
# 脱敏与防泄露
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("llm_providers.default.api_key", True),
        ('llm_providers["my.provider"].api_key', True),
        ("third_party_services.deepseek.api_key", True),
        ("third_party_services.xiaomi_mimo.api_key", True),
        ("auth.token", True),
        ('llm_providers.default.models["glm-5.4"].extra_headers', True),
        ('llm_providers.default.models["glm-5.4"].extra_headers.Authorization', True),
        ("llm_providers.default.name", False),
        ("llm_providers.default.urls.openai", False),
        ("auth.enabled", False),
        ('llm_providers.default.models["glm-5.4"].temperature', False),
        ("third_party_services.deepseek.enabled", False),
    ],
)
def test_is_sensitive_path(path: str, expected: bool) -> None:
    assert is_sensitive_path(path) is expected


def test_list_config_output_never_leaks_secret_plaintext():
    setting = _sample_setting()
    for section in (None, "llm_providers", "auth", "third_party_services"):
        blob = _sections_blob(list_config(setting, section))
        for secret in SECRET_VALUES:
            assert secret not in blob
    # 值本身必须可直接 json 序列化（枚举等已归一成字面量；敏感项是脱敏对象）
    for section in list_config(setting):
        for entry in section.entries:
            json.dumps(entry.value)


def test_get_config_masks_leaf_and_recursively_masks_parent_objects():
    setting = _sample_setting()
    assert get_config("llm_providers.default.api_key", setting).value == {"sensitive": True, "is_set": True}
    assert get_config("auth.token", setting).value == {"sensitive": True, "is_set": True}
    assert get_config(
        'llm_providers.default.models["plain-model"].extra_headers', setting
    ).value == {"sensitive": True, "is_set": False, "keys": []}
    assert get_config(
        'llm_providers.default.models["glm-5.4"].extra_headers.Authorization', setting
    ).value == {"sensitive": True, "is_set": True}

    empty = SettingConfig.model_validate({"auth": {"enabled": False, "token": ""}})
    assert get_config("auth.token", empty).value == {"sensitive": True, "is_set": False}

    # 父对象递归脱敏：取 provider / 模型 / 列表 / auth / third_party_services 都不吐出明文
    for path in (
        "llm_providers.default",
        "llm_providers",
        'llm_providers.default.models["glm-5.4"]',
        "llm_providers.default.models",
        "auth",
        "third_party_services",
        "third_party_services.deepseek",
    ):
        blob = json.dumps(get_config(path, setting).value, ensure_ascii=False)
        for secret in SECRET_VALUES:
            assert secret not in blob, path

    provider = get_config("llm_providers.default", setting).value
    assert provider["api_key"] == {"sensitive": True, "is_set": True}
    model = get_config('llm_providers.default.models["glm-5.4"]', setting).value
    assert model["extra_headers"] == {
        "sensitive": True,
        "is_set": True,
        "keys": ["Authorization", "User-Agent"],
    }


def test_format_config_value_text_masks_secrets():
    setting = _sample_setting()
    assert format_config_value_text(get_config("llm_providers.default.api_key", setting).value) == "<已设置>"
    assert format_config_value_text(get_config(
        'llm_providers.default.models["plain-model"].extra_headers', setting
    ).value) == "<未设置>"
    assert format_config_value_text(get_config(
        'llm_providers.default.models["glm-5.4"].extra_headers', setting
    ).value) == "<已设置（2 项：Authorization, User-Agent）>"
    assert format_config_value_text(get_config(
        'llm_providers.default.models["glm-5.4"].extra_headers.Authorization', setting
    ).value) == "<已设置>"
    assert format_config_value_text(get_config("bind_port", setting).value) == "9999"
    assert format_config_value_text(get_config("auto_check_update", setting).value) == "true"
    assert format_config_value_text(get_config(
        'llm_providers.default.models["glm-5.4"].thinking_default', setting
    ).value) == "null"

    empty = SettingConfig.model_validate({"auth": {"enabled": False, "token": ""}})
    assert format_config_value_text(get_config("auth.token", empty).value) == "<未设置>"


def test_sanitize_error_message_replaces_all_secret_values():
    setting = _sample_setting()
    message = (
        "LLM request failed: Authorization: Bearer header-secret-123456; "
        "api_key=sk-provider-secret-123 token=auth-token-secret-123 "
        "ds=deepseek-secret-key-123 other=sk-dotted-provider-secret"
    )
    cleaned = sanitize_error_message(message, setting)
    for secret in SECRET_VALUES:
        assert secret not in cleaned
    assert cleaned.count("***") == len(SECRET_VALUES)
    assert "LLM request failed" in cleaned


def test_sanitize_error_message_ignores_short_values_and_plain_messages():
    setting = SettingConfig.model_validate({"auth": {"enabled": True, "token": "abc"}})
    assert sanitize_error_message("bad token abc", setting) == "bad token abc"
    assert sanitize_error_message("no secrets here", setting) == "no secrets here"
    assert sanitize_error_message("", setting) == ""


def test_sanitize_error_message_defaults_to_loaded_setting(monkeypatch):
    setting = _sample_setting()
    seen: list[int] = []

    def fake_get_app_config() -> SimpleNamespace:
        seen.append(1)
        return SimpleNamespace(setting=setting)

    monkeypatch.setattr(config_service.configUtil, "get_app_config", fake_get_app_config)
    assert sanitize_error_message("failed with sk-provider-secret-123") == "failed with ***"
    assert seen

    def boom() -> SimpleNamespace:
        raise RuntimeError("AppConfig 未初始化，请先调用 configUtil.load(...)")

    monkeypatch.setattr(config_service.configUtil, "get_app_config", boom)
    # 配置未加载时没有值可泄，原样返回而不是抛错
    assert sanitize_error_message("failed with sk-provider-secret-123") == "failed with sk-provider-secret-123"


# ---------------------------------------------------------------------------
# setting 入参抽象 / 只读 / Phase 2 预留
# ---------------------------------------------------------------------------

def test_queries_default_to_loaded_setting(monkeypatch):
    setting = _sample_setting()
    monkeypatch.setattr(
        config_service.configUtil, "get_app_config", lambda: SimpleNamespace(setting=setting)
    )
    assert _sections_blob(list_config()) == _sections_blob(list_config(setting))
    assert get_config("language").value == "en"


def test_queries_do_not_mutate_setting():
    setting = _sample_setting()
    before = setting.model_dump_json()
    list_config(setting)
    get_config("llm_providers.default", setting)
    sanitize_error_message("x sk-provider-secret-123", setting)
    assert setting.model_dump_json() == before


def test_phase2_extension_hooks_are_reserved():
    assert config_service.READONLY_CONFIG_PATHS == ("version",)
    assert is_readonly_config_path("version") is True
    assert is_readonly_config_path("version.sub") is True
    assert is_readonly_config_path("language") is False
    assert config_service.effective_timing_for("language") is config_service.EffectiveTiming.IMMEDIATE
    assert config_service.effective_timing_for("bind_port") is config_service.EffectiveTiming.RESTART_REQUIRED
    assert config_service.effective_timing_for(
        "llm_providers.default.api_key"
    ) is config_service.EffectiveTiming.NEXT_USE
    # 元数据注册表覆盖全部顶层字段（新增字段时提醒补齐生效时机）
    assert set(SettingConfig.model_fields) <= set(config_service.FIELD_METADATA)
