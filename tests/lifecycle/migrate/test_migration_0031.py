"""0031 迁移（`room_messages(room_id, seq, id)` 复合索引）的生命周期测试（#599）。

0031 只做一件事：`CREATE INDEX IF NOT EXISTS idx_room_messages_room_seq_id
ON room_messages (room_id, seq, id)`。所以这里钉四条：

1. 空库跑到 0031：索引在、**列序就是 `(room_id, seq, id)`**、账本记上 0031；
2. 存量库（先迁到 < 0031、塞消息）执行后：行数/逐行内容不变，索引建上；
3. 幂等：第二次 `migrate_database` 返回空列表、账本一条、索引只一个；
   迁移文件里的 DDL 语句本身重跑也不报错（`IF NOT EXISTS`）；
4. 模型 `GtRoomMessage.Meta.indexes` 与迁移声明的是**同一个列序**（新库
   `create_tables` 路径也带索引；peewee 自己起名，故只比列不比名）。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import peewee

import db
from model.dbModel.gtRoomMessage import GtRoomMessage

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
MIGRATION_0031 = "0031_add_room_messages_index.sql"
INDEX_0031 = "idx_room_messages_room_seq_id"
EXPECTED_COLUMNS = ["room_id", "seq", "id"]


def _index_names(db_path: Path) -> list[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return [row[1] for row in conn.execute("PRAGMA index_list(room_messages)")]


def _index_columns(db_path: Path, index_name: str) -> list[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return [row[2] for row in conn.execute(f"PRAGMA index_info({index_name})")]


def _ledger(db_path: Path) -> list[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return [row[0] for row in conn.execute("SELECT name FROM _migrations ORDER BY name")]


def _insert_message(db_path: Path, *, room_id: int, seq: int, content: str) -> None:
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute(
            "INSERT INTO room_messages (room_id, content, send_time, created_at, updated_at,"
            " insert_immediately, seq, sender_id, attachments)"
            " VALUES (?, ?, '2026-12-16 10:00:00.000000', '2026-12-16 10:00:00.000000',"
            " '2026-12-16 10:00:00.000000', 0, ?, 7, NULL)",
            (room_id, content, seq),
        )


def _rows(db_path: Path) -> list[tuple]:
    with sqlite3.connect(str(db_path)) as conn:
        return list(
            conn.execute(
                "SELECT id, room_id, sender_id, content, seq, insert_immediately, attachments"
                " FROM room_messages ORDER BY id"
            )
        )


# --------------------------------------------------------------------------- #
# 一、空库：直接跑到 0031 就有这条索引
# --------------------------------------------------------------------------- #


def test_empty_database_gets_index_with_expected_column_order(tmp_path):
    db_path = tmp_path / "migrate_0031_empty.db"

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0031 in applied
    assert MIGRATION_0031 in _ledger(db_path)
    assert INDEX_0031 in _index_names(db_path), _index_names(db_path)
    # 列序是这次的核心：room_id 等值 → seq 排序/下界 → id 兜 tiebreaker
    assert _index_columns(db_path, INDEX_0031) == EXPECTED_COLUMNS


# --------------------------------------------------------------------------- #
# 二、存量库：加索引不动任何一行
# --------------------------------------------------------------------------- #


def test_existing_database_rows_untouched_and_index_added(tmp_path):
    db_path = tmp_path / "migrate_0031_existing.db"
    # `up_to` 是开区间：31 表示 < 0031
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="31")
    assert MIGRATION_0031 not in _ledger(db_path)
    assert INDEX_0031 not in _index_names(db_path)

    _insert_message(db_path, room_id=1, seq=0, content="零")
    _insert_message(db_path, room_id=1, seq=1, content="一")
    _insert_message(db_path, room_id=2, seq=0, content="另一个房间")
    before = _rows(db_path)
    assert len(before) == 3

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    # #633 起迁移目录里已有更晚编号的 0032：按 #469 的口径按目录推导期望，
    # 不写死 `applied == [MIGRATION_0031]`（那样每加一条更晚迁移都会假红），
    # 也不退化成 `MIGRATION_0031 in applied`（那会丢掉「更早的迁移一条都不重放」这层保护）。
    expected = [
        path.name for path in db.list_migration_files(MIGRATIONS_DIR)
        if path.name >= MIGRATION_0031
    ]
    assert MIGRATION_0031 in expected
    assert applied == expected, f"老库跑到最新应当只补 0031 及其后的迁移，实际 {applied}，期望 {expected}"
    assert _rows(db_path) == before, "加索引不得改动任何一行"
    assert _index_columns(db_path, INDEX_0031) == EXPECTED_COLUMNS


# --------------------------------------------------------------------------- #
# 三、幂等
# --------------------------------------------------------------------------- #


def test_migration_is_idempotent(tmp_path):
    db_path = tmp_path / "migrate_0031_idempotent.db"
    first = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert MIGRATION_0031 in first

    second = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert second == [], f"第二次迁移不应再执行任何文件：{second}"
    assert [name for name in _ledger(db_path) if name == MIGRATION_0031] == [MIGRATION_0031]
    assert len(_index_names(db_path)) == 1, _index_names(db_path)

    # 迁移里的 DDL 语句本身重跑也不报错、不产生第二条索引（`IF NOT EXISTS`）
    migration_sql = (MIGRATIONS_DIR / MIGRATION_0031).read_text(encoding="utf-8")
    with sqlite3.connect(str(db_path)) as conn:
        conn.executescript(migration_sql)
        conn.executescript(migration_sql)
    assert len(_index_names(db_path)) == 1, _index_names(db_path)


# --------------------------------------------------------------------------- #
# 四、模型 Meta 与迁移同一个列序
# --------------------------------------------------------------------------- #


def test_model_meta_declares_same_composite_index(tmp_path):
    """`GtRoomMessage.Meta.indexes` 声明的是同一条（列序一致）；新库 `create_tables` 也带上。

    peewee 给自动创建的索引起名 `room_messages_room_id_seq_id`（与迁移里的
    `idx_room_messages_room_seq_id` 不同名，生产库走的是迁移那条），所以这里只比列。
    """

    assert list(GtRoomMessage._meta.indexes) == [(("room_id", "seq", "id"), False)]

    db_path = tmp_path / "create_tables_room_message.db"
    database = peewee.SqliteDatabase(str(db_path))
    try:
        # **必须**用 `bind_ctx`（不是裸 `database.bind([GtRoomMessage])`）：模型绑定是进程
        # 全局的，裸 bind 会把这个同步 `SqliteDatabase` 留在 `GtRoomMessage._meta.database`
        # 上，同 worker 后面的用例走 aiosqlite 路径就报
        # `'SqliteDatabase' object has no attribute 'aio_execute'`（本用例第一版踩过）。
        with GtRoomMessage.bind_ctx(database):
            database.create_tables([GtRoomMessage])
    finally:
        database.close()

    with sqlite3.connect(str(db_path)) as conn:
        names = [row[1] for row in conn.execute("PRAGMA index_list(room_messages)")]
    assert names, "create_tables 后应当有索引"
    assert any(
        _index_columns(db_path, name) == EXPECTED_COLUMNS
        for name in names
        if not name.startswith("sqlite_autoindex")
    ), names
