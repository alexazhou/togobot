"""0031 迁移里的 `sqlite_sequence` 归一化（#606）的生命周期测试。

背景：`role_templates` 的旧 upsert 路径每次导入都白耗一格自增号（#595 修掉了成因，
但已经垫高的 `sqlite_sequence` 计数不会自己回落：dev 库 4933，而 `max(id)` 只有 292）。
0031 顺带把它归一化 —— 迁移跑完后，计数回到「不超过该表实际 `max(id)`」，于是下一次
插入拿到的 id 就是 `max(id) + 1`，不会接着虚高的号往前跳。

这里钉五条（全部是「迁移跑完能观察到什么」，不钉实现写法）：

1. 存量库（seq 虚高）跑完迁移 → 计数被回拨、**数据行一行不改**、下一号 = `max(id) + 1`；
2. 没被垫号的 AUTOINCREMENT 表照旧 `max(id) + 1`（不整库乱动）；
3. 空表但计数行还在且虚高 → 迁移后下一号 = 1；
4. 库里没有 `sqlite_sequence` 表（没有 AUTOINCREMENT 表）→ 迁移 SQL 不报错，不留临时表；
5. 幂等：迁移 SQL 重跑不报错、不重号，下一号仍是 `max(id) + 1`。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import db

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
MIGRATION_0031 = "0031_add_room_messages_index.sql"
PROBE_TABLE = "__seq_norm_probe_0031"
_NOW = "2026-12-17 00:00:00.000000"


def _seq(db_path: Path, table: str) -> int | None:
    """读 `sqlite_sequence` 里该表的计数；没有计数行返回 None（SQLite 视同为 0）。"""
    with sqlite3.connect(str(db_path)) as conn:
        rows = list(conn.execute("SELECT seq FROM sqlite_sequence WHERE name = ?", (table,)))
    return None if not rows else int(rows[0][0])


def _max_id(db_path: Path, table: str) -> int | None:
    with sqlite3.connect(str(db_path)) as conn:
        return conn.execute(f"SELECT MAX(id) FROM {table}").fetchone()[0]


def _insert_role_template(db_path: Path, name: str) -> None:
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute(
            "INSERT INTO role_templates (name, soul, type, i18n, created_at, updated_at)"
            " VALUES (?, '', 'SYSTEM', '{}', '', ?)",
            (name, _NOW),
        )


def _seed_role_templates(db_path: Path, n: int, prefix: str = "tpl") -> None:
    for i in range(n):
        _insert_role_template(db_path, f"{prefix}-{i}")


def _insert_message(db_path: Path, *, room_id: int, content: str) -> None:
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute(
            "INSERT INTO room_messages (room_id, content, send_time, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?)",
            (room_id, content, _NOW, _NOW, _NOW),
        )


def _inflate(db_path: Path, table: str, seq: int) -> None:
    """把某张表的自增计数垫到虚高（模拟历史缺陷留下的状态）。"""
    with sqlite3.connect(str(db_path)) as conn:
        updated = conn.execute(
            "UPDATE sqlite_sequence SET seq = ? WHERE name = ?", (seq, table)
        ).rowcount
    assert updated == 1, f"{table} 应当已有计数行可供垫高"


def _snapshot(db_path: Path, tables: tuple[str, ...]) -> dict[str, list[tuple]]:
    out: dict[str, list[tuple]] = {}
    with sqlite3.connect(str(db_path)) as conn:
        for table in tables:
            out[table] = list(conn.execute(f"SELECT * FROM {table} ORDER BY id"))
    return out


def _expected_applied_from_0031() -> list[str]:
    """#469 口径：按当前迁移目录推导「0031 及其之后编号的迁移」的期望列表。

    #633 加了更晚的 0032 之后，这里不能再写死 `applied == [MIGRATION_0031]`；
    但也不能退化成 `MIGRATION_0031 in applied`（会丢掉「更早迁移一条都不重放」这层保护）。
    """
    return [
        path.name
        for path in db.list_migration_files(MIGRATIONS_DIR)
        if path.name >= MIGRATION_0031
    ]


def _migration_sql() -> str:
    return (MIGRATIONS_DIR / MIGRATION_0031).read_text(encoding="utf-8")


# --------------------------------------------------------------------------- #
# 一、seq 虚高的存量库：回拨 + 数据行零改动 + 下一号 = max(id)+1
# --------------------------------------------------------------------------- #


def test_inflated_sequence_is_normalized_and_next_insert_continues_from_max_id(tmp_path):
    db_path = tmp_path / "migrate_0031_inflated.db"
    # `up_to` 是开区间：31 表示 < 0031
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="31")

    _seed_role_templates(db_path, 3)
    for i in range(2):
        _insert_message(db_path, room_id=1, content=f"消息{i}")
    _inflate(db_path, "role_templates", 4933)  # dev 库同款虚高
    _inflate(db_path, "room_messages", 20000)
    before = _snapshot(db_path, ("role_templates", "room_messages"))

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert applied == _expected_applied_from_0031(), applied
    # 计数回拨到「不超过该表实际 max(id)」（清空 / 置 0 都算，SQLite 视同 0）
    for table in ("role_templates", "room_messages"):
        seq = _seq(db_path, table)
        assert seq is None or seq <= _max_id(db_path, table), (
            table,
            seq,
            _max_id(db_path, table),
        )
    # 只回拨计数，数据行一行不改
    assert _snapshot(db_path, ("role_templates", "room_messages")) == before

    # 下一号 = 该表实际 max(id) + 1（不是接着虚高的 4934 / 20001 往前跳）
    _insert_role_template(db_path, "after-migration")
    assert _max_id(db_path, "role_templates") == 4  # 3 行 + 刚插的 1 行
    assert _seq(db_path, "role_templates") == 4, "插入后 SQLite 应把计数写回 max(id)"

    _insert_message(db_path, room_id=2, content="新消息")
    assert _max_id(db_path, "room_messages") == 3


def test_untouched_table_is_not_disturbed(tmp_path):
    """没被垫号（计数本来就 = max(id)）的表，迁移后下一号依旧 = max(id) + 1。"""
    db_path = tmp_path / "migrate_0031_untouched.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="31")

    _seed_role_templates(db_path, 2)
    with sqlite3.connect(str(db_path)) as conn:
        # 一张没被垫过的 AUTOINCREMENT 表：正常插入 2 行，计数自然 = 2
        conn.execute("CREATE TABLE plain_autoinc (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)")
        conn.executemany("INSERT INTO plain_autoinc (v) VALUES (?)", [("a",), ("b",)])
    assert _seq(db_path, "plain_autoinc") == 2

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert applied == _expected_applied_from_0031(), applied

    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("INSERT INTO plain_autoinc (v) VALUES ('c')")
    assert _max_id(db_path, "plain_autoinc") == 3


# --------------------------------------------------------------------------- #
# 二、空表：计数行还在且虚高 → 下一号 = 1
# --------------------------------------------------------------------------- #


def test_empty_table_with_inflated_sequence_gets_reset(tmp_path):
    db_path = tmp_path / "migrate_0031_empty_table.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="31")

    _insert_message(db_path, room_id=1, content="插一条再删掉，留下计数行")
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("DELETE FROM room_messages")
    _inflate(db_path, "room_messages", 4213)
    assert _max_id(db_path, "room_messages") is None

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert applied == _expected_applied_from_0031(), applied

    seq = _seq(db_path, "room_messages")
    assert seq is None or seq == 0, seq  # 空表：行清除或置 0 均可

    _insert_message(db_path, room_id=1, content="新一条")
    assert _max_id(db_path, "room_messages") == 1


# --------------------------------------------------------------------------- #
# 三、库里没有 sqlite_sequence 表（没有 AUTOINCREMENT 表）：不报错
# --------------------------------------------------------------------------- #


def test_database_without_sqlite_sequence_does_not_error(tmp_path):
    db_path = tmp_path / "migrate_0031_no_autoincrement.db"
    with sqlite3.connect(str(db_path)) as conn:
        # 手工建一张非 AUTOINCREMENT 的 room_messages（迁移里 CREATE INDEX 的前提），
        # 这样的库里根本不存在 sqlite_sequence 表
        conn.execute(
            "CREATE TABLE room_messages (id INTEGER PRIMARY KEY, room_id INTEGER, seq INTEGER)"
        )
        conn.execute("INSERT INTO room_messages (id, room_id, seq) VALUES (1, 1, 0)")
        has_seq_table = conn.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'sqlite_sequence'"
        ).fetchone()[0]
    assert has_seq_table == 0, "前提：这种库里没有 sqlite_sequence 表"

    with sqlite3.connect(str(db_path)) as conn:
        conn.executescript(_migration_sql())  # 不报错就够了

    with sqlite3.connect(str(db_path)) as conn:
        names = [
            row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        ]
        rows = list(conn.execute("SELECT id, room_id, seq FROM room_messages ORDER BY id"))
    assert PROBE_TABLE not in names, f"临时探针表不该留下：{names}"
    assert rows == [(1, 1, 0)], "数据行零改动"


# --------------------------------------------------------------------------- #
# 四、幂等：SQL 重跑不报错、不重号
# --------------------------------------------------------------------------- #


def test_normalization_is_idempotent_and_never_reuses_ids(tmp_path):
    db_path = tmp_path / "migrate_0031_idempotent.db"
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    _seed_role_templates(db_path, 3)
    assert _max_id(db_path, "role_templates") == 3

    sql = _migration_sql()
    with sqlite3.connect(str(db_path)) as conn:
        conn.executescript(sql)
        conn.executescript(sql)

    # 归一化重跑之后再插一行：仍是 max(id) + 1，没有重号
    _insert_role_template(db_path, "after-rerun")
    with sqlite3.connect(str(db_path)) as conn:
        ids = [row[0] for row in conn.execute("SELECT id FROM role_templates ORDER BY id")]
    assert ids == [1, 2, 3, 4], ids
    assert _seq(db_path, "role_templates") == 4
