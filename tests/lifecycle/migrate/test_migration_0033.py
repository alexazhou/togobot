"""0033 迁移（`schedule_jobs` 新增 `ref_id` 并把 `task_data` 更名为 `job_data`）的生命周期测试。"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import db

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
MIGRATION_0033 = "0033_schedule_jobs_ref_id_and_job_data.sql"


def _migrate_before_0033(db_path: Path) -> None:
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="33")


def _columns(db_path: Path) -> set[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return {row[1] for row in conn.execute("PRAGMA table_info(schedule_jobs)")}


def _indexes(db_path: Path) -> set[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return {row[1] for row in conn.execute("PRAGMA index_list(schedule_jobs)")}


def test_migration_0033_backfills_ref_id_and_renames_job_data(tmp_path: Path) -> None:
    """存量库升级：新增 ref_id 并按 job_type 回填，同时将 task_data 更名为 job_data。"""
    db_path = tmp_path / "upgrade.db"
    _migrate_before_0033(db_path)

    cols_before = _columns(db_path)
    assert "task_data" in cols_before
    assert "ref_id" not in cols_before
    assert "job_data" not in cols_before

    with sqlite3.connect(str(db_path)) as conn:
        conn.executemany(
            "INSERT INTO schedule_jobs (agent_id, job_type, task_data, status, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))",
            [
                (1, "ROOM_MESSAGE", '{"room_id": 11}', "PENDING"),
                (2, "ROOM_MESSAGE", '{"room_id": "12"}', "RUNNING"),
                (3, "TODO_TASK", '{"agent_task_id": 42, "task_event_id": 901}', "NOTIFIED"),
                (4, "TODO_TASK", "{}", "FAILED"),
            ],
        )

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert applied == [MIGRATION_0033]

    cols_after = _columns(db_path)
    assert "task_data" not in cols_after
    assert "job_data" in cols_after
    assert "ref_id" in cols_after

    idx_after = _indexes(db_path)
    assert "idx_schedule_jobs_agent_type_ref" in idx_after
    assert "idx_schedule_jobs_type_ref" in idx_after

    with sqlite3.connect(str(db_path)) as conn:
        rows = conn.execute(
            "SELECT agent_id, job_type, ref_id, job_data FROM schedule_jobs ORDER BY agent_id"
        ).fetchall()
    assert rows == [
        (1, "ROOM_MESSAGE", 11, '{"room_id": 11}'),
        (2, "ROOM_MESSAGE", 12, '{"room_id": "12"}'),
        (3, "TODO_TASK", 42, '{"agent_task_id": 42, "task_event_id": 901}'),
        (4, "TODO_TASK", None, "{}"),
    ]

    # 账本幂等
    assert db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR) == []


def test_migration_0033_fresh_db(tmp_path: Path) -> None:
    """全新空库跑完全部迁移：包含 ref_id、job_data 与索引。"""
    db_path = tmp_path / "fresh.db"
    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert MIGRATION_0033 in applied

    cols = _columns(db_path)
    assert {"ref_id", "job_data"} <= cols
    assert "task_data" not in cols
