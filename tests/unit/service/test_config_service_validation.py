"""`configService` 校验与 LLM 测试单元测试（#664 T2：step2 §5.1 / §5.2）。

T1 只读底座测试在 `tests/unit/service/test_config_service.py`；本文件只覆盖 T2 新增的逻辑：

- 细粒度校验：`validate_model_slot_refs` / `validate_language` /
  `validate_third_party_services` / `validate_network_bind` / `validate_auth_config`；
- 全量聚合校验 `validate_setting`（一次收全 `ConfigValidationIssue`，含 schema / 重名 /
  跳位引用 / 语言 / 三方密钥 / 监听地址端口 / auth 口令 / `max_resource_size_mb`）；
- LLM 连通性测试 `test_llm_service` 与目标解析 `test_llm_target`
  （形态 A `模型@供应商`、形态 B `llm_providers.<名>`、错误码、脱敏与截断）。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from service import configService as config_service
from service.configService import (
    LLM_TEST_PREVIEW_MAX_LEN,
    SUPPORTED_LANGUAGES,
    ConfigServiceError,
    ConfigValidationIssue,
    validate_auth_config,
    validate_language,
    validate_model_slot_refs,
    validate_network_bind,
    validate_setting,
    validate_third_party_services,
)
from util.assertUtil import MakeSureException
from util.configUtil.configTypes import (
    DefaultModelSlots,
    LlmModelConfig,
    LlmProviderConfig,
    SettingConfig,
    ThirdPartyServicesConfig,
)

#: 样例配置里埋的敏感值：任何输出 / 错误文本里都**绝不能**出现明文。
PROVIDER_SECRET = "sk-provider-secret-123"
OPENAI_URL = "https://api.example.com/v1/chat/completions"


# ---------------------------------------------------------------------------
# 造数
# ---------------------------------------------------------------------------

def _valid_setting_dict() -> dict[str, Any]:
    return {
        "language": "zh-CN",
        "bind_host": "0.0.0.0",
        "bind_port": 8180,
        "max_resource_size_mb": 50,
        "auth": {"enabled": False, "token": ""},
        "third_party_services": {
            "deepseek": {"enabled": False, "api_key": ""},
            "xiaomi_mimo": {"enabled": False, "api_key": ""},
        },
        "default_models": {"primary": "glm-5.4@default"},
        "llm_providers": [
            {
                "name": "default",
                "type": "openai",
                "api_key": PROVIDER_SECRET,
                "urls": {"openai": OPENAI_URL},
                "models": [
                    {"name": "glm-5.4", "protocol": "openai", "enabled": True},
                    {"name": "glm-lite", "protocol": "openai", "enabled": False},
                ],
            },
        ],
    }


def _valid_setting() -> SettingConfig:
    return SettingConfig.model_validate(_valid_setting_dict())


def _provider_with_model(name: str = "default", model_name: str = "glm-5.4") -> LlmProviderConfig:
    return LlmProviderConfig(
        name=name,
        type="openai",
        api_key=PROVIDER_SECRET,
        urls={"openai": OPENAI_URL},
        models=[LlmModelConfig(name=model_name, protocol="openai")],
    )


def _third_party(deepseek: tuple[bool, str] = (False, ""), xiaomi: tuple[bool, str] = (False, "")) -> ThirdPartyServicesConfig:
    return ThirdPartyServicesConfig.model_validate({
        "deepseek": {"enabled": deepseek[0], "api_key": deepseek[1]},
        "xiaomi_mimo": {"enabled": xiaomi[0], "api_key": xiaomi[1]},
    })


def _fake_response(
    text: str = "pong",
    *,
    reasoning: str | None = None,
    tool_calls: list[Any] | None = None,
    usage: Any = None,
) -> Any:
    message = SimpleNamespace(
        text_content=lambda: text,
        reasoning_content=reasoning,
        tool_calls=tool_calls,
    )
    return SimpleNamespace(choices=[SimpleNamespace(message=message)], usage=usage)


def _patch_stream(monkeypatch: pytest.MonkeyPatch, *, text: str = "pong", error: Exception | None = None) -> None:
    async def fake_stream(request: Any, url: str, api_key: str, custom_llm_provider: str | None = None,
                          extra_headers: dict[str, str] | None = None) -> Any:
        if error is not None:
            raise error
        return _fake_response(text=text)

    monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", fake_stream)


# ---------------------------------------------------------------------------
# 细粒度校验
# ---------------------------------------------------------------------------

class TestValidateModelSlotRefs:
    def test_valid_ref_passes(self) -> None:
        providers = [_provider_with_model()]
        assert validate_model_slot_refs(providers, DefaultModelSlots(primary="glm-5.4@default")) is None

    def test_empty_slot_passes(self) -> None:
        assert validate_model_slot_refs([_provider_with_model()], DefaultModelSlots()) is None

    def test_missing_ref_returns_error_dict(self) -> None:
        result = validate_model_slot_refs([_provider_with_model()], DefaultModelSlots(primary="ghost@default"))
        assert result == {
            "error_code": "invalid_model_ref",
            "error_desc": "主模型引用的模型「ghost@default」不存在，请检查服务商和模型配置",
        }

    def test_slot_order_is_primary_lite_advanced_vision(self) -> None:
        slots = DefaultModelSlots(primary="bad-p@default", lite="bad-l@default", advanced="bad-a@default", vision="bad-v@default")
        result = validate_model_slot_refs([_provider_with_model()], slots)
        assert result is not None
        assert result["error_desc"].startswith("主模型引用的模型")

    def test_provider_name_must_match(self) -> None:
        result = validate_model_slot_refs([_provider_with_model(name="other")], DefaultModelSlots(lite="glm-5.4@default"))
        assert result is not None
        assert result["error_desc"] == "轻量模型引用的模型「glm-5.4@default」不存在，请检查服务商和模型配置"


class TestValidateLanguage:
    @pytest.mark.parametrize("lang", ["zh-CN", "en"])
    def test_supported_language_passes(self, lang: str) -> None:
        assert validate_language(lang) is None

    @pytest.mark.parametrize("lang", ["fr", "", "ZH-CN", "zh-cn", "en-US"])
    def test_unsupported_language_raises_makesure(self, lang: str) -> None:
        with pytest.raises(MakeSureException) as excinfo:
            validate_language(lang)
        assert excinfo.value.error_code == "unsupported_language"
        assert excinfo.value.error_message == f"不支持的语言：{lang!r}，可选值：{sorted(SUPPORTED_LANGUAGES)}"


class TestValidateThirdPartyServices:
    def test_disabled_without_key_passes(self) -> None:
        assert validate_third_party_services(_third_party()) is None

    def test_enabled_with_key_passes(self) -> None:
        assert validate_third_party_services(_third_party(deepseek=(True, "ds-key"), xiaomi=(True, "xm-key"))) is None

    def test_deepseek_enabled_without_key(self) -> None:
        result = validate_third_party_services(_third_party(deepseek=(True, "   ")))
        assert result == {"error_code": "validation_error", "error_desc": "启用 DeepSeek 搜索服务时必须配置 API Key"}

    def test_xiaomi_mimo_enabled_without_key(self) -> None:
        result = validate_third_party_services(_third_party(xiaomi=(True, "")))
        assert result == {"error_code": "validation_error", "error_desc": "启用 Xiaomi MiMo 搜索服务时必须配置 API Key"}

    def test_deepseek_reported_before_xiaomi_mimo(self) -> None:
        result = validate_third_party_services(_third_party(deepseek=(True, ""), xiaomi=(True, "")))
        assert result is not None
        assert result["error_desc"] == "启用 DeepSeek 搜索服务时必须配置 API Key"


class TestValidateNetworkBind:
    def test_both_none_passes(self) -> None:
        assert validate_network_bind() is None

    def test_valid_host_and_port_pass(self) -> None:
        assert validate_network_bind("127.0.0.1", 8080) is None

    @pytest.mark.parametrize("port", [1, 8180, 65535])
    def test_port_boundary_values_pass(self, port: int) -> None:
        assert validate_network_bind(bind_port=port) is None

    @pytest.mark.parametrize("host", ["", "   ", b"0.0.0.0", 123, ["0.0.0.0"]])
    def test_invalid_host(self, host: Any) -> None:
        result = validate_network_bind(bind_host=host)
        assert result == {"error_code": "validation_error", "error_desc": "监听地址不能为空"}

    @pytest.mark.parametrize("port", [0, 65536, -1, "8180", 8180.5, True, False])
    def test_invalid_port(self, port: Any) -> None:
        result = validate_network_bind(bind_port=port)
        assert result == {"error_code": "validation_error", "error_desc": "监听端口必须是 1-65535 的整数"}

    def test_host_error_takes_priority_over_port(self) -> None:
        result = validate_network_bind(bind_host="  ", bind_port=0)
        assert result is not None
        assert result["error_desc"] == "监听地址不能为空"


class TestValidateAuthConfig:
    def test_disabled_without_token_passes(self) -> None:
        assert validate_auth_config(False, "") is None

    def test_enabled_with_token_passes(self) -> None:
        assert validate_auth_config(True, "my-token") is None

    @pytest.mark.parametrize("token", ["", "   ", None])
    def test_enabled_without_token(self, token: str | None) -> None:
        result = validate_auth_config(True, token)
        assert result == {
            "error_code": "auth_token_required",
            "error_desc": "启用访问认证时必须设置非空的口令（token）",
        }


# ---------------------------------------------------------------------------
# 全量聚合校验
# ---------------------------------------------------------------------------

class TestValidateSetting:
    def test_valid_setting_returns_empty_list(self) -> None:
        assert validate_setting(_valid_setting()) == []

    def test_collects_all_issues_in_one_call(self) -> None:
        data = _valid_setting_dict()
        data["language"] = "fr"
        data["bind_host"] = "   "
        data["bind_port"] = 70000
        data["max_resource_size_mb"] = 0
        data["auth"] = {"enabled": True, "token": "  "}
        data["third_party_services"] = {
            "deepseek": {"enabled": True, "api_key": ""},
            "xiaomi_mimo": {"enabled": True, "api_key": " "},
        }
        data["default_models"] = {"primary": "ghost@default", "vision": "ghost2@default"}
        data["llm_providers"] = [
            {
                "name": "default",
                "type": "openai",
                "api_key": PROVIDER_SECRET,
                "urls": {"openai": OPENAI_URL},
                "models": [
                    {"name": "glm-5.4", "protocol": "openai"},
                    {"name": "glm-5.4", "protocol": "openai"},
                ],
            },
            {
                "name": "default",
                "type": "openai",
                "api_key": "sk-other-secret",
                "urls": {"openai": OPENAI_URL},
                "models": [{"name": "glm-5.4", "protocol": "openai"}],
            },
        ]

        issues = validate_setting(SettingConfig.model_validate(data))
        got = [(issue.path, issue.code) for issue in issues]
        expected = [
            ("llm_providers", "duplicate_provider_name"),
            ("llm_providers.default.models", "duplicate_model_name"),
            ("default_models.primary", "invalid_model_ref"),
            ("default_models.vision", "invalid_model_ref"),
            ("language", "unsupported_language"),
            ("third_party_services.deepseek.api_key", "missing_api_key"),
            ("third_party_services.xiaomi_mimo.api_key", "missing_api_key"),
            ("bind_host", "invalid_bind_host"),
            ("bind_port", "invalid_bind_port"),
            ("auth.token", "auth_token_required"),
            ("max_resource_size_mb", "invalid_max_resource_size_mb"),
        ]
        assert got == expected

    def test_issue_messages_keep_controller_wording(self) -> None:
        data = _valid_setting_dict()
        data["default_models"] = {"primary": "ghost@default"}
        data["auth"] = {"enabled": True, "token": ""}
        data["bind_host"] = ""
        data["third_party_services"] = {"deepseek": {"enabled": True, "api_key": ""}}
        issues = validate_setting(SettingConfig.model_validate(data))
        messages = {issue.code: issue.message for issue in issues}
        assert messages["invalid_model_ref"] == "主模型引用的模型「ghost@default」不存在，请检查服务商和模型配置"
        assert messages["auth_token_required"] == "启用访问认证时必须设置非空的口令（token）"
        assert messages["invalid_bind_host"] == "监听地址不能为空"
        assert messages["missing_api_key"] == "启用 DeepSeek 搜索服务时必须配置 API Key"

    def test_duplicate_model_path_quotes_dotted_provider_name(self) -> None:
        data = _valid_setting_dict()
        data["default_models"] = {}
        data["llm_providers"] = [
            {
                "name": "my.provider",
                "type": "openai",
                "api_key": PROVIDER_SECRET,
                "urls": {"openai": OPENAI_URL},
                "models": [
                    {"name": "m1", "protocol": "openai"},
                    {"name": "m1", "protocol": "openai"},
                ],
            },
        ]
        issues = validate_setting(SettingConfig.model_validate(data))
        assert [(issue.path, issue.code) for issue in issues] == [
            ('llm_providers["my.provider"].models', "duplicate_model_name"),
        ]

    def test_duplicate_model_name_reported_once_per_name(self) -> None:
        data = _valid_setting_dict()
        data["default_models"] = {}
        data["llm_providers"] = [
            {
                "name": "default",
                "type": "openai",
                "api_key": PROVIDER_SECRET,
                "urls": {"openai": OPENAI_URL},
                "models": [
                    {"name": "dup", "protocol": "openai"},
                    {"name": "dup", "protocol": "openai"},
                    {"name": "dup", "protocol": "openai"},
                ],
            },
        ]
        issues = validate_setting(SettingConfig.model_validate(data))
        assert [(issue.path, issue.code) for issue in issues] == [
            ("llm_providers.default.models", "duplicate_model_name"),
        ]

    def test_schema_issues_come_from_pydantic_validation(self) -> None:
        setting = _valid_setting()
        setting.availability_config.retry_count = 99
        setting.context_config.compact_trigger_ratio = 2.0
        issues = validate_setting(setting)
        assert {issue.code for issue in issues} == {"schema_error"}
        paths = {issue.path for issue in issues}
        assert "availability_config.retry_count" in paths
        assert "context_config.compact_trigger_ratio" in paths

    def test_schema_extra_params_reserved_key(self) -> None:
        setting = _valid_setting()
        setting.llm_providers[0].models[0].extra_params = {"model": "hijack"}
        issues = validate_setting(setting)
        assert len(issues) == 1
        assert issues[0].code == "schema_error"
        assert "extra_params 包含保留字段" in issues[0].message

    def test_schema_workspace_root_null(self) -> None:
        setting = _valid_setting()
        setting.workspace_root = None
        issues = validate_setting(setting)
        assert [issue.code for issue in issues] == ["schema_error"]
        assert "workspace_root" in issues[0].message

    def test_negative_max_resource_size_mb(self) -> None:
        setting = _valid_setting()
        setting.max_resource_size_mb = -1
        issues = validate_setting(setting)
        assert [(issue.path, issue.code) for issue in issues] == [
            ("max_resource_size_mb", "invalid_max_resource_size_mb"),
        ]

    def test_validate_setting_does_not_mutate_setting(self) -> None:
        setting = _valid_setting()
        before = setting.model_dump(mode="json")
        validate_setting(setting)
        assert setting.model_dump(mode="json") == before

    def test_default_setting_uses_current_app_config(self, monkeypatch: pytest.MonkeyPatch) -> None:
        setting = SettingConfig.model_validate(_valid_setting_dict() | {"language": "fr"})
        monkeypatch.setattr(config_service.configUtil, "get_app_config", lambda: SimpleNamespace(setting=setting))
        issues = validate_setting()
        assert [(issue.path, issue.code) for issue in issues] == [("language", "unsupported_language")]

    def test_issue_to_dict(self) -> None:
        issue = ConfigValidationIssue(path="language", code="unsupported_language", message="bad")
        assert issue.to_dict() == {"path": "language", "code": "unsupported_language", "message": "bad"}


# ---------------------------------------------------------------------------
# test_llm_service（自 controller 下沉）
# ---------------------------------------------------------------------------

class TestTestLlmService:
    async def test_success_returns_model_text_duration_usage(self, monkeypatch: pytest.MonkeyPatch) -> None:
        captured: dict[str, Any] = {}

        async def fake_stream(request: Any, url: str, api_key: str, custom_llm_provider: str | None = None,
                              extra_headers: dict[str, str] | None = None) -> Any:
            captured.update(url=url, api_key=api_key, protocol=custom_llm_provider, extra_headers=extra_headers)
            return _fake_response(text="pong", usage=SimpleNamespace(model_dump=lambda: {"total_tokens": 12}))

        monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", fake_stream)
        provider = _provider_with_model()
        result = await config_service.test_llm_service(provider, provider.models[0], "openai")

        assert set(result) == {"model", "response_text", "duration_ms", "usage", "test_mode"}
        assert result["model"] == "glm-5.4"
        assert result["response_text"] == "pong"
        assert isinstance(result["duration_ms"], int) and result["duration_ms"] >= 0
        assert result["usage"] == {"total_tokens": 12}
        assert result["test_mode"] == "agent_probe_stream_with_tools"
        assert captured["url"] == OPENAI_URL
        assert captured["api_key"] == PROVIDER_SECRET
        assert captured["protocol"] == "openai"
        assert captured["extra_headers"] == {}

    async def test_reasoning_content_fallback(self, monkeypatch: pytest.MonkeyPatch) -> None:
        async def fake_stream(*args: Any, **kwargs: Any) -> Any:
            return _fake_response(text="", reasoning="thinking...")

        monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", fake_stream)
        provider = _provider_with_model()
        result = await config_service.test_llm_service(provider, provider.models[0], "openai")
        assert result["response_text"] == "thinking..."
        assert result["usage"] is None

    async def test_tool_calls_fallback(self, monkeypatch: pytest.MonkeyPatch) -> None:
        async def fake_stream(*args: Any, **kwargs: Any) -> Any:
            return _fake_response(text="", tool_calls=[SimpleNamespace(function_name="web_search")])

        monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", fake_stream)
        provider = _provider_with_model()
        result = await config_service.test_llm_service(provider, provider.models[0], "openai")
        assert result["response_text"] == "[tool_calls] web_search"

    async def test_empty_choices_returns_empty_text(self, monkeypatch: pytest.MonkeyPatch) -> None:
        async def fake_stream(*args: Any, **kwargs: Any) -> Any:
            return SimpleNamespace(choices=[], usage=None)

        monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", fake_stream)
        provider = _provider_with_model()
        result = await config_service.test_llm_service(provider, provider.models[0], "openai")
        assert result["response_text"] == ""

    async def test_exception_propagates(self, monkeypatch: pytest.MonkeyPatch) -> None:
        async def fake_stream(*args: Any, **kwargs: Any) -> Any:
            raise RuntimeError("boom")

        monkeypatch.setattr(config_service.llmApiUtil, "send_request_stream", fake_stream)
        provider = _provider_with_model()
        with pytest.raises(RuntimeError, match="boom"):
            await config_service.test_llm_service(provider, provider.models[0], "openai")


# ---------------------------------------------------------------------------
# test_llm_target
# ---------------------------------------------------------------------------

class TestTestLlmTarget:
    async def test_form_a_model_at_provider_success(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, text="pong")
        result = await config_service.test_llm_target(_valid_setting(), "glm-5.4@default")

        assert result["success"] is True
        assert result["provider"] == "default"
        assert result["model"] == "glm-5.4"
        assert result["protocol"] == "openai"
        assert isinstance(result["duration_ms"], int) and result["duration_ms"] >= 0
        assert result["response_preview"] == "pong"
        assert result["usage"] is None
        assert result["auto_selected_model"] is None

    async def test_form_a_splits_on_last_at_sign(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, text="pong")
        data = _valid_setting_dict()
        data["default_models"] = {}
        data["llm_providers"][0]["models"] = [{"name": "qwen@8b", "protocol": "openai"}]
        setting = SettingConfig.model_validate(data)

        result = await config_service.test_llm_target(setting, "qwen@8b@default")

        assert result["success"] is True
        assert result["provider"] == "default"
        assert result["model"] == "qwen@8b"
        assert result["auto_selected_model"] is None

    async def test_form_a_unknown_provider(self) -> None:
        with pytest.raises(ConfigServiceError) as excinfo:
            await config_service.test_llm_target(_valid_setting(), "glm-5.4@ghost")
        assert excinfo.value.code == "provider_not_found"
        assert "ghost" in excinfo.value.message

    async def test_form_a_unknown_model(self) -> None:
        with pytest.raises(ConfigServiceError) as excinfo:
            await config_service.test_llm_target(_valid_setting(), "ghost-model@default")
        assert excinfo.value.code == "model_not_found"
        assert "ghost-model" in excinfo.value.message

    async def test_form_b_auto_selects_first_enabled_model(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, text="pong")
        data = _valid_setting_dict()
        data["default_models"] = {}
        data["llm_providers"][0]["models"] = [
            {"name": "off-model", "protocol": "openai", "enabled": False},
            {"name": "glm-5.4", "protocol": "openai", "enabled": True},
            {"name": "glm-second", "protocol": "openai", "enabled": True},
        ]
        setting = SettingConfig.model_validate(data)

        result = await config_service.test_llm_target(setting, "llm_providers.default")

        assert result["success"] is True
        assert result["provider"] == "default"
        assert result["model"] == "glm-5.4"
        assert result["auto_selected_model"] == "glm-5.4"

    @pytest.mark.parametrize("target", ['llm_providers["my.provider"]', "llm_providers['my.provider']"])
    async def test_form_b_quoted_dotted_provider_name(self, monkeypatch: pytest.MonkeyPatch, target: str) -> None:
        _patch_stream(monkeypatch, text="pong")
        data = _valid_setting_dict()
        data["default_models"] = {}
        data["llm_providers"] = [
            {
                "name": "my.provider",
                "type": "openai",
                "api_key": PROVIDER_SECRET,
                "urls": {"openai": OPENAI_URL},
                "models": [{"name": "glm-5.4", "protocol": "openai"}],
            },
        ]
        setting = SettingConfig.model_validate(data)

        result = await config_service.test_llm_target(setting, target)

        assert result["success"] is True
        assert result["provider"] == "my.provider"
        assert result["model"] == "glm-5.4"
        assert result["auto_selected_model"] == "glm-5.4"

    async def test_form_b_unknown_provider(self) -> None:
        with pytest.raises(ConfigServiceError) as excinfo:
            await config_service.test_llm_target(_valid_setting(), "llm_providers.ghost")
        assert excinfo.value.code == "provider_not_found"
        assert "ghost" in excinfo.value.message

    async def test_form_b_provider_without_enabled_model(self) -> None:
        data = _valid_setting_dict()
        data["default_models"] = {}
        data["llm_providers"][0]["models"] = [
            {"name": "glm-5.4", "protocol": "openai", "enabled": False},
        ]
        setting = SettingConfig.model_validate(data)

        with pytest.raises(ConfigServiceError) as excinfo:
            await config_service.test_llm_target(setting, "llm_providers.default")

        assert excinfo.value.code == "no_enabled_model"
        assert excinfo.value.message == "该供应商下没有启用的模型，请改用 `config test <模型名>@<供应商名>` 指定模型"

    @pytest.mark.parametrize(
        "target",
        [
            "",
            "   ",
            "glm-5.4",
            "default",
            "llm_providers",
            "llm_providers.",
            "llm_providers.default.models",
            'llm_providers["unclosed',
            "a@",
            "@b",
            "@",
        ],
    )
    async def test_invalid_target_format(self, target: str) -> None:
        with pytest.raises(ConfigServiceError) as excinfo:
            await config_service.test_llm_target(_valid_setting(), target)
        assert excinfo.value.code == "invalid_test_target"
        assert "llm_providers.<供应商名>" in excinfo.value.message

    async def test_probe_failure_returns_llm_test_failed(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, error=RuntimeError("boom"))
        result = await config_service.test_llm_target(_valid_setting(), "glm-5.4@default")

        assert result["success"] is False
        assert result["error_code"] == "llm_test_failed"
        assert result["message"] == "boom"
        assert result["provider"] == "default"
        assert result["model"] == "glm-5.4"

    async def test_probe_failure_message_is_sanitized(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, error=RuntimeError(f"401 Unauthorized for key {PROVIDER_SECRET}"))
        result = await config_service.test_llm_target(_valid_setting(), "glm-5.4@default")

        assert result["success"] is False
        assert PROVIDER_SECRET not in result["message"]
        assert result["message"] == "401 Unauthorized for key ***"

    async def test_success_preview_is_truncated(self, monkeypatch: pytest.MonkeyPatch) -> None:
        long_text = "x" * (LLM_TEST_PREVIEW_MAX_LEN + 50)
        _patch_stream(monkeypatch, text=long_text)
        result = await config_service.test_llm_target(_valid_setting(), "glm-5.4@default")

        assert result["response_preview"] == long_text[:LLM_TEST_PREVIEW_MAX_LEN] + "…"
        assert len(result["response_preview"]) == LLM_TEST_PREVIEW_MAX_LEN + 1

    async def test_success_preview_masks_secret_echoed_in_response(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, text=f"echo {PROVIDER_SECRET} done")
        result = await config_service.test_llm_target(_valid_setting(), "glm-5.4@default")

        assert result["response_preview"] == "echo *** done"
        assert PROVIDER_SECRET not in result["response_preview"]

    async def test_uses_passed_setting_instead_of_current_config(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, text="pong")
        # 当前进程配置为空配置（没有 default 供应商）：若误用当前配置必然 provider_not_found
        monkeypatch.setattr(
            config_service.configUtil,
            "get_app_config",
            lambda: SimpleNamespace(setting=SettingConfig()),
        )

        result = await config_service.test_llm_target(_valid_setting(), "glm-5.4@default")

        assert result["success"] is True
        assert result["provider"] == "default"

    async def test_none_setting_falls_back_to_current_app_config(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_stream(monkeypatch, text="pong")
        setting = _valid_setting()
        monkeypatch.setattr(
            config_service.configUtil,
            "get_app_config",
            lambda: SimpleNamespace(setting=setting),
        )

        result = await config_service.test_llm_target(None, "glm-5.4@default")

        assert result["success"] is True
        assert result["provider"] == "default"
