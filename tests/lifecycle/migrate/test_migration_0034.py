"""0034 迁移（`agent_tasks` / `agent_task_events` 各加 `resource_ids`）的生命周期测试（#786）。

本迁移只做一件事：给两张表各加一列 `resource_ids TEXT`（JSON 整数数组，可空）。

1. 存量库升级：老行不带该列 → 迁移后两表都有该列、**可空**、无默认值；存量行的值是 NULL
   （= 无附件），其它列逐列不变（不需要回填）；
2. 账本幂等：已记账后再跑是空操作；
3. **账本丢失后重跑仍安全**：删掉 `_migrations` 里这条记录再跑，`duplicate column name`
   被执行器识别为可忽略错误，不抛错、不写坏数据 —— 且**已挂上的 `resource_ids` 保持原值**
   （不被重置成 NULL）；
4. 裸重放 SQL 则明确报 `duplicate column name`，不静默改坏表；
5. 全新库一次到位：空库跑完整个链两表都有该列，新装与升级同一 schema。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

import db

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
MIGRATION_0034 = "0034_add_task_and_event_resource_ids.sql"


def _migrate_before_0034(db_path: Path) -> None:
    """迁移到 0034 之前（`up_to` 是前缀开区间：34 表示 < 0034）。"""
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="34")


def _seed_task_and_events(db_path: Path) -> int:
    """在 0034 之前的 schema 上插入一条任务 + 两条事件（此时还没有 `resource_ids` 列）。"""
    with sqlite3.connect(str(db_path)) as conn:
        cursor = conn.execute(
            "INSERT INTO agent_tasks (team_id, title, description, assignee_id, creator_id,"
            " status, priority, depends_on, current_owner_id)"
            " VALUES (1, '老任务', '', 7, 7, 'TODO', 'NORMAL', '[]', 7)"
        )
        task_id = cursor.lastrowid
        conn.executemany(
            "INSERT INTO agent_task_events (task_id, actor_id, from_status, to_status, content)"
            " VALUES (?, 7, NULL, 'TODO', ?)",
            [(task_id, "建单"), (task_id, "补充说明")],
        )
        conn.commit()
    return task_id


def _columns(db_path: Path, table: str) -> dict[str, bool]:
    """{列名: 是否 NOT NULL}"""
    with sqlite3.connect(str(db_path)) as conn:
        return {row[1]: bool(row[3]) for row in conn.execute(f"PRAGMA table_info({table})")}


def _task_rows(db_path: Path) -> list[tuple]:
    """存量列（不含 resource_ids）—— 迁移前后都能查，用来证明「其它列一字未变」。"""
    with sqlite3.connect(str(db_path)) as conn:
        return list(
            conn.execute(
                "SELECT team_id, title, assignee_id, creator_id, status, depends_on"
                " FROM agent_tasks ORDER BY id"
            )
        )


def _resource_id_values(db_path: Path, table: str = "agent_tasks") -> list:
    with sqlite3.connect(str(db_path)) as conn:
        return [row[0] for row in conn.execute(f"SELECT resource_ids FROM {table} ORDER BY id")]


def test_0034_adds_nullable_resource_ids_to_both_tables(tmp_path: Path) -> None:
    """存量库升到 0034：两表都有可空的 `resource_ids`，老行是 NULL，其它列不变。"""
    db_path = tmp_path / "test.db"
    _migrate_before_0034(db_path)
    _seed_task_and_events(db_path)

    assert "resource_ids" not in _columns(db_path, "agent_tasks"), "0034 之前不该有该列"
    assert "resource_ids" not in _columns(db_path, "agent_task_events")
    rows_before = _task_rows(db_path)

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0034 in applied
    assert applied.index(MIGRATION_0034) == 0, f"0034 之后不该还有更早的待执行迁移：{applied}"

    assert _columns(db_path, "agent_tasks")["resource_ids"] is False, "resource_ids 必须可空（NULL = 无附件）"
    assert _columns(db_path, "agent_task_events")["resource_ids"] is False
    assert _task_rows(db_path) == rows_before, "既有列的数据被改动了"
    assert _resource_id_values(db_path) == [None], "存量任务行不该被回填"
    assert _resource_id_values(db_path, "agent_task_events") == [None, None]


def test_0034_accepts_json_list_values_after_upgrade(tmp_path: Path) -> None:
    """升级后可以直接写 JSON 数组（列就是 TEXT，不需要额外类型声明）。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    with sqlite3.connect(str(db_path)) as conn:
        conn.execute(
            "INSERT INTO agent_tasks (team_id, title, description, assignee_id, creator_id,"
            " status, priority, depends_on, current_owner_id, resource_ids)"
            " VALUES (1, '带附件', '', 7, 7, 'TODO', 'NORMAL', '[]', 7, '[3, 7]')"
        )

    assert _resource_id_values(db_path) == ["[3, 7]"]


def test_0034_is_idempotent_when_already_recorded(tmp_path: Path) -> None:
    """已记账后再跑是空操作：不报错、不重复记账。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert applied == []
    with sqlite3.connect(str(db_path)) as conn:
        recorded = [
            row[0]
            for row in conn.execute("SELECT name FROM _migrations WHERE name LIKE '0034%'")
        ]
    assert recorded == [MIGRATION_0034]


def test_0034_survives_ledger_loss_and_keeps_resource_ids(tmp_path: Path) -> None:
    """**账本丢失后重跑**：不抛错、表结构不变、数据不变，且已挂上的 `resource_ids` 保持原值。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    _seed_task_and_events(db_path)
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("UPDATE agent_tasks SET resource_ids = '[3, 7]'")
        conn.execute("UPDATE agent_task_events SET resource_ids = '[9]' WHERE id = 1")

    columns_before = _columns(db_path, "agent_tasks")
    rows_before = _task_rows(db_path)
    values_before = _resource_id_values(db_path)

    # 模拟「代码比账本新」：删掉账本记录，让执行器再跑一次这条迁移
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("DELETE FROM _migrations WHERE name = ?", (MIGRATION_0034,))

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0034 in applied, "账本删掉后应重新尝试执行"
    assert _columns(db_path, "agent_tasks") == columns_before, "重跑改变了表结构"
    assert _task_rows(db_path) == rows_before, "重跑改变了其它列的数据"
    assert _resource_id_values(db_path) == values_before, "重跑把已挂上的附件改掉了"


def test_0034_raw_replay_fails_loudly_on_duplicate_column(tmp_path: Path) -> None:
    """裸重放（不经执行器）：明确报 `duplicate column name`，不静默改坏表。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    columns_before = _columns(db_path, "agent_tasks")
    sql = (MIGRATIONS_DIR / MIGRATION_0034).read_text(encoding="utf-8")

    with sqlite3.connect(str(db_path)) as conn, pytest.raises(sqlite3.OperationalError) as caught:
        conn.executescript(sql)

    assert "duplicate column name" in str(caught.value).lower(), str(caught.value)
    assert _columns(db_path, "agent_tasks") == columns_before, "裸重放失败后表结构不应改变"


def test_fresh_database_has_resource_ids_on_both_tables(tmp_path: Path) -> None:
    """空库跑完整条迁移链就有该列：新装与升级拿到同一 schema。"""
    db_path = tmp_path / "test.db"

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0034 in applied
    assert _columns(db_path, "agent_tasks")["resource_ids"] is False
    assert _columns(db_path, "agent_task_events")["resource_ids"] is False
