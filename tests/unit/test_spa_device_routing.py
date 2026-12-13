"""`_SPAHandler` 的 PC/手机同 URL 分流行为测试（#543 §3.2 / §3.3 / §5.1）。

后端静态路由在此之前**零测试覆盖**：`/` 恒返回 `index.html`、任何 404 都回退
`index.html`。本文件用真实 Tornado `Application`（异步 HTTP 客户端打真请求），
而不是直接调 handler 方法 —— 只有真请求才能验到 `Set-Cookie` / `302 Location` /
`Vary` / `X-Device-Target` 这些「用户和代理真正看到的东西」。

壳文件用的是临时目录里的哨兵文件，不依赖仓库里有没有构建产物（`assets/frontend/`
在源码树里是构建生成、不进 git），因此这组用例在干净检出上也能跑。
"""
from __future__ import annotations

import os
import tempfile

import tornado.web
from tornado.testing import AsyncHTTPTestCase

from route import _SPAHandler

PC_SHELL_BODY = "<!doctype html><title>pc-shell-sentinel</title>"
MOBILE_SHELL_BODY = "<!doctype html><title>mobile-shell-sentinel</title>"
PC_MARK = "pc-shell-sentinel"
MOBILE_MARK = "mobile-shell-sentinel"

DESKTOP_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)


class SPADeviceRoutingTest(AsyncHTTPTestCase):
    """每个用例都通过真实 HTTP 请求验证「请求 → 判定 → 壳文件 + 响应头」。"""

    def get_app(self) -> tornado.web.Application:
        self.docroot = tempfile.mkdtemp(prefix="spa-device-routing-")
        self._write("index.html", PC_SHELL_BODY)
        self._write("mobile.html", MOBILE_SHELL_BODY)
        self._write("manifest.webmanifest", '{"start_url": "/mobile.html"}')
        self._write(os.path.join("assets", "app-abc123.js"), "console.log(1);")
        return tornado.web.Application(
            [(r"/(.*)", _SPAHandler, {"path": self.docroot, "default_filename": "index.html"})],
            compress_response=True,
        )

    def _write(self, rel_path: str, content: str) -> None:
        full = os.path.join(self.docroot, rel_path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as f:
            f.write(content)

    # ------------------------------------------------------------ 辅助断言

    def _assert_body(self, resp, mark: str) -> None:
        self.assertEqual(resp.code, 200)
        self.assertIn(mark, resp.body.decode("utf-8"))

    def _assert_shell_headers(self, resp, expected_target: str) -> None:
        self.assertEqual(resp.headers["X-Device-Target"], expected_target)
        vary = resp.headers["Vary"]
        self.assertIn("User-Agent", vary)
        self.assertIn("Sec-CH-UA-Mobile", vary)
        self.assertIn("no-store", resp.headers["Cache-Control"])
        self.assertEqual(resp.headers["Pragma"], "no-cache")

    # -------------------------------------------------------- 1. `/` 分流

    def test_root_desktop_ua_gets_pc_shell_on_same_url(self):
        resp = self.fetch("/", headers={"User-Agent": DESKTOP_UA})
        self._assert_body(resp, PC_MARK)
        self._assert_shell_headers(resp, "pc")

    def test_root_mobile_ua_gets_mobile_shell_on_same_url(self):
        resp = self.fetch("/", headers={"User-Agent": IPHONE_UA})
        self._assert_body(resp, MOBILE_MARK)
        self._assert_shell_headers(resp, "mobile")

    def test_root_without_user_agent_defaults_to_pc(self):
        resp = self.fetch("/")
        self._assert_body(resp, PC_MARK)
        self._assert_shell_headers(resp, "pc")

    def test_empty_path_resolves_like_root(self):
        """`r"/(.*)"` 对 `GET /` 捕获到的是空串，必须和 `/` 同判。"""
        resp = self.fetch("", headers={"User-Agent": IPHONE_UA})
        self._assert_body(resp, MOBILE_MARK)

    def test_sec_ch_ua_mobile_hint_overrides_desktop_ua(self):
        resp = self.fetch("/", headers={"User-Agent": DESKTOP_UA, "Sec-CH-UA-Mobile": "?1"})
        self._assert_body(resp, MOBILE_MARK)
        self._assert_shell_headers(resp, "mobile")

    def test_cookie_override_wins_over_user_agent(self):
        resp = self.fetch("/", headers={"User-Agent": DESKTOP_UA, "Cookie": "tg_view=mobile"})
        self._assert_body(resp, MOBILE_MARK)
        self._assert_shell_headers(resp, "mobile")

        resp = self.fetch("/", headers={"User-Agent": IPHONE_UA, "Cookie": "tg_view=pc"})
        self._assert_body(resp, PC_MARK)
        self._assert_shell_headers(resp, "pc")

    # ------------------------------------------- 2. 显式入口与静态资源直达

    def test_explicit_index_html_stays_pc_even_for_mobile_ua(self):
        resp = self.fetch("/index.html", headers={"User-Agent": IPHONE_UA})
        self._assert_body(resp, PC_MARK)
        # 响应头必须说「返回的这一端」，不能写判定结果（否则排障时自相矛盾）
        self.assertEqual(resp.headers["X-Device-Target"], "pc")

    def test_explicit_mobile_html_stays_mobile_even_for_desktop_ua(self):
        resp = self.fetch("/mobile.html", headers={"User-Agent": DESKTOP_UA})
        self._assert_body(resp, MOBILE_MARK)
        self.assertEqual(resp.headers["X-Device-Target"], "mobile")

    def test_hashed_asset_is_served_verbatim(self):
        resp = self.fetch("/assets/app-abc123.js", headers={"User-Agent": IPHONE_UA})
        self.assertEqual(resp.code, 200)
        self.assertEqual(resp.body, b"console.log(1);")
        # 非壳文件不加设备头（它是双端共用的静态资源）
        self.assertNotIn("X-Device-Target", resp.headers)

    # ------------------------------------------------------- 3. `?view=` 切换

    def test_view_pc_sets_cookie_and_redirects_to_clean_root(self):
        resp = self.fetch("/?view=pc", headers={"User-Agent": IPHONE_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        self.assertEqual(resp.headers["Location"], "/")
        cookie = resp.headers["Set-Cookie"]
        self.assertIn("tg_view=pc", cookie)
        self.assertIn("Max-Age=31536000", cookie)
        self.assertIn("Path=/", cookie)
        self.assertIn("SameSite=Lax", cookie)
        # 切换用的 302 不能被代理缓存，否则「切回」会失效
        self.assertIn("no-store", resp.headers["Cache-Control"])
        self.assertIn("Sec-CH-UA-Mobile", resp.headers["Vary"])

    def test_view_mobile_sets_cookie_and_redirects_to_clean_root(self):
        resp = self.fetch("/?view=mobile", headers={"User-Agent": DESKTOP_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        self.assertEqual(resp.headers["Location"], "/")
        self.assertIn("tg_view=mobile", resp.headers["Set-Cookie"])
        self.assertIn("Max-Age=31536000", resp.headers["Set-Cookie"])

    def test_view_auto_clears_cookie(self):
        resp = self.fetch("/?view=auto", headers={"Cookie": "tg_view=mobile"}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        self.assertEqual(resp.headers["Location"], "/")
        cookie = resp.headers["Set-Cookie"]
        self.assertIn("tg_view=", cookie)
        self.assertIn("Max-Age=0", cookie)

    def test_invalid_view_value_does_not_redirect(self):
        resp = self.fetch("/?view=tablet", headers={"User-Agent": DESKTOP_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 200)
        self._assert_body(resp, PC_MARK)
        self.assertNotIn("Set-Cookie", resp.headers)

    def test_view_keeps_other_query_params(self):
        resp = self.fetch("/?view=mobile&from=share&x=1", headers={"User-Agent": DESKTOP_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        self.assertEqual(resp.headers["Location"], "/?from=share&x=1")

    def test_duplicated_view_param_does_not_400(self):
        """脏链接（重复参数）不该把页面打成 400：取第一个合法值。"""
        resp = self.fetch("/?view=pc&view=mobile", headers={"User-Agent": IPHONE_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        self.assertEqual(resp.headers["Location"], "/")
        self.assertIn("tg_view=pc", resp.headers["Set-Cookie"])

    def test_switch_then_reload_uses_cookie(self):
        """切换闭环：302 的 Set-Cookie 浏览器会带上，下一跳 `/` 直接出新端页面。"""
        resp = self.fetch("/?view=mobile", headers={"User-Agent": DESKTOP_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        resp2 = self.fetch("/", headers={"User-Agent": DESKTOP_UA, "Cookie": "tg_view=mobile"})
        self._assert_body(resp2, MOBILE_MARK)
        self._assert_shell_headers(resp2, "mobile")

    # --------------------------------------------------- 4. 404 兜底同判定

    def test_404_fallback_follows_device_target(self):
        mobile = self.fetch("/foo/bar", headers={"User-Agent": IPHONE_UA})
        self._assert_body(mobile, MOBILE_MARK)
        self._assert_shell_headers(mobile, "mobile")

        desktop = self.fetch("/foo/bar", headers={"User-Agent": DESKTOP_UA})
        self._assert_body(desktop, PC_MARK)
        self._assert_shell_headers(desktop, "pc")

    def test_404_fallback_respects_cookie_override(self):
        resp = self.fetch("/foo/bar", headers={"User-Agent": IPHONE_UA, "Cookie": "tg_view=pc"})
        self._assert_body(resp, PC_MARK)

    def test_missing_asset_still_falls_back_like_before(self):
        """既有行为：缺失的静态资源也回退壳文件（#493 之前就是这样，本单不改这个口径）。"""
        resp = self.fetch("/assets/missing.js", headers={"User-Agent": IPHONE_UA})
        self._assert_body(resp, MOBILE_MARK)

    # ------------------------------------------------------------ 5. HEAD

    def test_head_root_has_device_headers_and_no_body(self):
        resp = self.fetch("/", method="HEAD", headers={"User-Agent": IPHONE_UA})
        self.assertEqual(resp.code, 200)
        self.assertEqual(resp.body, b"")
        self._assert_shell_headers(resp, "mobile")

    def test_head_404_fallback_has_device_headers(self):
        resp = self.fetch("/foo/bar", method="HEAD", headers={"User-Agent": DESKTOP_UA})
        self.assertEqual(resp.code, 200)
        self.assertEqual(resp.body, b"")
        self._assert_shell_headers(resp, "pc")

    def test_head_view_switch_redirects(self):
        resp = self.fetch("/?view=mobile", method="HEAD", headers={"User-Agent": DESKTOP_UA}, follow_redirects=False)
        self.assertEqual(resp.code, 302)
        self.assertEqual(resp.headers["Location"], "/")
        self.assertIn("tg_view=mobile", resp.headers["Set-Cookie"])

    # -------------------------------------------------- 6. 壳文件缓存语义

    def test_manifest_is_no_store_too(self):
        resp = self.fetch("/manifest.webmanifest", headers={"User-Agent": IPHONE_UA})
        self.assertEqual(resp.code, 200)
        self.assertIn("no-store", resp.headers["Cache-Control"])

    def test_non_shell_static_keeps_default_cache(self):
        resp = self.fetch("/assets/app-abc123.js", headers={"User-Agent": DESKTOP_UA})
        self.assertEqual(resp.code, 200)
        self.assertNotIn("no-store", resp.headers.get("Cache-Control", ""))
