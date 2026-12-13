"""0030 迁移（`task_folders` 表 + `agent_tasks.folder_id`）的生命周期测试（#557）。

本迁移做两件事：

1. 建 `task_folders`（`team_id` / `name` / `parent_id` + `(team_id, parent_id)` 索引）；
2. 给 `agent_tasks` 加可空 `folder_id` 与 `(team_id, folder_id)` 索引。

产品硬线是「存量任务不能被洗牌，一律落到『未归类』」，所以除结构外还要钉四条：

1. 账本里确实记上 `0030`；空库直接跑到 0030 也能建出完整结构；
2. 存量库（先迁到 < 0030 并塞任务 + 节点 + 事件）执行后：`folder_id` 全 **NULL**、
   其它列逐列不变、`agent_task_stages` / `agent_task_events` 行数不变；
3. 重复迁移幂等（中断后重跑不卡住、不重复记账、不重复加列）；
4. 模型序列化带上 `folder_id`（前端与 WS 直接消费 `to_json()`，不另做映射）。

> `folder_id` 用 `ALTER TABLE ADD COLUMN` 加，重复执行会报 `duplicate column name`，
> 执行器按既有约定容忍（0029 的先例）。这里用「第二次 `migrate_database` 返回空列表」+
> 「账本只有一条」来验证幂等，而不是直接重复执行 SQL。
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import db
from constants import TaskPriority, TaskStatus

from model.dbModel.gtAgentTask import GtAgentTask

MIGRATIONS_DIR = Path(__file__).resolve().parents[3] / "assets/migrate"
MIGRATION_0030 = "0030_add_task_folders.sql"


def _migrate_before_0030(db_path: Path) -> None:
    """迁移到 0030 之前（`up_to` 是开区间，30 表示 < 0030）。"""
    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR, up_to="30")


def _seed_tasks(db_path: Path) -> None:
    """在 0030 之前的 schema 上插入存量任务及其节点/事件（此时还没有 `folder_id`）。"""
    with sqlite3.connect(str(db_path)) as conn:
        conn.executemany(
            "INSERT INTO agent_tasks (team_id, title, description, assignee_id, creator_id,"
            " status, priority, parent_id, depends_on, room_id,"
            " created_at, updated_at, current_stage, current_owner_id)"
            " VALUES (?, ?, '', ?, ?, ?, 'NORMAL', ?, '[]', NULL,"
            " '2026-12-10 09:00:00.000000', '2026-12-10 09:00:00.000000', 0, ?)",
            [
                (2, "存量任务一", 7, 6, "DONE", None, 7),
                (2, "存量任务二", 7, 6, "IN_PROGRESS", 1, 7),
                (4, "别的团队的任务", 9, 9, "TODO", None, 9),
            ],
        )
        conn.execute(
            "INSERT INTO agent_task_stages (task_id, stage_index, node_type, name, owner_id,"
            " stage_status, created_at, updated_at)"
            " VALUES (1, 0, 'EXECUTION', '', 7, 'APPROVED',"
            " '2026-12-10 09:00:00.000000', '2026-12-10 09:00:00.000000')"
        )
        conn.execute(
            "INSERT INTO agent_task_events (task_id, actor_id, from_status, to_status, content,"
            " created_at, updated_at)"
            " VALUES (1, 6, NULL, 'TODO', '',"
            " '2026-12-10 09:00:00.000000', '2026-12-10 09:00:00.000000')"
        )


def _columns(db_path: Path, table: str) -> dict[str, tuple[str, bool]]:
    """{列名: (声明类型, 是否 NOT NULL)}"""
    with sqlite3.connect(str(db_path)) as conn:
        return {
            row[1]: ((row[2] or "").upper(), bool(row[3]))
            for row in conn.execute(f"PRAGMA table_info({table})")
        }


def _indexes(db_path: Path, table: str) -> set[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return {row[1] for row in conn.execute(f"PRAGMA index_list({table})")}


def _applied(db_path: Path) -> list[str]:
    with sqlite3.connect(str(db_path)) as conn:
        return [row[0] for row in conn.execute("SELECT name FROM _migrations ORDER BY name")]


def _tasks(db_path: Path) -> list[tuple]:
    with sqlite3.connect(str(db_path)) as conn:
        return list(
            conn.execute(
                "SELECT id, team_id, title, assignee_id, creator_id, status, priority,"
                " parent_id, depends_on, current_stage, current_owner_id"
                " FROM agent_tasks ORDER BY id"
            )
        )


def _folder_ids(db_path: Path) -> list[tuple]:
    with sqlite3.connect(str(db_path)) as conn:
        return list(conn.execute("SELECT folder_id FROM agent_tasks ORDER BY id"))


def _count(db_path: Path, table: str) -> int:
    with sqlite3.connect(str(db_path)) as conn:
        return int(conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0])


# ---------------------------------------------------------------------------
# 一、空库：直接跑到 0030 就能建出完整结构
# ---------------------------------------------------------------------------

def test_empty_database_gets_full_structure_and_ledger(tmp_path):
    db_path = tmp_path / "migrate_0030_empty.db"

    applied = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    assert MIGRATION_0030 in applied
    assert MIGRATION_0030 in _applied(db_path)

    folder_columns = _columns(db_path, "task_folders")
    assert set(folder_columns) == {"id", "team_id", "name", "parent_id", "created_at", "updated_at"}
    assert folder_columns["team_id"][1] is True, "team_id 必须 NOT NULL（目录以团队为隔离边界）"
    assert folder_columns["name"][1] is True, "name 必须 NOT NULL"
    assert folder_columns["parent_id"] == ("INTEGER", False), "parent_id 必须可空（根级为 NULL）"

    assert _columns(db_path, "agent_tasks")["folder_id"] == ("INTEGER", False), "folder_id 必须可空"
    assert "idx_task_folders_team_parent" in _indexes(db_path, "task_folders")
    assert "idx_agent_tasks_team_folder" in _indexes(db_path, "agent_tasks")


# ---------------------------------------------------------------------------
# 二、存量库：存量任务一律「未归类」，其它数据逐列不变
# ---------------------------------------------------------------------------

def test_existing_tasks_become_unclassified_and_rows_untouched(tmp_path):
    db_path = tmp_path / "migrate_0030_existing.db"
    _migrate_before_0030(db_path)
    assert MIGRATION_0030 not in _applied(db_path)
    assert "folder_id" not in _columns(db_path, "agent_tasks")

    _seed_tasks(db_path)
    before_tasks = _tasks(db_path)
    before_stages = _count(db_path, "agent_task_stages")
    before_events = _count(db_path, "agent_task_events")

    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)

    # 存量任务全部 NULL ⇒ 前端「未归类」视图直接命中，不需要额外回填
    assert _folder_ids(db_path) == [(None,), (None,), (None,)]
    assert _tasks(db_path) == before_tasks, "ALTER 不得改动存量行的任何其它列"
    assert _count(db_path, "agent_task_stages") == before_stages
    assert _count(db_path, "agent_task_events") == before_events
    assert _count(db_path, "task_folders") == 0, "迁移不预置任何目录"


# ---------------------------------------------------------------------------
# 三、幂等
# ---------------------------------------------------------------------------

def test_migration_is_idempotent_on_rerun(tmp_path):
    db_path = tmp_path / "migrate_0030_rerun.db"
    _migrate_before_0030(db_path)
    _seed_tasks(db_path)

    db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    folder_ids_after_first = _folder_ids(db_path)

    second = db.migrate_database(db_path, migrations_dir=MIGRATIONS_DIR)
    assert second == [], "第二次迁移不应再应用任何文件"
    assert _applied(db_path).count(MIGRATION_0030) == 1
    assert _folder_ids(db_path) == folder_ids_after_first


# ---------------------------------------------------------------------------
# 四、序列化：`folder_id` 必须自动出现在 `to_json()` 里
# ---------------------------------------------------------------------------

def test_task_serialization_carries_folder_id():
    """前端与 WS 直接消费 `to_json()`：新增列必须自动透出，不能漏（否则前端永远拿不到归类）。"""
    task = GtAgentTask(
        id=1,
        team_id=2,
        title="带目录的任务",
        description="",
        assignee_id=7,
        creator_id=6,
        status=TaskStatus.TODO,
        priority=TaskPriority.NORMAL,
        depends_on=[],
        folder_id=42,
    )

    payload = task.to_json()

    assert "folder_id" in payload, "新增列必须自动出现在序列化结果里（前端与 WS 直接消费 to_json）"
    assert payload["folder_id"] == 42
    assert not payload.get("folder_id_json"), "不得出现原始 JSON 列这种形态"


def test_unclassified_task_serializes_folder_id_as_null():
    task = GtAgentTask(
        id=2,
        team_id=2,
        title="未归类任务",
        description="",
        assignee_id=7,
        creator_id=6,
        status=TaskStatus.TODO,
        priority=TaskPriority.NORMAL,
        depends_on=[],
    )

    assert task.to_json()["folder_id"] is None
