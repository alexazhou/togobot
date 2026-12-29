"""`ResourceIdListField`（`agent_tasks.resource_ids` / `agent_task_events.resource_ids`）模型层测试（#786）。

四条不变量：

1. **读边界**：`NULL` 归一成 `[]`（`NULL ≡ []`）、非数组成 `[]`、只留正整数、去重保序；
2. **写边界**：`None` / `[]` 都落 `NULL`（DB 里「无附件」就是 NULL，读侧才归一）；
3. **对外恒为数组**：`to_json()` 与 `model_to_dict()` 两条出口都拿不到 `null`
   （`get_task` / `list_tasks` / `update_task` 回执走的就是 `model_to_dict`）；
4. **真库往返**：写进 SQLite 再读出来是同一个列表（`JsonField` 的 TEXT ↔ list 互转）。

为什么要在读边界做归一（而不是各出口逐个 `or []`）：任务对外回复有 7 处直接走
`model_to_dict(task, recurse=False)`，只改 `to_json()` 会漏掉它们，出现
`GET /tasks/<id>.json` 给 `[]`、`update_task` 回执给 `null` 的口径分裂。
"""

from __future__ import annotations

from model.dbModel.base import ResourceIdListField
from model.dbModel.gtAgentTask import GtAgentTask
from model.dbModel.gtAgentTaskEvent import GtAgentTaskEvent
from playhouse.shortcuts import model_to_dict


def _field() -> ResourceIdListField:
    return ResourceIdListField(null=True)


def _task(resource_ids=None) -> GtAgentTask:
    return GtAgentTask(
        id=1,
        team_id=1,
        title="带附件任务",
        description="",
        assignee_id=7,
        creator_id=7,
        resource_ids=resource_ids,
    )


def _event(resource_ids=None) -> GtAgentTaskEvent:
    return GtAgentTaskEvent(
        id=2,
        task_id=1,
        actor_id=7,
        from_status=None,
        to_status=None,
        content="",
        resource_ids=resource_ids,
    )


# ─────────────────────────────────────────────────────────────────────────────
# 1. 读边界
# ─────────────────────────────────────────────────────────────────────────────


def test_python_value_normalizes_null_to_empty_list():
    """`NULL` ⇒ `[]`（`NULL ≡ []`；读模型不区分「没写过」与「空」）。"""
    assert _field().python_value(None) == []


def test_python_value_filters_non_positive_and_non_int_and_dedups():
    """脏数据兜底：非正整数 / 非整数 / 布尔一律丢掉，重复项只留首次出现。"""
    raw = '[3, "5", 0, 3, 7, true, -1, 2.5, [9], 7, 1]'

    assert _field().python_value(raw) == [3, 7, 1]


def test_python_value_non_list_json_returns_empty_list():
    """历史行被塞过对象 / 字符串时按无附件处理（宁可少显示，不把接口打挂）。"""
    assert _field().python_value('{"a": 1}') == []
    assert _field().python_value('"oops"') == []
    assert _field().python_value("not json") == []


def test_python_value_keeps_order():
    assert _field().python_value("[9, 2, 9, 5]") == [9, 2, 5]


# ─────────────────────────────────────────────────────────────────────────────
# 2. 写边界
# ─────────────────────────────────────────────────────────────────────────────


def test_db_value_writes_null_for_none_and_empty_list():
    """无附件一律落 `NULL`（D1）；`[]` 与 `None` 同义，不许在表里留两种空形态。"""
    assert _field().db_value(None) is None
    assert _field().db_value([]) is None


def test_db_value_dumps_non_empty_list_as_json_text():
    assert _field().db_value([3, 7]) == "[3, 7]"


# ─────────────────────────────────────────────────────────────────────────────
# 3. 对外恒为数组（两条出口）
# ─────────────────────────────────────────────────────────────────────────────


def test_task_to_json_and_model_to_dict_both_expose_empty_list():
    for payload in (_task(None).to_json(), model_to_dict(_task(None), recurse=False)):
        assert payload["resource_ids"] == [], payload
    for payload in (_task([3, 7]).to_json(), model_to_dict(_task([3, 7]), recurse=False)):
        assert payload["resource_ids"] == [3, 7], payload


def test_event_exposes_resource_ids_and_serializer_normalizes():
    assert model_to_dict(_event([4]), recurse=False)["resource_ids"] == [4]

    from service import taskService

    payload = taskService._serialize_event(_event(None))
    assert payload["resource_ids"] == []


def test_both_models_declare_the_field_without_json_suffix():
    for model in (GtAgentTask, GtAgentTaskEvent):
        field_names = {field.name for field in model._meta.sorted_fields}
        assert "resource_ids" in field_names, model.__name__
        assert not [name for name in field_names if name.endswith("_json")], model.__name__


# ─────────────────────────────────────────────────────────────────────────────
# 4. 真库往返
# ─────────────────────────────────────────────────────────────────────────────


def test_sqlite_round_trip_keeps_list_and_stores_null_for_empty(tmp_path):
    """写库 → 读回：列表原样回来；无附件在库里就是 NULL 列值。"""
    import sqlite3

    db_path = tmp_path / "roundtrip.db"
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute("CREATE TABLE agent_tasks (id INTEGER PRIMARY KEY, resource_ids TEXT)")
        conn.execute("INSERT INTO agent_tasks (id, resource_ids) VALUES (1, ?)", (_field().db_value([3, 7]),))
        conn.execute("INSERT INTO agent_tasks (id, resource_ids) VALUES (2, ?)", (_field().db_value([]),))
        rows = dict(conn.execute("SELECT id, resource_ids FROM agent_tasks").fetchall())

    assert rows[1] == "[3, 7]"
    assert rows[2] is None, "无附件必须落 NULL（不是 '[]'）"
    assert _field().python_value(rows[1]) == [3, 7]
    assert _field().python_value(rows[2]) == []
