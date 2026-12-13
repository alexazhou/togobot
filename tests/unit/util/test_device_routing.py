"""设备判定纯函数单测（#543，规格见
`docs/tech/11_refactor/frontend_single_entry_device_routing.md` §3.1 / §3.3）。

这些用例只测纯函数，不起 HTTP（HTTP 层的行为见
`tests/unit/test_spa_device_routing.py`）。UA 字符串取自真实设备/浏览器的典型形态，
覆盖文档点名的 iPhone / Android 手机 / iPad / Android 平板 / 微信 WebView。
"""
import pytest

from util.deviceRouting import (
    COOKIE_MAX_AGE,
    COOKIE_NAME,
    QUERY_KEY,
    parse_view_override,
    resolve_device_target,
    strip_view_query,
)

# ---------------------------------------------------------------- UA 样本
DESKTOP_CHROME_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
DESKTOP_WINDOWS_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
IPHONE_SAFARI_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
IPOD_UA = "Mozilla/5.0 (iPod touch; CPU iPhone OS 12_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
ANDROID_PHONE_CHROME_UA = (
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
)
# Android 平板：有 Android，但 UA 里**没有** Mobile
ANDROID_TABLET_UA = (
    "Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
IPAD_SAFARI_UA = (
    "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
# iPadOS 13+ 的桌面模式：伪装成 Macintosh，只有 Mobile/15E148，没有 Mobile Safari
IPADOS_DESKTOP_MODE_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
WECHAT_IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.42(0x18002a2f) NetType/WIFI Language/zh_CN"
)
WECHAT_ANDROID_UA = (
    "Mozilla/5.0 (Linux; Android 13; V2218A Build/TP1A.220624.014; wv) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/111.0.0.0 Mobile Safari/537.36 "
    "MicroMessenger/8.0.42.2460(0x28002A3D) WeChat/arm64"
)
# 鸿蒙系三条样本：均取自华为官方《User-Agent 开发指导》的默认 UA 结构
#   Mozilla/5.0 ({DeviceType}; {OSName} {OSVersion}) … ArkWeb/{ver} {DeviceCompat}
# 手机 DeviceType=Phone + DeviceCompat=Mobile（官方举例原文，ArkWeb 前是两个空格）；
# 平板 DeviceType=Tablet、2in1 设备 DeviceType=PC，两者 DeviceCompat 均为空。
# 来源：https://github.com/openharmony-rs/openharmony-docs/blob/e42bd18a89ff75e48e3effdf3d58748376c2caec/zh-cn/application-dev/web/web-default-userAgent.md
HARMONY_PHONE_UA = (
    "Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/114.0.0.0 Safari/537.36  ArkWeb/4.1.6.1 Mobile"
)
HARMONY_TABLET_UA = (
    "Mozilla/5.0 (Tablet; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/114.0.0.0 Safari/537.36  ArkWeb/4.1.6.1"
)
HARMONY_2IN1_UA = (
    "Mozilla/5.0 (PC; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/114.0.0.0 Safari/537.36  ArkWeb/4.1.6.1"
)
WINDOWS_PHONE_UA = (
    "Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1; Microsoft; Lumia 950) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/52.0.2743.116 Mobile Safari/537.36 Edge/15.15063"
)
OPERA_MINI_UA = "Opera/9.80 (J2ME/MIDP; Opera Mini/9.80 (S60; SymbOS; Opera Mobi/23.348; U; en) Presto/2.5.25 Version/10.54"
BLACKBERRY_UA = "Mozilla/5.0 (BlackBerry; U; BlackBerry 9900; en) AppleWebKit/534.11+ (KHTML, like Gecko) Version/7.1.0.346 Mobile Safari/534.11+"
IE_MOBILE_UA = "Mozilla/5.0 (compatible; MSIE 10.0; Windows Phone 8.0; Trident/6.0; IEMobile/10.0; ARM; Touch; NOKIA; Lumia 920)"
HARMONY_PHONE_UA = (
    "Mozilla/5.0 (Phone; OpenHarmony 4.0) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile HuaweiBrowser/5.0.4.300 HarmonyOS/4.0"
)


class TestResolveDeviceTargetByUserAgent:
    """第 3 级判定：标准库 UA 正则（Cookie / Client Hints 都缺失时的兜底）。"""

    @pytest.mark.parametrize(
        "ua",
        [DESKTOP_CHROME_UA, DESKTOP_WINDOWS_UA, "", "curl/8.4.0"],
        ids=["mac-chrome", "win-chrome", "empty", "curl"],
    )
    def test_desktop_user_agents_default_to_pc(self, ua):
        assert resolve_device_target(ua) == "pc"

    @pytest.mark.parametrize(
        "ua",
        [
            IPHONE_SAFARI_UA,
            IPOD_UA,
            ANDROID_PHONE_CHROME_UA,
            WECHAT_IPHONE_UA,
            WECHAT_ANDROID_UA,
            WINDOWS_PHONE_UA,
            OPERA_MINI_UA,
            BLACKBERRY_UA,
            IE_MOBILE_UA,
            HARMONY_PHONE_UA,
        ],
        ids=[
            "iphone",
            "ipod",
            "android-phone",
            "wechat-ios",
            "wechat-android",
            "windows-phone",
            "opera-mini",
            "blackberry",
            "ie-mobile",
            "harmony-phone",
        ],
    )
    def test_mobile_user_agents_resolve_to_mobile(self, ua):
        assert resolve_device_target(ua) == "mobile"

    def test_harmony_platform_name_alone_is_not_mobile(self):
        """PM 2026-12-13 11:18 口径：只出现平台名（HarmonyOS/OpenHarmony/ArkWeb）、
        没有 `Mobile`/`Phone` 词元的，不判手机。

        这不是「文档字面」的兜底，而是刻意的边界：华为平板的 UA 是
        `(Tablet; OpenHarmony 5.0) … ArkWeb/…`（DeviceCompat 为空），必须落在 PC，
        与文档 §3.4「平板默认 PC」一致。
        """
        only_platform = (
            "Mozilla/5.0 (Tablet; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/114.0.0.0 Safari/537.36  ArkWeb/4.1.6.1"
        )
        assert resolve_device_target(only_platform) == "pc"

    def test_harmony_mobile_token_without_platform_is_not_enough(self):
        """反向：只有 `Mobile` 词元、没有平台名时，不能靠鸿蒙这条规则判定
        （它本来就会被 `Mobile Safari` 等其它规则覆盖，这里保证规则没有串味）。"""
        assert resolve_device_target("Something/1.0 Mobile") == "pc"

    @pytest.mark.parametrize(
        "ua",
        [IPAD_SAFARI_UA, ANDROID_TABLET_UA, IPADOS_DESKTOP_MODE_UA, HARMONY_TABLET_UA, HARMONY_2IN1_UA],
        ids=["ipad", "android-tablet", "ipados-desktop-mode", "harmony-tablet", "harmony-2in1"],
    )
    def test_tablets_stay_on_pc(self, ua):
        """文档 §3.4：平板默认走 PC（大屏更适合工作台），用户可手动切手机。

        华为平板 / 2in1 的 UA 依据官方默认 UA 结构：`(Tablet; OpenHarmony …)` /
        `(PC; OpenHarmony …)`，DeviceCompat 为空 ⇒ 不带 `Mobile`/`Phone`。
        """
        assert resolve_device_target(ua) == "pc"


class TestResolveDeviceTargetByClientHints:
    """第 2 级判定：`Sec-CH-UA-Mobile`。"""

    def test_hint_one_forces_mobile_even_on_desktop_ua(self):
        assert resolve_device_target(DESKTOP_CHROME_UA, ch_mobile="?1") == "mobile"

    def test_hint_zero_forces_pc_even_on_iphone_ua(self):
        assert resolve_device_target(IPHONE_SAFARI_UA, ch_mobile="?0") == "pc"

    @pytest.mark.parametrize("hint", [None, "", "?", "1", "0", "true", "garbage"], ids=["none", "empty", "question", "bare1", "bare0", "true", "garbage"])
    def test_unusable_hint_falls_through_to_ua(self, hint):
        """只有 `?1` / `?0` 才是有效值；其它一律跳过，落到 UA 正则。"""
        assert resolve_device_target(IPHONE_SAFARI_UA, ch_mobile=hint) == "mobile"
        assert resolve_device_target(DESKTOP_CHROME_UA, ch_mobile=hint) == "pc"


class TestResolveDeviceTargetByCookie:
    """第 1 级判定：`tg_view` Cookie 记忆优先于一切自动判定。"""

    @pytest.mark.parametrize("cookie", ["mobile", "MOBILE", " Mobile "], ids=["lower", "upper", "padded"])
    def test_cookie_mobile_wins_over_desktop_ua(self, cookie):
        assert resolve_device_target(DESKTOP_CHROME_UA, cookie_view=cookie) == "mobile"

    @pytest.mark.parametrize("cookie", ["pc", "PC", " pc "], ids=["lower", "upper", "padded"])
    def test_cookie_pc_wins_over_iphone_ua(self, cookie):
        assert resolve_device_target(IPHONE_SAFARI_UA, cookie_view=cookie) == "pc"

    def test_cookie_beats_client_hint(self):
        assert resolve_device_target(DESKTOP_CHROME_UA, ch_mobile="?1", cookie_view="pc") == "pc"
        assert resolve_device_target(DESKTOP_CHROME_UA, ch_mobile="?0", cookie_view="mobile") == "mobile"

    @pytest.mark.parametrize("cookie", [None, "", "tablet", "auto", "1"], ids=["none", "empty", "tablet", "auto", "one"])
    def test_illegal_cookie_is_ignored(self, cookie):
        """`auto` 在 Cookie 里不是合法值 —— 它只用于「清 Cookie」的查询参数。"""
        assert resolve_device_target(IPHONE_SAFARI_UA, cookie_view=cookie) == "mobile"


class TestParseViewOverride:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("pc", "pc"),
            ("PC", "pc"),
            (" pc ", "pc"),
            ("mobile", "mobile"),
            ("Mobile", "mobile"),
            ("auto", "auto"),
            ("AUTO", "auto"),
        ],
    )
    def test_accepts_documented_values(self, raw, expected):
        assert parse_view_override(raw) == expected

    @pytest.mark.parametrize("raw", [None, "", "   ", "tablet", "m", "1", "desktop", "auto2"], ids=repr)
    def test_rejects_other_values(self, raw):
        assert parse_view_override(raw) is None


class TestStripViewQuery:
    def test_removes_only_view(self):
        assert strip_view_query("/?view=pc") == "/"
        assert strip_view_query("/?view=mobile") == "/"
        assert strip_view_query("/?view=auto") == "/"

    def test_keeps_other_params_in_original_order(self):
        assert strip_view_query("/?view=pc&a=1&b=2") == "/?a=1&b=2"
        assert strip_view_query("/?a=1&view=pc&b=2") == "/?a=1&b=2"
        assert strip_view_query("/?a=1&b=2&view=pc") == "/?a=1&b=2"

    def test_keeps_other_params_encoding_untouched(self):
        """不重新 urlencode：别人参数里的 `%20` 不会被改写成 `+`。"""
        assert strip_view_query("/?q=a%20b&view=pc") == "/?q=a%20b"

    def test_removes_duplicated_view(self):
        assert strip_view_query("/?view=pc&view=mobile") == "/"
        assert strip_view_query("/?view=pc&a=1&view=auto") == "/?a=1"

    def test_removes_percent_encoded_key(self):
        assert strip_view_query("/?%76iew=pc") == "/"

    def test_keeps_value_of_other_params_named_like_view(self):
        """只按参数名匹配，值里出现 view 不动。"""
        assert strip_view_query("/?a=view&view=pc") == "/?a=view"

    def test_path_without_query_is_unchanged(self):
        assert strip_view_query("/") == "/"
        assert strip_view_query("/foo/bar") == "/foo/bar"

    def test_preserves_subpath(self):
        assert strip_view_query("/foo/bar?view=mobile") == "/foo/bar"
        assert strip_view_query("/foo/bar?view=mobile&x=1") == "/foo/bar?x=1"

    def test_drops_dangling_question_mark(self):
        assert strip_view_query("/?view=pc&") == "/"

    def test_constants_match_design_doc(self):
        assert COOKIE_NAME == "tg_view"
        assert QUERY_KEY == "view"
        assert COOKIE_MAX_AGE == 31536000
