"""设备判定纯函数：PC / 手机「单入口 + 同 URL 分流」（#543）。

权威规格：`docs/tech/11_refactor/frontend_single_entry_device_routing.md`
（§3.1 判定规则、§3.3 手动切换机制、§4.1 后端落点）。

本模块**不耦合 Tornado 请求对象**：调用方把 user_agent / Sec-CH-UA-Mobile / tg_view
三个原始字符串传进来即可，因此可以脱离 HTTP 层直接单测（文档 §4.1 第 1 条）。

**为什么不引第三方 UA 解析库**（文档 §3.1 已定，此处不重复设计取舍）：这里只需要
pc / mobile 二分类，标准库正则零依赖、规则透明、启动零开销；第三方库的外部正则
数据文件在 PyInstaller 打包（`scripts/togo_desktop.spec`）时可能漏打，运行期才报错。
"""

from __future__ import annotations

import re
from typing import Literal
from urllib.parse import unquote

DeviceTarget = Literal["pc", "mobile"]
ViewOverride = Literal["pc", "mobile", "auto"]

#: 手动覆盖用的 Cookie 名与查询参数名（文档 §3.3）
COOKIE_NAME = "tg_view"
QUERY_KEY = "view"

#: 覆盖 Cookie 有效期：365 天（文档 §3.3 的 `Max-Age=31536000`）
COOKIE_MAX_AGE = 31536000

# 手机端标识。刻意**不含** `iPad`，也不匹配不带 `Mobile` 的 `Android` ——
# iPad / Android 平板按文档 §3.4 默认走 PC（大屏更适合工作台），需要时用户手动切。
# `Mobile Safari` 命中的是 Android Chrome / 旧 WebView 这类 UA；iPadOS 桌面模式
# UA 里是 `Mobile/15E148`（没有 `Mobile Safari` 字样），因此不会误判成手机。
_MOBILE_UA_PATTERN = re.compile(
    "|".join(
        (
            r"iPhone",
            r"iPod",
            r"Android.*Mobile",
            r"Windows Phone",
            r"Mobile Safari",
            r"BlackBerry",
            r"IEMobile",
            r"Opera Mini",
            r"HarmonyOS.*Phone",
        )
    ),
    re.IGNORECASE,
)


def parse_view_override(query_view: str | None) -> ViewOverride | None:
    """归一 `?view=` 的原始值；非法值或缺失一律返回 None（走自动判定）。

    大小写与首尾空白不敏感（`?view=PC ` 也认）。非法值**不报错、不 302**，
    直接当作用户没写覆盖参数（文档 §3.3 只定义了 pc / mobile / auto 三值）。
    """
    if not query_view:
        return None
    normalized = query_view.strip().lower()
    if normalized == "pc":
        return "pc"
    if normalized == "mobile":
        return "mobile"
    if normalized == "auto":
        return "auto"
    return None


def resolve_device_target(
    user_agent: str,
    ch_mobile: str | None = None,
    cookie_view: str | None = None,
) -> DeviceTarget:
    """按文档 §3.1 的优先级判定目标端：Cookie → Client Hints → UA 正则 → 默认 pc。

    命中即停；因此 Cookie 的 `pc` 会压过手机 UA（用户手动选择优先于自动判定），
    这正是「记住我的选择」的语义。
    """
    cookie = (cookie_view or "").strip().lower()
    if cookie == "pc":
        return "pc"
    if cookie == "mobile":
        return "mobile"

    # Sec-CH-UA-Mobile 是布尔型 Client Hint：`?1` / `?0`；缺失或其它取值都跳过
    # （局域网 HTTP 非安全上下文下浏览器不下发，自然落到 UA 正则）。
    hint = (ch_mobile or "").strip()
    if hint == "?1":
        return "mobile"
    if hint == "?0":
        return "pc"

    if _MOBILE_UA_PATTERN.search(user_agent or ""):
        return "mobile"
    return "pc"


def strip_view_query(uri: str) -> str:
    """返回去掉 `view` 参数后的跳转目标（302 的 Location）。

    - 保留其它 query 参数的**原始顺序与原始编码**（不重新 urlencode，避免 `%20`
      被改写成 `+` 这类「洗参数顺手改了别人参数」的副作用）；
    - `view` 之外的参数名按百分号解码后比较，所以 `%76iew=pc` 也会被洗掉；
    - 去完之后没有参数则不带结尾的 `?`。
    """
    path, sep, query = uri.partition("?")
    if not sep:
        return uri
    kept = [
        chunk
        for chunk in query.split("&")
        if chunk and unquote(chunk.split("=", 1)[0]) != QUERY_KEY
    ]
    if not kept:
        return path
    return f"{path}?{'&'.join(kept)}"
