"""0032 迁移（`rooms.hidden` 布尔列）的生命周期测试（#633）。

本迁移只做一件事：给 `rooms` 加一列 `hidden INTEGER NOT NULL DEFAULT 0`。

1. 存量库升级：老行不带该列 → 迁移后该列存在、**NOT NULL**、默认值 0，存量行全是 0，
   其它列逐列不变（不需要回填）；
2. 默认值真的生效：迁移后**不写 `hidden` 的 INSERT** 落到 0（不是 NULL）；
3. 原有约束与索引一个不少：`(team_id, name)` 唯一索引还在，`name` 仍非空；
4. 账本幂等：已记账后再跑是空操作；
5. **账本丢失后重跑仍安全**：删掉 `_migrations` 里这条记录再跑，`duplicate column name`
   被执行器识别为可忽略错误，不抛错、不写坏数据 —— 且**已隐藏（1）的行保持 1**（不重置）；
   裸重放 SQL 则明确报 `duplicate column name`；
6. 全新库一次到位：空库跑完整个链就有该列（NOT NULL / 默认 0），新装与升级同一 schema。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

import db

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
MIGRATION_0032 = "0032_add_room_hidden.sql"


def _migrate_before_0032(db_path: Path) -> None:
    """迁移到 0032 之前（`up_to` 是前缀开区间：32 表示 < 0032）。"""
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="32")


def _seed_rooms(db_path: Path) -> None:
    """在 0032 之前的 schema 上插入存量房间（此时还没有 `hidden` 列）。

    刻意放三种形态：群聊 / 控制房 / 部门房，确保 ALTER 不会因某种 `tags` 形态出错。
    """
    with sqlite3.connect(str(db_path)) as conn:
        conn.executemany(
            "INSERT INTO rooms (team_id, name, type, initial_topic, max_turns,"
            " agent_ids, tags, i18n, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))",
            [
                (1, "dept-room", "GROUP", "", -1, "[1,2]", '["DEPT"]', "{}"),
                (1, "alice-control", "PRIVATE", "", -1, "[-1,7]", "[]", "{}"),
                (1, "plain-group", "GROUP", "", -1, "[7,8]", "[]", "{}"),
            ],
        )


def _columns(db_path: Path) -> dict[str, bool]:
    """{列名: 是否 NOT NULL}"""
    with sqlite3.connect(str(db_path)) as conn:
        return {row[1]: bool(row[3]) for row in conn.execute("PRAGMA table_info(rooms)")}


def _column_default(db_path: Path, column: str) -> str | None:
    """该列在 DDL 里声明的默认值（PRAGMA table_info 的 dflt_value 原样）。"""
    with sqlite3.connect(str(db_path)) as conn:
        for row in conn.execute("PRAGMA table_info(rooms)"):
            if row[1] == column:
                return row[4]
    return None


def _indexes(db_path: Path) -> dict[str, bool]:
    """{索引名: 是否唯一}"""
    with sqlite3.connect(str(db_path)) as conn:
        return {row[1]: bool(row[2]) for row in conn.execute("PRAGMA index_list('rooms')")}


def _rows(db_path: Path) -> list[tuple]:
    """存量列（不含 hidden）—— 迁移前后都能查，用来证明「其它列一字未变」。"""
    with sqlite3.connect(str(db_path)) as conn:
        return list(
            conn.execute(
                "SELECT team_id, name, type, agent_ids, tags FROM rooms ORDER BY id"
            )
        )


def _hidden_values(db_path: Path) -> list[int]:
    """hidden 列（迁移后才存在）。"""
    with sqlite3.connect(str(db_path)) as conn:
        return [row[0] for row in conn.execute("SELECT hidden FROM rooms ORDER BY id")]


def test_0032_adds_not_null_hidden_with_default_zero(tmp_path: Path) -> None:
    """存量库升到 0032：`hidden` 存在、NOT NULL、默认 0；老行全 0 且其它列不变。"""
    db_path = tmp_path / "test.db"
    _migrate_before_0032(db_path)
    _seed_rooms(db_path)

    columns_before = _columns(db_path)
    assert "hidden" not in columns_before, "0032 之前不该有 hidden 列"
    rows_before = _rows(db_path)

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0032 in applied
    assert applied.index(MIGRATION_0032) == 0, f"0032 之后不该还有更早的待执行迁移：{applied}"

    columns = _columns(db_path)
    assert columns["hidden"] is True, "hidden 必须是 NOT NULL（没有 NULL 三态）"
    assert _column_default(db_path, "hidden") == "0", _column_default(db_path, "hidden")

    # 其它列的可空性没被 ALTER 改掉
    assert columns["team_id"] is True
    assert columns["name"] is True
    assert columns["type"] is True

    # 存量行 hidden 都是 0（无需回填），其它列逐列未变
    assert _rows(db_path) == rows_before
    assert _hidden_values(db_path) == [0] * len(rows_before)


def test_0032_default_applies_to_inserts_without_the_column(tmp_path: Path) -> None:
    """迁移后**不写 hidden 的 INSERT** 必须落到 0（默认值真的在 DDL 里，而不只是模型侧默认）。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    with sqlite3.connect(str(db_path)) as conn:
        conn.execute(
            "INSERT INTO rooms (team_id, name, type, agent_ids, tags, i18n,"
            " created_at, updated_at) VALUES (1, 'fresh-no-hidden', 'GROUP', '[1,2]',"
            " '[]', '{}', datetime('now'), datetime('now'))"
        )
        conn.execute(
            "INSERT INTO rooms (team_id, name, type, agent_ids, tags, i18n, hidden,"
            " created_at, updated_at) VALUES (1, 'fresh-hidden', 'GROUP', '[1,2]',"
            " '[]', '{}', 1, datetime('now'), datetime('now'))"
        )

    with sqlite3.connect(str(db_path)) as conn:
        got = dict(conn.execute("SELECT name, hidden FROM rooms").fetchall())
        nulls = conn.execute("SELECT COUNT(*) FROM rooms WHERE hidden IS NULL").fetchone()[0]

    assert got == {"fresh-no-hidden": 0, "fresh-hidden": 1}, got
    assert nulls == 0, "hidden 不该出现 NULL 行"


def test_0032_keeps_existing_indexes_and_uniqueness(tmp_path: Path) -> None:
    """`ALTER TABLE ADD COLUMN` 不该动索引：`(team_id, name)` 唯一仍在且真的生效。"""
    db_path = tmp_path / "test.db"
    _migrate_before_0032(db_path)
    _seed_rooms(db_path)

    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    indexes = _indexes(db_path)
    assert len(indexes) >= 1, f"rooms 至少应有 (team_id, name) 唯一索引：{indexes}"
    assert any(unique for unique in indexes.values()), f"唯一索引丢了：{indexes}"

    with sqlite3.connect(str(db_path)) as conn, pytest.raises(sqlite3.IntegrityError):
        conn.execute(
            "INSERT INTO rooms (team_id, name, type, agent_ids, tags, i18n, created_at, updated_at)"
            " VALUES (1, 'dept-room', 'GROUP', '[1,2]', '[]', '{}',"
            " datetime('now'), datetime('now'))"
        )


def test_0032_is_idempotent_when_already_recorded(tmp_path: Path) -> None:
    """已记账后再跑是空操作：不报错、不重复记账。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert applied == []
    with sqlite3.connect(str(db_path)) as conn:
        recorded = [
            row[0]
            for row in conn.execute("SELECT name FROM _migrations WHERE name LIKE '0032%'")
        ]
    assert recorded == [MIGRATION_0032]


def test_0032_survives_ledger_loss_and_keeps_hidden_values(tmp_path: Path) -> None:
    """**账本丢失后重跑**：不抛错、表结构不变、数据不变，且**已隐藏的行仍为 1**（不被重置）。

    `ALTER TABLE ADD COLUMN` 在 SQLite 里没有 `IF NOT EXISTS`，真幂等靠执行器把
    `duplicate column name` 识别为可忽略错误。重跑不能顺手把用户的 hidden 状态清掉。
    """
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    _seed_rooms(db_path)
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("UPDATE rooms SET hidden = 1 WHERE name = 'alice-control'")

    columns_before = _columns(db_path)
    rows_before = _rows(db_path)
    hidden_before = _hidden_values(db_path)

    # 模拟「代码比账本新」：删掉账本记录，让执行器再跑一次这条迁移
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("DELETE FROM _migrations WHERE name = ?", (MIGRATION_0032,))

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0032 in applied, "账本删掉后应重新尝试执行"
    assert _columns(db_path) == columns_before, "重跑改变了表结构"
    assert _rows(db_path) == rows_before, "重跑改变了其它列的数据"
    assert _hidden_values(db_path) == hidden_before, "重跑把已有的 hidden 值改了"


def test_0032_raw_replay_fails_loudly_on_duplicate_column(tmp_path: Path) -> None:
    """裸重放（不经执行器）：明确报 `duplicate column name`，不静默改坏表。"""
    db_path = tmp_path / "test.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    columns_before = _columns(db_path)
    sql = (MIGRATIONS_DIR / MIGRATION_0032).read_text(encoding="utf-8")

    with sqlite3.connect(str(db_path)) as conn, pytest.raises(sqlite3.OperationalError) as caught:
        conn.executescript(sql)

    assert "duplicate column name" in str(caught.value).lower(), str(caught.value)
    assert _columns(db_path) == columns_before, "裸重放失败后表结构不应改变"


def test_fresh_database_has_hidden_column(tmp_path: Path) -> None:
    """空库跑完整条迁移链就有该列（NOT NULL / 默认 0）：新装与升级拿到同一 schema。"""
    db_path = tmp_path / "test.db"

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0032 in applied
    columns = _columns(db_path)
    assert columns["hidden"] is True
    assert _column_default(db_path, "hidden") == "0"
