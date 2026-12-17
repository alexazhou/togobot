"""运行环境信息（系统 prompt「系统信息」段的取值，#618）。

这里的每个取值都是**运行时实测**，不是配置、不是常量：
- 系统名/版本/架构取自 `platform`（Darwin 显示成 macOS，对模型更直白）；
- 时区名按 `TZ` → `/etc/localtime` 符号链接 → `/etc/timezone` → `time.tzname` 依次探测，
  拿到 IANA 名（如 `Asia/Shanghai`）最好；拿不到就退回平台 tzname（如 `CST` / Windows 的
  `China Standard Time`）；
- UTC 偏移按**当下时刻**取（含夏令时）。

所有函数都不抛异常：拿到什么算什么，最差返回「未知」——系统 prompt 渲染不能因为读不到
某个平台字段而整段失败。
"""

from __future__ import annotations

import datetime
import os
import platform
import time

UNKNOWN = "未知"

#: `/etc/localtime` 符号链接目标里 zoneinfo 目录的标记（macOS: /var/db/timezone/zoneinfo/…；
#: Linux: /usr/share/zoneinfo/…）。
_ZONEINFO_MARKER = "zoneinfo/"

#: 两个探测路径（提到模块级常量，单测可替换成临时文件）
_LOCALTIME_PATH = "/etc/localtime"
_TIMEZONE_FILE = "/etc/timezone"


def get_os_name() -> str:
    """系统名：macOS / Linux / Windows ……（`platform.system()`；Darwin 显示成 macOS）。"""
    try:
        system = platform.system()
    except Exception:
        return UNKNOWN
    if not system:
        return UNKNOWN
    return "macOS" if system == "Darwin" else system


def get_os_version() -> str:
    """系统版本号：macOS 用 `platform.mac_ver()[0]`（如 15.7.3），其余用 `platform.release()`。"""
    try:
        if platform.system() == "Darwin":
            version = platform.mac_ver()[0]
            if version:
                return version
        return platform.release() or UNKNOWN
    except Exception:
        return UNKNOWN


def get_arch() -> str:
    """CPU 架构（x86_64 / arm64 / AMD64 …）。"""
    try:
        return platform.machine() or UNKNOWN
    except Exception:
        return UNKNOWN


def _normalize_tz_name(raw: str) -> str:
    """把 `TZ` 的几种写法归一成 IANA 名：`:Asia/Shanghai`、`/usr/share/zoneinfo/Asia/Shanghai`。"""
    value = raw.strip().lstrip(":")
    if _ZONEINFO_MARKER in value:
        value = value.split(_ZONEINFO_MARKER, 1)[1]
    return value.strip("/") or UNKNOWN


def get_local_timezone_name() -> str:
    """本地时区名（IANA 名优先，如 Asia/Shanghai；退到 tzname 如 CST）。"""
    env_tz = (os.environ.get("TZ") or "").strip()
    if env_tz:
        return _normalize_tz_name(env_tz)

    # macOS / Linux：/etc/localtime 一般是指向 zoneinfo/<Area>/<City> 的符号链接
    try:
        target = os.path.realpath(_LOCALTIME_PATH)
        if _ZONEINFO_MARKER in target:
            name = _normalize_tz_name(target)
            if name != UNKNOWN:
                return name
    except OSError:
        pass

    # Debian 系：/etc/timezone 是纯文本的 IANA 名
    try:
        with open(_TIMEZONE_FILE, encoding="utf-8") as fp:
            name = fp.read().strip()
        if name:
            return name
    except OSError:
        pass

    # 兜底：平台 tzname（Windows 为 "China Standard Time"，其它常见 "CST"）
    try:
        name = time.tzname[0] if time.tzname else ""
        if name:
            return name
    except Exception:
        pass
    return UNKNOWN


def _format_utc_offset(offset: datetime.timedelta | None) -> str:
    """把 `utcoffset()` 结果格式化成 `UTC+08:00` / `UTC-03:30` / `UTC`。"""
    if offset is None:
        return "UTC"
    total_minutes = int(offset.total_seconds() // 60)
    sign = "+" if total_minutes >= 0 else "-"
    total_minutes = abs(total_minutes)
    return "UTC%s%02d:%02d" % (sign, total_minutes // 60, total_minutes % 60)


def get_utc_offset_label() -> str:
    """当前时刻的 UTC 偏移标签（如 `UTC+08:00`；夏令时期间取当下真实偏移）。"""
    try:
        offset = datetime.datetime.now().astimezone().utcoffset()
    except Exception:
        offset = None
    return _format_utc_offset(offset)


def get_system_info() -> dict[str, str]:
    """系统 prompt「系统信息」段的一次性取值（全部为字符串，永不抛异常）。"""
    return {
        "os": f"{get_os_name()} {get_os_version()}".strip(),
        "arch": get_arch(),
        "timezone": get_local_timezone_name(),
        "utc_offset": get_utc_offset_label(),
    }
