"""#599：`room_messages` 三类读查询必须命中 `(room_id, seq, id)` 复合索引，不再全表扫。

## 改前为什么会红

库是 `db.migrate_database(<tmp>, migrations_dir=assets/migrate)` **真迁移**建的（线上同口径）。
改前（没有 0031）这个库上 `room_messages` 一个索引都没有 ⇒ 每条查询的
`EXPLAIN QUERY PLAN` 都是 `SCAN t1`，断言「命中 idx_room_messages_room_seq_id」必红；
改后走索引 ⇒ 绿。不手建索引、不 mock planner、不改 SQL —— SQL 是管理器函数
**实际发出**的那条（spy `aio_execute_sql` 抓 (sql, params)）。

## 判据

1. `get_room_messages`（limit / 无 limit / before_id 翻页）、
   `count_room_messages_since`、`count_room_messages_since_by_room_ids`、
   `get_last_messages_by_room_ids` 六条路径的 plan 都含
   `idx_room_messages_room_seq_id`，且**不含** `SCAN t1`；
2. 正向对照：库里有 1500 行、六条查询的返回都非空（不是空库空跑），
   抓到的 SQL 确实在查 `room_messages`；
3. 索引就是迁移建的那条（`PRAGMA index_list` 里的名字，不是同列序的别的东西）。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any, Awaitable, Callable

import pytest

import db as db_tool
from dal.db import gtRoomMessageManager
from model.dbModel.base import bind_database, unbind_database
from service.ormService import AioSqliteDatabase

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
INDEX_599 = "idx_room_messages_room_seq_id"
ROOMS = (1, 2, 3)
ROWS_PER_ROOM = 500


def _seed(db_path: str) -> None:
    batch = []
    for room_id in ROOMS:
        for seq in range(ROWS_PER_ROOM):
            batch.append((room_id, f"m{room_id}-{seq}", seq))
    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            "INSERT INTO room_messages (room_id, content, send_time, created_at, updated_at,"
            " insert_immediately, seq, sender_id, attachments)"
            " VALUES (?, ?, '2026-12-16 10:00:00.000000', '2026-12-16 10:00:00.000000',"
            " '2026-12-16 10:00:00.000000', 0, ?, 7, NULL)",
            batch,
        )


@pytest.fixture
async def message_db(tmp_path):
    """临时库 + 真迁移（含 0031）+ 线上同款异步库，并灌 1500 行。"""

    db_path = str(tmp_path / "room_message_plan.db")
    db_tool.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    _seed(db_path)

    database = AioSqliteDatabase(db_path, pool_params={"timeout": 30})
    bind_database(database)
    await database.aio_connect()
    try:
        yield database, db_path
    finally:
        unbind_database()
        await database.aio_close()


def _spy(database: Any) -> list[tuple[str, list[Any]]]:
    """捕获管理器函数实际发出的 (sql, params)，不拦执行。"""

    captured: list[tuple[str, list[Any]]] = []
    real_exec = database.aio_execute_sql

    async def spy(sql: str, params: Any = None, fetch_results: Any = None) -> Any:
        captured.append((sql, list(params or [])))
        return await real_exec(sql, params, fetch_results=fetch_results)

    database.aio_execute_sql = spy
    return captured


def _plan_text(db_path: str, sql: str, params: list[Any]) -> str:
    with sqlite3.connect(db_path) as conn:
        rows = conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
    return "\n".join(str(row[-1]) for row in rows)


CASES: list[tuple[str, Callable[[], Awaitable[Any]]]] = [
    ("get_room_messages(room=1, limit=50)", lambda: gtRoomMessageManager.get_room_messages(1, limit=50)),
    (
        "get_room_messages(room=1, before_id=300, limit=50)",
        lambda: gtRoomMessageManager.get_room_messages(1, before_id=300, limit=50),
    ),
    ("get_room_messages(room=1) 无 limit", lambda: gtRoomMessageManager.get_room_messages(1)),
    (
        "count_room_messages_since(room=1, seq=400)",
        lambda: gtRoomMessageManager.count_room_messages_since(1, 400),
    ),
    (
        "count_room_messages_since_by_room_ids({1:400, 2:250})",
        lambda: gtRoomMessageManager.count_room_messages_since_by_room_ids({1: 400, 2: 250}),
    ),
    (
        "get_last_messages_by_room_ids([1,2,3])",
        lambda: gtRoomMessageManager.get_last_messages_by_room_ids([1, 2, 3]),
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("label, call", CASES, ids=[label for label, _ in CASES])
async def test_room_message_read_queries_hit_composite_index(message_db, label, call) -> None:
    database, db_path = message_db

    with sqlite3.connect(db_path) as conn:
        indexes = [row[1] for row in conn.execute("PRAGMA index_list(room_messages)")]
    assert INDEX_599 in indexes, f"迁移没建出索引：{indexes}"

    captured = _spy(database)
    result = await call()

    assert result, f"查询返回空（空库空跑会让计划断言失去意义）：{label}"
    assert captured, f"没抓到任何 SQL：{label}"

    plans: list[str] = []
    for sql, params in captured:
        assert "room_messages" in sql, (label, sql)
        plan = _plan_text(db_path, sql, params)
        plans.append(plan)
        assert INDEX_599 in plan, f"{label} 未命中复合索引：\n{plan}\n sql={sql}"
        assert "SCAN t1" not in plan, f"{label} 仍在全表扫：\n{plan}\n sql={sql}"

    assert plans, label
