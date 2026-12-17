"""`util.sysInfoUtil`（系统 prompt「系统信息」段取值，#618）单测。

钉住两件事：
1. 取值**真的来自运行时**（不是写死的常量）——改 `platform.system()` / `TZ` / 符号链接，
   返回值必须跟着变；
2. 读不到时**不抛异常**、退到下一级（tzname → 「未知」），跨平台不会把系统 prompt 渲染打挂。
"""

from __future__ import annotations

import datetime
import os
import platform
import time

from util import sysInfoUtil


# ─── 平台 / 架构 ──────────────────────────────────────────────


def test_os_name_follows_platform_system(monkeypatch) -> None:
    """系统名是运行时取的：platform.system() 一变，结果就得变（不是写死的 macOS）。"""
    monkeypatch.setattr(platform, "system", lambda: "Plan9")
    assert sysInfoUtil.get_os_name() == "Plan9"


def test_os_name_maps_darwin_to_macos(monkeypatch) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    assert sysInfoUtil.get_os_name() == "macOS"


def test_os_name_never_raises_when_platform_fails(monkeypatch) -> None:
    def _boom() -> str:
        raise RuntimeError("platform unavailable")

    monkeypatch.setattr(platform, "system", _boom)
    assert sysInfoUtil.get_os_name() == sysInfoUtil.UNKNOWN


def test_os_version_uses_mac_ver_on_darwin(monkeypatch) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    monkeypatch.setattr(platform, "mac_ver", lambda: ("15.7.3", ("", "", ""), ""))
    assert sysInfoUtil.get_os_version() == "15.7.3"


def test_os_version_uses_release_on_linux(monkeypatch) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Linux")
    monkeypatch.setattr(platform, "release", lambda: "6.8.0-45-generic")
    assert sysInfoUtil.get_os_version() == "6.8.0-45-generic"


def test_arch_follows_platform_machine(monkeypatch) -> None:
    monkeypatch.setattr(platform, "machine", lambda: "riscv64")
    assert sysInfoUtil.get_arch() == "riscv64"


# ─── 时区名 ──────────────────────────────────────────────────


def test_timezone_name_from_TZ_env(monkeypatch) -> None:
    """TZ 环境变量优先（支持 `:Asia/Shanghai` 与 zoneinfo 全路径两种写法）。"""
    monkeypatch.setenv("TZ", ":Asia/Shanghai")
    assert sysInfoUtil.get_local_timezone_name() == "Asia/Shanghai"

    monkeypatch.setenv("TZ", "/usr/share/zoneinfo/Europe/Berlin")
    assert sysInfoUtil.get_local_timezone_name() == "Europe/Berlin"


def test_timezone_name_from_localtime_symlink(monkeypatch, tmp_path) -> None:
    """没有 TZ 时读 `/etc/localtime` 符号链接 → 取 zoneinfo/ 后面的 IANA 名。"""
    monkeypatch.delenv("TZ", raising=False)
    link = tmp_path / "localtime"
    os.symlink("/usr/share/zoneinfo/Europe/Berlin", link)
    monkeypatch.setattr(sysInfoUtil, "_LOCALTIME_PATH", str(link))

    assert sysInfoUtil.get_local_timezone_name() == "Europe/Berlin"


def test_timezone_name_from_etc_timezone_file(monkeypatch, tmp_path) -> None:
    """符号链接不是 zoneinfo 形态时，退到 `/etc/timezone` 纯文本。"""
    monkeypatch.delenv("TZ", raising=False)
    monkeypatch.setattr(sysInfoUtil, "_LOCALTIME_PATH", str(tmp_path / "nope"))
    tz_file = tmp_path / "timezone"
    tz_file.write_text("America/New_York\n", encoding="utf-8")
    monkeypatch.setattr(sysInfoUtil, "_TIMEZONE_FILE", str(tz_file))

    assert sysInfoUtil.get_local_timezone_name() == "America/New_York"


def test_timezone_name_falls_back_to_tzname_when_no_iana_source(monkeypatch, tmp_path) -> None:
    """三处都读不到时退到 `time.tzname`（Windows 上就是它），而不是抛异常。"""
    monkeypatch.delenv("TZ", raising=False)
    monkeypatch.setattr(sysInfoUtil, "_LOCALTIME_PATH", str(tmp_path / "nope"))
    monkeypatch.setattr(sysInfoUtil, "_TIMEZONE_FILE", str(tmp_path / "nope2"))
    monkeypatch.setattr(time, "tzname", ("China Standard Time", "China Standard Time"))

    assert sysInfoUtil.get_local_timezone_name() == "China Standard Time"


def test_timezone_name_unknown_when_everything_missing(monkeypatch, tmp_path) -> None:
    monkeypatch.delenv("TZ", raising=False)
    monkeypatch.setattr(sysInfoUtil, "_LOCALTIME_PATH", str(tmp_path / "nope"))
    monkeypatch.setattr(sysInfoUtil, "_TIMEZONE_FILE", str(tmp_path / "nope2"))
    monkeypatch.setattr(time, "tzname", ("", ""))

    assert sysInfoUtil.get_local_timezone_name() == sysInfoUtil.UNKNOWN


# ─── UTC 偏移 ─────────────────────────────────────────────────


def test_format_utc_offset_signs_and_minutes() -> None:
    hours8 = datetime.timedelta(hours=8)
    minus330 = datetime.timedelta(hours=-3, minutes=-30)
    assert sysInfoUtil._format_utc_offset(hours8) == "UTC+08:00"
    assert sysInfoUtil._format_utc_offset(minus330) == "UTC-03:30"
    assert sysInfoUtil._format_utc_offset(datetime.timedelta(0)) == "UTC+00:00"
    assert sysInfoUtil._format_utc_offset(None) == "UTC"


def test_utc_offset_label_matches_local_now() -> None:
    """偏移按当下时刻取（含夏令时）——与 `datetime.now().astimezone()` 一致。"""
    expected = sysInfoUtil._format_utc_offset(datetime.datetime.now().astimezone().utcoffset())
    assert sysInfoUtil.get_utc_offset_label() == expected


# ─── 一次性取值 ───────────────────────────────────────────────


def test_get_system_info_reports_runtime_values(monkeypatch) -> None:
    monkeypatch.setenv("TZ", "Asia/Shanghai")
    info = sysInfoUtil.get_system_info()

    assert set(info) == {"os", "arch", "timezone", "utc_offset"}
    assert info["os"].startswith(sysInfoUtil.get_os_name())
    assert info["arch"] == (platform.machine() or sysInfoUtil.UNKNOWN)
    assert info["timezone"] == "Asia/Shanghai"
    assert info["utc_offset"].startswith("UTC")
    assert all(isinstance(v, str) and v for v in info.values())
