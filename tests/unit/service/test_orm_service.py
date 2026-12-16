from __future__ import annotations

import os
import re
import sqlite3

import pytest

import appPaths
from service import ormService


def test_backup_database_creates_timestamped_copy_under_backups_dir(tmp_path, monkeypatch) -> None:
    source_db_path = tmp_path / "runtime.db"
    with sqlite3.connect(source_db_path) as conn:
        conn.execute("CREATE TABLE demo (id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
        conn.execute("INSERT INTO demo (name) VALUES (?)", ("alice",))
        conn.commit()

    data_dir = tmp_path / "data"
    monkeypatch.setattr(appPaths, "DATA_DIR", str(data_dir))
    monkeypatch.setattr(ormService, "_db_path", str(source_db_path))

    backup_path = ormService.backup_database()

    assert os.path.isfile(backup_path)
    assert os.path.dirname(backup_path) == os.path.join(str(data_dir), "backups")
    assert re.fullmatch(r"runtime_\d{8}_\d{6}_\d{6}\.db", os.path.basename(backup_path))

    with sqlite3.connect(backup_path) as conn:
        rows = conn.execute("SELECT id, name FROM demo").fetchall()
    assert rows == [(1, "alice")]


def test_backup_database_requires_started_orm(monkeypatch) -> None:
    monkeypatch.setattr(ormService, "_db_path", None)

    with pytest.raises(RuntimeError, match="ormService not started"):
        ormService.backup_database()


def _journal_mode(db_path: str) -> str:
    with sqlite3.connect(db_path) as conn:
        return str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()


def _make_initialized_db(db_path: str) -> None:
    """建一个「已初始化」的最小库：只有 `_migrations` 表（startup 的守卫只查它）。"""
    with sqlite3.connect(db_path) as conn:
        conn.execute("CREATE TABLE _migrations (name TEXT PRIMARY KEY)")
        conn.commit()


def _write_and_read(db_path: str) -> None:
    """在当前模式下开新连接写一行：WAL 下这一步才可读（顺带验证库真能用）。"""
    with sqlite3.connect(db_path, timeout=30) as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS probe611 (id INTEGER PRIMARY KEY, v TEXT)")
        conn.execute("INSERT INTO probe611 (v) VALUES ('x')")
        conn.commit()
        assert conn.execute("SELECT count(*) FROM probe611").fetchone()[0] >= 1


async def test_startup_switches_journal_mode_to_wal(tmp_path) -> None:
    """#611：startup 之后库必须是 WAL —— 否则读写互斥会把长读放大成全站卡。"""
    db_path = str(tmp_path / "orm611.db")
    _make_initialized_db(db_path)
    assert _journal_mode(db_path) == "delete"  # 新库默认就是回滚日志模式

    await ormService.startup(db_path)
    try:
        assert _journal_mode(db_path) == "wal"
        _write_and_read(db_path)
    finally:
        await ormService.shutdown()


async def test_startup_wal_is_persistent_across_restart(tmp_path) -> None:
    """`journal_mode` 写库头：重启（再次 startup 同一个库）后仍是 WAL。"""
    db_path = str(tmp_path / "orm611_restart.db")
    _make_initialized_db(db_path)

    await ormService.startup(db_path)
    await ormService.shutdown()
    assert _journal_mode(db_path) == "wal"

    await ormService.startup(db_path)
    try:
        assert _journal_mode(db_path) == "wal"
    finally:
        await ormService.shutdown()
