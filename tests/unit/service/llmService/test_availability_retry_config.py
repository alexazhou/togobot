from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from service.llmService import core as llm_core
from util import configUtil
from util.configUtil.configTypes import LlmAvailabilityConfig, SettingConfig


def test_availability_config_defaults_and_bounds():
    cfg = LlmAvailabilityConfig()
    assert cfg.retry_count == 7
    assert SettingConfig().availability_config.retry_count == 7
    assert LlmAvailabilityConfig(retry_count=0).retry_count == 0
    assert LlmAvailabilityConfig(retry_count=20).retry_count == 20
    with pytest.raises(Exception):
        LlmAvailabilityConfig(retry_count=-1)
    with pytest.raises(Exception):
        LlmAvailabilityConfig(retry_count=21)


@pytest.mark.asyncio
async def test_send_with_retry_respects_configured_zero_retries(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        configUtil,
        "get_app_config",
        lambda: SimpleNamespace(setting=SimpleNamespace(availability_config=LlmAvailabilityConfig(retry_count=0))),
    )
    retryable = next(iter(llm_core.RETRYABLE_CATEGORIES))
    monkeypatch.setattr(llm_core, "classify_llm_error", lambda _e: retryable)
    sleep_mock = AsyncMock()
    monkeypatch.setattr(llm_core.asyncio, "sleep", sleep_mock)

    send_mock = AsyncMock(side_effect=RuntimeError("rate limit"))
    with pytest.raises(RuntimeError, match="rate limit"):
        await llm_core._send_with_retry(send_mock, (), {"request_id": "r1"})

    assert send_mock.await_count == 1
    assert sleep_mock.await_count == 0


@pytest.mark.asyncio
async def test_send_with_retry_respects_configured_count_and_caps_delay(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        configUtil,
        "get_app_config",
        lambda: SimpleNamespace(setting=SimpleNamespace(availability_config=LlmAvailabilityConfig(retry_count=9))),
    )
    retryable = next(iter(llm_core.RETRYABLE_CATEGORIES))
    monkeypatch.setattr(llm_core, "classify_llm_error", lambda _e: retryable)
    sleep_mock = AsyncMock()
    monkeypatch.setattr(llm_core.asyncio, "sleep", sleep_mock)

    send_mock = AsyncMock(side_effect=RuntimeError("timeout"))
    with pytest.raises(RuntimeError, match="timeout"):
        await llm_core._send_with_retry(send_mock, (), {"request_id": "r2"})

    assert send_mock.await_count == 10
    delays = [call.args[0] for call in sleep_mock.await_args_list]
    assert delays == [2, 4, 8, 16, 32, 32, 32, 32, 32]
