"""updateService 单元测试：版本解析、比较、缓存、GitHub 请求。"""

import asyncio
import json
import time
from unittest import mock

import pytest

# 确保 src 在 Python 路径中
import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "../../src"))

import service.updateService as updateService
from service.updateService import (
    _parse_version,
    is_newer_version,
    check_for_update,
    _CACHE_TTL_SECONDS,
)

def _mock_get_app_config():
    """返回一个 mock AppConfig，dev.latest_release 为空。"""
    from util.configUtil.configTypes import AppConfig, SettingConfig, DevConfig
    app_config = AppConfig(setting=SettingConfig(version="v2"))
    return app_config

@pytest.fixture(autouse=True)
def mock_version(monkeypatch):
    monkeypatch.setattr(updateService, "__version__", "0.3.8")


# ───────────────────── _parse_version ─────────────────────

class TestParseVersion:
    """_parse_version 将版本字符串解析为可比较的元组。"""

    def test_standard_version(self):
        assert _parse_version("0.3.8") == (0, 3, 8)

    def test_version_with_v_prefix(self):
        assert _parse_version("v0.3.8") == (0, 3, 8)

    def test_version_with_uppercase_v(self):
        assert _parse_version("V1.2.3") == (1, 2, 3)

    def test_version_with_leading_whitespace(self):
        assert _parse_version("  v1.0.0") == (1, 0, 0)

    def test_version_with_trailing_junk(self):
        """带后缀如 -beta 时只取前三段。"""
        assert _parse_version("1.2.3-beta") == (1, 2, 3)

    def test_invalid_version_returns_zeros(self):
        assert _parse_version("abc") == (0, 0, 0)

    def test_empty_string_returns_zeros(self):
        assert _parse_version("") == (0, 0, 0)

    def test_two_part_version_returns_zeros(self):
        """只有两段的版本号不匹配 x.y.z 模式。"""
        assert _parse_version("1.2") == (0, 0, 0)

    def test_large_numbers(self):
        assert _parse_version("10.20.30") == (10, 20, 30)


# ───────────────────── is_newer_version ─────────────────────

class TestIsNewerVersion:
    """is_newer_version 判断 latest 是否比 current 更新。"""

    def test_patch_bump(self):
        assert is_newer_version("0.3.9", "0.3.8") is True

    def test_minor_bump(self):
        assert is_newer_version("0.4.0", "0.3.8") is True

    def test_major_bump(self):
        assert is_newer_version("1.0.0", "0.3.8") is True

    def test_same_version(self):
        assert is_newer_version("0.3.8", "0.3.8") is False

    def test_older_version(self):
        assert is_newer_version("0.3.7", "0.3.8") is False

    def test_with_v_prefix(self):
        assert is_newer_version("v0.3.9", "v0.3.8") is True

    def test_mixed_prefix(self):
        assert is_newer_version("v0.3.9", "0.3.8") is True

    def test_invalid_latest_returns_false(self):
        assert is_newer_version("invalid", "0.3.8") is False

    def test_invalid_current_makes_comparison_biased(self):
        """current 无效时解析为 (0,0,0)，任何有效 latest 都大于它。"""
        assert is_newer_version("0.0.1", "invalid") is True


# ───────────────────── check_for_update (缓存逻辑) ─────────────────────

class TestCheckForUpdateCache:
    """check_for_update 的缓存行为。"""

    def setup_method(self):
        """每个测试前重置全局缓存。"""
        updateService._cached_result = None
        updateService._cached_at = 0.0

    def teardown_method(self):
        """每个测试后重置全局缓存。"""
        updateService._cached_result = None
        updateService._cached_at = 0.0

    @pytest.mark.asyncio
    async def test_first_call_fetches_from_github(self):
        """首次调用应请求 GitHub API。"""
        mock_response = mock.MagicMock()
        mock_response.code = 200
        mock_response.body = json.dumps({
            "tag_name": "v99.0.0",
            "html_url": "https://github.com/test",
            "body": "release notes",
        }).encode()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=False)

        assert result["has_update"] is True
        assert result["current_version"] == "0.3.8"
        assert result["latest_version"] == "99.0.0"
        assert result["release_url"] == "https://github.com/test"
        assert result["release_notes"] == "release notes"
        mock_client.fetch.assert_called_once()

    @pytest.mark.asyncio
    async def test_second_call_uses_cache(self):
        """缓存未过期时不应再次请求 GitHub。"""
        # 预设缓存
        updateService._cached_result = {
            "has_update": True,
            "current_version": "0.3.8",
            "latest_version": "99.0.0",
            "release_url": "",
            "release_notes": "",
        }
        updateService._cached_at = time.time()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock()
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=False)

        assert result["latest_version"] == "99.0.0"
        mock_client.fetch.assert_not_called()

    @pytest.mark.asyncio
    async def test_force_bypasses_cache(self):
        """force=True 应跳过缓存，强制请求 GitHub。"""
        updateService._cached_result = {
            "has_update": False,
            "current_version": "0.3.8",
            "latest_version": "0.3.8",
            "release_url": "",
            "release_notes": "",
        }
        updateService._cached_at = time.time()

        mock_response = mock.MagicMock()
        mock_response.code = 200
        mock_response.body = json.dumps({
            "tag_name": "v99.0.0",
            "html_url": "https://github.com/test",
            "body": "notes",
        }).encode()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["has_update"] is True
        assert result["latest_version"] == "99.0.0"
        mock_client.fetch.assert_called_once()

    @pytest.mark.asyncio
    async def test_expired_cache_refetches(self):
        """缓存过期后应重新请求 GitHub。"""
        updateService._cached_result = {
            "has_update": False,
            "current_version": "0.3.8",
            "latest_version": "0.3.8",
            "release_url": "",
            "release_notes": "",
        }
        # 设置缓存时间为很久以前
        updateService._cached_at = time.time() - _CACHE_TTL_SECONDS - 1

        mock_response = mock.MagicMock()
        mock_response.code = 200
        mock_response.body = json.dumps({
            "tag_name": "v99.0.0",
            "html_url": "https://github.com/test",
            "body": "",
        }).encode()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=False)

        assert result["latest_version"] == "99.0.0"
        mock_client.fetch.assert_called_once()


# ───────────────────── _fetch_github_release (错误处理) ─────────────────────

class TestFetchGithubRelease:
    """_fetch_github_release 的异常和边界处理。"""

    def setup_method(self):
        updateService._cached_result = None
        updateService._cached_at = 0.0

    def teardown_method(self):
        updateService._cached_result = None
        updateService._cached_at = 0.0

    @pytest.mark.asyncio
    async def test_non_200_returns_failure(self):
        """GitHub API 返回非 200（且网页端兜底也不成）时返回失败结果，不冒充「已是最新」。"""
        mock_response = mock.MagicMock()
        mock_response.code = 403
        mock_response.headers = {}

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is False
        assert result["has_update"] is False
        # 失败时不许把 current 冒充成 latest（前端据此不显示「已是最新版本」）
        assert result["latest_version"] == ""
        assert result["error_code"] == "rate_limited"
        assert "403" in result["error"]

    @pytest.mark.asyncio
    async def test_network_error_returns_failure(self):
        """网络异常时返回失败结果（ok=False + 原因），不抛出。"""
        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(side_effect=Exception("timeout"))
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is False
        assert result["has_update"] is False
        assert result["latest_version"] == ""
        assert result["error_code"] == "network_error"
        assert "timeout" in result["error"]

    @pytest.mark.asyncio
    async def test_release_notes_truncated(self):
        """release notes 超过 2000 字符时截断。"""
        long_body = "x" * 3000
        mock_response = mock.MagicMock()
        mock_response.code = 200
        mock_response.body = json.dumps({
            "tag_name": "v0.3.8",
            "html_url": "https://github.com/test",
            "body": long_body,
        }).encode()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert len(result["release_notes"]) == 2000

    @pytest.mark.asyncio
    async def test_no_update_when_same_version(self):
        """GitHub tag 与当前版本相同时 has_update=False。"""
        mock_response = mock.MagicMock()
        mock_response.code = 200
        mock_response.body = json.dumps({
            "tag_name": "v0.3.8",
            "html_url": "https://github.com/test",
            "body": "",
        }).encode()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["has_update"] is False
        assert result["latest_version"] == "0.3.8"

    @pytest.mark.asyncio
    async def test_empty_body_returns_empty_notes(self):
        """body 为空时 release_notes 为空字符串。"""
        mock_response = mock.MagicMock()
        mock_response.code = 200
        mock_response.body = json.dumps({
            "tag_name": "v0.3.8",
            "html_url": "https://github.com/test",
            "body": None,
        }).encode()

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=mock_response)
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["release_notes"] == ""


# ───────────────────── #780：成功/失败的契约、SSL、缓存与 302 兜底 ─────────────────────


def _resp(code: int, body: bytes = b"", headers: dict | None = None):
    r = mock.MagicMock()
    r.code = code
    r.body = body
    r.headers = headers or {}
    return r


def _release_body(tag: str, html_url: str = "https://github.com/test", body: str = "notes") -> bytes:
    return json.dumps({"tag_name": tag, "html_url": html_url, "body": body}).encode()


class TestUpdateCheckResultContract:
    """#780：失败必须显式 ok=False（不冒充「已是最新」），失败不写缓存，TLS 用 certifi CA。"""

    def setup_method(self):
        updateService._cached_result = None
        updateService._cached_at = 0.0

    def teardown_method(self):
        updateService._cached_result = None
        updateService._cached_at = 0.0

    @pytest.mark.asyncio
    async def test_success_sets_ok_and_is_cached(self):
        """成功：ok=True、字段齐；第二次非 force 调用直接吃缓存（不再请求）。"""
        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=_resp(200, _release_body("v99.0.0")))
                mock_client_cls.return_value = mock_client

                first = await check_for_update(force=False)
                second = await check_for_update(force=False)

        assert first["ok"] is True
        assert first["error_code"] == "" and first["error"] == ""
        assert first["latest_version"] == "99.0.0"
        assert second["latest_version"] == "99.0.0"
        assert mock_client.fetch.await_count == 1

    @pytest.mark.asyncio
    async def test_ssl_failure_is_reported_and_not_cached(self):
        """证书校验失败（SSL error）→ ok=False 带原因；且**不写缓存**，下一次调用会重新请求。"""
        ssl_error = Exception(
            "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate"
        )
        calls: list = []

        async def _fetch(request, raise_error=False):
            calls.append(request)
            if len(calls) == 1:
                raise ssl_error
            return _resp(200, _release_body("v99.0.0"))

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = _fetch
                mock_client_cls.return_value = mock_client

                failed = await check_for_update(force=False)
                assert len(calls) == 1

                assert failed["ok"] is False
                assert failed["has_update"] is False
                assert failed["latest_version"] == ""
                assert failed["error_code"] == "network_error"
                assert "CERTIFICATE_VERIFY_FAILED" in failed["error"]

                # 失败没进缓存：下一次调用必须重新打 GitHub（不是 12 小时内一直返回同一个失败）
                retried = await check_for_update(force=False)
                assert len(calls) == 2
                assert retried["ok"] is True
                assert retried["latest_version"] == "99.0.0"

    @pytest.mark.asyncio
    async def test_request_carries_certifi_ssl_context(self):
        """请求必须带 certifi CA 的 SSL 上下文（不是裸请求，也不是关校验）。"""
        import ssl as _ssl

        captured: list = []

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()

                async def _fetch(request, raise_error=False):
                    captured.append(request)
                    return _resp(200, _release_body("v0.3.8", body=""))

                mock_client.fetch = _fetch
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is True
        assert len(captured) == 1
        ctx = captured[0].ssl_options
        assert isinstance(ctx, _ssl.SSLContext)
        assert ctx.verify_mode == _ssl.CERT_REQUIRED
        # 装了 CA（certifi 包）才会有 x509_ca；空上下文是 0
        assert ctx.cert_store_stats()["x509_ca"] > 0

    @pytest.mark.asyncio
    async def test_rate_limited_403_falls_back_to_releases_latest_redirect(self):
        """api.github.com 403 限流 → 用 releases/latest 的 302 Location 取 tag 兜底。"""
        responses = [
            _resp(403),
            _resp(302, headers={"Location": "https://github.com/alexazhou/togobot/releases/tag/v99.0.0"}),
        ]
        requests: list = []

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()

                async def _fetch(request, raise_error=False):
                    requests.append(request)
                    return responses[len(requests) - 1]

                mock_client.fetch = _fetch
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is True
        assert result["latest_version"] == "99.0.0"
        assert result["has_update"] is True
        assert result["release_url"] == "https://github.com/alexazhou/togobot/releases/tag/v99.0.0"
        assert len(requests) == 2
        assert requests[1].url == "https://github.com/alexazhou/togobot/releases/latest"
        assert requests[1].follow_redirects is False
        assert isinstance(requests[1].ssl_options, __import__("ssl").SSLContext)

    @pytest.mark.asyncio
    async def test_rate_limited_with_failed_fallback_reports_failure(self):
        """403 + 兜底也拿不到 tag → ok=False（rate_limited），不冒充「已是最新」。"""
        responses = [_resp(403), _resp(404)]

        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()

                async def _fetch(request, raise_error=False):
                    return responses.pop(0)

                mock_client.fetch = _fetch
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is False
        assert result["latest_version"] == ""
        assert result["error_code"] == "rate_limited"

    @pytest.mark.asyncio
    async def test_unparsable_body_reports_parse_error(self):
        """200 但 body 不是 JSON → ok=False（parse_error）。"""
        with mock.patch("util.configUtil.get_app_config", side_effect=_mock_get_app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock(return_value=_resp(200, b"not json"))
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is False
        assert result["latest_version"] == ""
        assert result["error_code"] == "parse_error"
        assert result["error"] != ""

    @pytest.mark.asyncio
    async def test_dev_latest_release_override_still_ok(self):
        """`dev.latest_release` 开关语义不变：直接给版本号、不请求 GitHub、结果为 ok=True。"""
        from util.configUtil.configTypes import AppConfig, SettingConfig

        app_config = AppConfig(setting=SettingConfig(version="v2"))
        app_config.setting.dev.latest_release = "v99.0.0"

        with mock.patch("util.configUtil.get_app_config", return_value=app_config):
            with mock.patch("tornado.httpclient.AsyncHTTPClient") as mock_client_cls:
                mock_client = mock.MagicMock()
                mock_client.fetch = mock.AsyncMock()
                mock_client_cls.return_value = mock_client

                result = await check_for_update(force=True)

        assert result["ok"] is True
        assert result["has_update"] is True
        assert result["latest_version"] == "99.0.0"
        mock_client.fetch.assert_not_called()
