"""检查 GitHub 最新版本，内存缓存 12 小时。

#780：结果分「成功 / 失败」两种形态：
- 成功：`ok=True`，`has_update` / `latest_version` / ... 照旧；
- 失败：`ok=False` + `error_code` / `error`，且 `latest_version` 留空（**不冒充「已是最新」**），
  失败结果**不写缓存**（否则用户再点「检查更新」12 小时内都只会看到同一个失败）。
"""

import json
import logging
import re
import ssl
import time
from typing import Any

import certifi
import tornado.httpclient

from util import configUtil
from version import __version__

logger = logging.getLogger(__name__)

_GITHUB_RELEASES_URL = "https://api.github.com/repos/alexazhou/togobot/releases/latest"
# 匿名请求 api.github.com 容易 403 限流（60 次/小时/IP）。兜底走网页端：`.../releases/latest`
# 会 302 到 `.../releases/tag/<tag>`，从 Location 里取出标签名（拿不到 release notes）。
_GITHUB_RELEASES_PAGE_URL = "https://github.com/alexazhou/togobot/releases/latest"
_CACHE_TTL_SECONDS = 12 * 60 * 60  # 12 hours
_USER_AGENT = "Togobot-UpdateChecker"

_cached_result: dict[str, Any] | None = None
_cached_at: float = 0.0


def _parse_version(version_str: str) -> tuple[int, ...]:
    """将 'v0.3.8' 或 '0.3.8' 解析为可比较的元组。"""
    cleaned = version_str.strip().lstrip("vV")
    match = re.match(r"^(\d+)\.(\d+)\.(\d+)", cleaned)
    if not match:
        return (0, 0, 0)
    return tuple(int(x) for x in match.groups())


def is_newer_version(latest: str, current: str) -> bool:
    """判断 latest 是否比 current 更新。"""
    return _parse_version(latest) > _parse_version(current)


def _ssl_context() -> ssl.SSLContext:
    """带 `certifi` CA 包的 TLS 上下文。

    与 `webFetchTool` / `deepseekService` / `xiaomiMimoService` 同一口径（`certifi.where()`）；
    tornado 自带的 CA 来源在部分机器上会 `CERTIFICATE_VERIFY_FAILED: unable to get local
    issuer certificate`（#780）。这里是**提供可信 CA 包**，不是关校验。
    """
    return ssl.create_default_context(cafile=certifi.where())


def _success_result(current: str, latest_version: str, release_url: str, release_notes: str) -> dict[str, Any]:
    return {
        "ok": True,
        "has_update": is_newer_version(latest_version, current),
        "current_version": current,
        "latest_version": latest_version,
        "release_url": release_url,
        "release_notes": release_notes,
        "error_code": "",
        "error": "",
    }


def _failure_result(current: str, error_code: str, error: str) -> dict[str, Any]:
    """检查失败的结果：显式 `ok=False`，不把 `current_version` 冒充成 `latest_version`。"""
    return {
        "ok": False,
        "has_update": False,
        "current_version": current,
        "latest_version": "",
        "release_url": "",
        "release_notes": "",
        "error_code": error_code,
        "error": error,
    }


async def check_for_update(force: bool = False) -> dict[str, Any]:
    """检查是否有新版本可用。

    Args:
        force: 为 True 时跳过缓存，强制请求 GitHub。

    Returns:
        {
            "ok": bool,                # False = 这次没查成（见 error_code / error）
            "has_update": bool,
            "current_version": str,
            "latest_version": str,     # ok=False 时为空串
            "release_url": str,
            "release_notes": str,
            "error_code": str,         # ok=True 时为空串
            "error": str,              # ok=True 时为空串
        }
    """
    global _cached_result, _cached_at

    # dev.latest_release 优先：手动指定版本号，跳过 GitHub API，方便测试更新 UI
    current = __version__
    setting = configUtil.get_app_config().setting
    dev_release = setting.dev.latest_release
    if dev_release:
        return {
            "ok": True,
            "has_update": is_newer_version(dev_release, current),
            "current_version": current,
            "latest_version": dev_release.lstrip("v"),
            "release_url": "",
            "release_notes": "",
            "error_code": "",
            "error": "",
        }

    now = time.time()
    if not force and _cached_result is not None and (now - _cached_at) < _CACHE_TTL_SECONDS:
        return _cached_result

    result = await _fetch_github_release()
    if result["ok"]:
        # 只缓存成功结果：失败进了缓存，用户再点「检查更新」12 小时内都看不到新结果
        _cached_result = result
        _cached_at = now
    return result


async def _fetch_github_release() -> dict[str, Any]:
    """从 GitHub API 获取最新 release 信息；查不到就返回 `ok=False` 的结果。"""
    current = __version__
    http_client = tornado.httpclient.AsyncHTTPClient()
    request = tornado.httpclient.HTTPRequest(
        url=_GITHUB_RELEASES_URL,
        method="GET",
        headers={
            "Accept": "application/vnd.github.v3+json",
            "User-Agent": _USER_AGENT,
        },
        request_timeout=10,
        ssl_options=_ssl_context(),
    )
    try:
        response = await http_client.fetch(request, raise_error=False)
    except Exception as e:
        logger.warning("Failed to check for updates: %s", e)
        return _failure_result(current, "network_error", str(e))

    if response.code == 200:
        try:
            data = json.loads(response.body)
        except Exception as e:
            logger.warning("GitHub releases API returned unparsable body: %s", e)
            return _failure_result(current, "parse_error", str(e))

        tag_name = str(data.get("tag_name") or "") if isinstance(data, dict) else ""
        if not tag_name:
            logger.warning("GitHub releases API payload has no tag_name: %r", str(data)[:200])
            return _failure_result(current, "parse_error", "missing tag_name")

        html_url = str(data.get("html_url") or "")
        body = data.get("body") or ""
        return _success_result(current, tag_name.lstrip("v"), html_url, body[:2000])

    # 非 200（常见是 403 匿名限流）：退回网页端 302 Location 取标签名
    logger.warning("GitHub releases API returned %d; trying releases/latest redirect", response.code)
    fallback = await _fetch_latest_tag_via_redirect(http_client, current)
    if fallback is not None:
        return fallback

    error_code = "rate_limited" if response.code in (403, 429) else "http_error"
    return _failure_result(current, error_code, f"api.github.com returned HTTP {response.code}")


async def _fetch_latest_tag_via_redirect(
    http_client: tornado.httpclient.AsyncHTTPClient,
    current: str,
) -> dict[str, Any] | None:
    """兜底：`.../releases/latest` 的 302 Location 里带 tag 名；取不到返回 None。"""
    request = tornado.httpclient.HTTPRequest(
        url=_GITHUB_RELEASES_PAGE_URL,
        method="GET",
        headers={"User-Agent": _USER_AGENT},
        follow_redirects=False,
        request_timeout=10,
        ssl_options=_ssl_context(),
    )
    try:
        response = await http_client.fetch(request, raise_error=False)
    except Exception as e:
        logger.warning("Fallback update check failed: %s", e)
        return None

    if response.code not in (301, 302, 303, 307, 308):
        logger.warning("Fallback update check returned %d", response.code)
        return None

    location = str(response.headers.get("Location") or "")
    match = re.search(r"/releases/tag/([^/?#]+)", location)
    if not match:
        logger.warning("Fallback update check: no tag in Location %r", location)
        return None

    return _success_result(current, match.group(1).lstrip("v"), location, "")
