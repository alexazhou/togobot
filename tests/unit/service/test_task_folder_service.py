"""任务目录服务（`taskFolderService` / `taskService.move_task_folder`）的行为判据（#557）。

与 `test_task_service.py` 的做法**不同**：这里不 mock DAL，而是用 `conftest.env` 提供的
**真实临时 sqlite 库**（迁移到最新，含 `0030`）+ 真实 `atomic()` 事务。理由是级联删除与
「子树/任务/节点/事件同生共死」这类判据在 mock 层根本无法证伪 —— 删一半然后回滚的行为，
只有真库能观察到。

覆盖 step3 §4.1 的后端检查清单：

- 深度 ≤ 4、同父不重名、防成环、移动后子树不超深；
- 跨团队越权一律 `folder_not_found`（不泄露别的团队有这条目录）；
- 删除子树：任务 + `agent_task_stages` + `agent_task_events` 全清、外部 `parent_id` 置 NULL、
  同团队其它目录与未归类任务不受影响；
- `move_task_folder` 只改 `folder_id`（状态/节点/事件不动）且广播 `TASK_CHANGED`；
- `create_task` 未传 `folder_id` 时继承父任务目录，显式传则用传入值，跨团队目录被拒。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch

import pytest

from constants import (
    MessageBusTopic,
    StageNodeType,
    StageStatus,
    TaskEventAction,
    TaskPriority,
    TaskStatus,
)
from dal.db import (
    gtAgentTaskEventManager,
    gtAgentTaskManager,
    gtAgentTaskStageManager,
    gtTaskFolderManager,
)
from exception import TogoException
from model.dbModel.gtAgentTask import GtAgentTask
from model.dbModel.gtTaskFolder import GtTaskFolder
from model.dbModel.gtAgentTaskEvent import GtAgentTaskEvent
from model.dbModel.gtAgentTaskStage import GtAgentTaskStage
from service import taskFolderService, taskService

TEAM_ID = 1
OTHER_TEAM_ID = 2


# ---------------------------------------------------------------------------
# 造数
# ---------------------------------------------------------------------------

async def _folder(team_id: int, name: str, parent_id: int | None = None) -> int:
    folder = await gtTaskFolderManager.save_folder(
        GtTaskFolder(team_id=team_id, name=name, parent_id=parent_id),
        force_insert=True,
    )
    return int(folder.id)


async def _task(
    *,
    team_id: int = TEAM_ID,
    title: str,
    folder_id: int | None = None,
    parent_id: int | None = None,
    status: TaskStatus = TaskStatus.IN_PROGRESS,
    actor: int = 7,
) -> GtAgentTask:
    task = GtAgentTask(
        team_id=team_id,
        title=title,
        description="",
        assignee_id=actor,
        creator_id=actor,
        status=status,
        priority=TaskPriority.NORMAL,
        parent_id=parent_id,
        depends_on=[],
        current_stage=0,
        current_owner_id=actor,
        folder_id=folder_id,
    )
    await gtAgentTaskManager.save_task(task, force_insert=True)
    return task


async def _stage(task_id: int, owner_id: int = 7) -> None:
    await GtAgentTaskStage.aio_create(
        task_id=task_id,
        stage_index=0,
        node_type=StageNodeType.EXECUTION,
        name="",
        owner_id=owner_id,
        stage_status=StageStatus.ACTIVE,
    )


async def _event(task_id: int, actor_id: int = 7) -> None:
    await gtAgentTaskEventManager.append_event(
        task_id, actor_id, from_status=None, to_status=TaskStatus.IN_PROGRESS,
        content="", action_type=TaskEventAction.CREATED, from_stage=None, to_stage=0,
    )


@pytest.fixture
async def tree(env):
    """一棵覆盖全部判据的树：

    ```
    A ─┬─ A1 ── A1a          （3 层）
    B                         （根级，另一棵）
    A_other（team 2）
    ```
    任务：tA(A) ← tA1(A1, parent=tA)；tA1a(A1a)；tB(B)；tNone(未归类)；
    tChild(未归类, parent=tA1，**外部子任务**，删除后应 parent_id=NULL)；tOther(team2, A_other)
    """
    ids = SimpleNamespace()
    ids.A = await _folder(TEAM_ID, "A")
    ids.A1 = await _folder(TEAM_ID, "A1", parent_id=ids.A)
    ids.A1a = await _folder(TEAM_ID, "A1a", parent_id=ids.A1)
    ids.B = await _folder(TEAM_ID, "B")
    ids.A_other = await _folder(OTHER_TEAM_ID, "A_other")

    ids.tA = await _task(title="tA", folder_id=ids.A)
    ids.tA1 = await _task(title="tA1", folder_id=ids.A1, parent_id=ids.tA.id)
    ids.tA1a = await _task(title="tA1a", folder_id=ids.A1a)
    ids.tB = await _task(title="tB", folder_id=ids.B)
    ids.tNone = await _task(title="tNone")
    ids.tChild = await _task(title="tChild", parent_id=ids.tA1.id)
    ids.tOther = await _task(team_id=OTHER_TEAM_ID, title="tOther", folder_id=ids.A_other)

    for task in (ids.tA, ids.tA1, ids.tA1a, ids.tB, ids.tNone, ids.tChild, ids.tOther):
        await _stage(task.id)
        await _event(task.id)

    yield ids


# ---------------------------------------------------------------------------
# 一、查询
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_list_folders_returns_flat_list_sorted_by_id(tree):
    result = await taskFolderService.list_folders(TEAM_ID)

    keys = [f["id"] for f in result["folders"]]
    assert keys == sorted(keys), "平铺返回必须按 id 升序（前端构树依赖稳定顺序）"
    assert result["count"] == 4, "只返回本团队的 4 个目录（别的团队的不能混进来）"
    assert {f["name"] for f in result["folders"]} == {"A", "A1", "A1a", "B"}


# ---------------------------------------------------------------------------
# 二、创建：深度 / 重名
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_create_folder_at_max_depth_is_allowed(env):
    """第 4 层可以建（边界值必须能过，否则「最多 4 层」变成实际只能 3 层）。"""
    f1 = await _folder(TEAM_ID, "L1")
    f2 = await _folder(TEAM_ID, "L2", parent_id=f1)
    f3 = await _folder(TEAM_ID, "L3", parent_id=f2)

    created = await taskFolderService.create_folder(TEAM_ID, "L4", parent_id=f3)

    assert created["folder"]["parent_id"] == f3
    assert created["success"] is True


@pytest.mark.asyncio
async def test_create_folder_beyond_max_depth_is_rejected(env):
    f1 = await _folder(TEAM_ID, "L1")
    f2 = await _folder(TEAM_ID, "L2", parent_id=f1)
    f3 = await _folder(TEAM_ID, "L3", parent_id=f2)
    f4 = await _folder(TEAM_ID, "L4", parent_id=f3)

    with pytest.raises(TogoException) as exc:
        await taskFolderService.create_folder(TEAM_ID, "L5", parent_id=f4)

    assert exc.value.error_code == "folder_depth_exceeded"
    assert len(await gtTaskFolderManager.list_folders_by_team(TEAM_ID)) == 4, "被拒后不得落库"


@pytest.mark.asyncio
async def test_same_name_under_same_parent_is_rejected(tree):
    with pytest.raises(TogoException) as exc:
        await taskFolderService.create_folder(TEAM_ID, "A1", parent_id=tree.A)
    assert exc.value.error_code == "folder_name_conflict"


@pytest.mark.asyncio
async def test_same_name_under_different_parents_is_allowed(tree):
    """不同父目录下允许同名（文件系统直觉），且首尾空白要被归一。"""
    created = await taskFolderService.create_folder(TEAM_ID, "  A1  ", parent_id=tree.B)

    assert created["folder"]["name"] == "A1"
    assert created["folder"]["parent_id"] == tree.B


@pytest.mark.asyncio
async def test_empty_name_is_rejected(tree):
    with pytest.raises(TogoException) as exc:
        await taskFolderService.create_folder(TEAM_ID, "   ", parent_id=None)
    assert exc.value.error_code == "folder_name_empty"


@pytest.mark.asyncio
async def test_modify_folder_rejects_non_string_name(tree):
    """改名传 `null`：按空名拒绝，**不做 `str()` 兜底**。

    若不拒绝，`str(None)` 会得到 `"None"` 这个「看起来正常」的名字落库 —— 前端
    `modify.json` 的 body 是 `{name?, parent_id?}`，漏传字段与显式 `null` 在 JSON 里
    无法区分，兜底只会把「少给」静默变成「改名叫 None」。
    """
    with pytest.raises(TogoException) as exc:
        await taskFolderService.modify_folder(TEAM_ID, tree.A, name=None)

    assert exc.value.error_code == "folder_name_empty"
    folders = await taskFolderService.list_folders(TEAM_ID)
    names = {folder["id"]: folder["name"] for folder in folders["folders"]}
    assert names[tree.A] == "A", "拒绝后不得留下任何改名痕迹（尤其是不能变成 \"None\"）"


@pytest.mark.asyncio
async def test_create_under_foreign_team_parent_is_rejected(tree):
    """父目录属于别的团队：按「父目录不存在」处理（不泄露存在性）。"""
    with pytest.raises(TogoException) as exc:
        await taskFolderService.create_folder(TEAM_ID, "X", parent_id=tree.A_other)
    assert exc.value.error_code == "folder_parent_not_found"


# ---------------------------------------------------------------------------
# 三、移动：防成环 / 移动后超深 / 跨团队
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_move_into_self_is_rejected(tree):
    with pytest.raises(TogoException) as exc:
        await taskFolderService.modify_folder(TEAM_ID, tree.A, parent_id=tree.A)
    assert exc.value.error_code == "folder_cycle"


@pytest.mark.asyncio
async def test_move_into_own_descendant_is_rejected(tree):
    with pytest.raises(TogoException) as exc:
        await taskFolderService.modify_folder(TEAM_ID, tree.A, parent_id=tree.A1a)
    assert exc.value.error_code == "folder_cycle"


@pytest.mark.asyncio
async def test_move_that_exceeds_max_depth_is_rejected(env):
    """A 有 4 层高（A/A1/A1a/A1a1），移到第 3 层的 C2 下会变成 6 层 ⇒ 必须拦。"""
    a = await _folder(TEAM_ID, "A")
    a1 = await _folder(TEAM_ID, "A1", parent_id=a)
    a1a = await _folder(TEAM_ID, "A1a", parent_id=a1)
    await _folder(TEAM_ID, "A1a1", parent_id=a1a)
    c = await _folder(TEAM_ID, "C")
    c1 = await _folder(TEAM_ID, "C1", parent_id=c)
    c2 = await _folder(TEAM_ID, "C2", parent_id=c1)

    with pytest.raises(TogoException) as exc:
        await taskFolderService.modify_folder(TEAM_ID, a, parent_id=c2)

    assert exc.value.error_code == "folder_depth_exceeded"
    assert (await gtTaskFolderManager.get_folder(a)).parent_id is None, "被拒后位置不变"


@pytest.mark.asyncio
async def test_move_to_root_and_rename_in_one_call(tree):
    """`parent_id=None` 明确表示「移到根级」，与「字段没传」区分开；同一次调用可改名。"""
    updated = await taskFolderService.modify_folder(
        TEAM_ID, tree.A1, parent_id=None, name="A1-renamed"
    )

    assert updated["folder"]["parent_id"] is None
    assert updated["folder"]["name"] == "A1-renamed"


@pytest.mark.asyncio
async def test_rename_to_sibling_name_is_rejected(tree):
    """根级已有 B，把 A1 移到根级并改名成 B ⇒ 同父重名必须拦（改名与移动一起判）。"""
    with pytest.raises(TogoException) as exc:
        await taskFolderService.modify_folder(TEAM_ID, tree.A1, parent_id=None, name="B")
    assert exc.value.error_code == "folder_name_conflict"

    unchanged = await gtTaskFolderManager.get_folder(tree.A1)
    assert unchanged.name == "A1" and unchanged.parent_id == tree.A, "被拒后名称与位置都不变"


@pytest.mark.asyncio
async def test_modify_with_non_integer_parent_is_rejected(tree):
    """契约是 `int | null`：字符串不宽容转换（否则 `"abc"` 会在 int() 处炸成 500 或被静默错归）。"""
    with pytest.raises(TogoException) as exc:
        await taskFolderService.modify_folder(TEAM_ID, tree.A1, parent_id="abc")

    assert exc.value.error_code == "invalid_folder_id"
    unchanged = await gtTaskFolderManager.get_folder(tree.A1)
    assert unchanged.parent_id == tree.A, "被拒后位置不变"


@pytest.mark.asyncio
async def test_no_field_modify_is_noop_and_does_not_publish(tree):
    with patch("service.messageBus.publish") as publish:
        result = await taskFolderService.modify_folder(
            TEAM_ID, tree.A, name=taskFolderService.UNSET
        )

    assert result["success"] is True
    publish.assert_not_called()


@pytest.mark.asyncio
async def test_cross_team_folder_access_is_not_found(tree):
    """跨团队访问一律 `folder_not_found`：不能通过错误码差异探测别的团队有哪些目录。"""
    with pytest.raises(TogoException) as exc_modify:
        await taskFolderService.modify_folder(TEAM_ID, tree.A_other, name="hijack")
    assert exc_modify.value.error_code == "folder_not_found"

    with pytest.raises(TogoException) as exc_delete:
        await taskFolderService.delete_folder(TEAM_ID, tree.A_other)
    assert exc_delete.value.error_code == "folder_not_found"


# ---------------------------------------------------------------------------
# 四、级联删除（核心）
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_delete_folder_cascades_subtree_tasks_stages_events(tree):
    result = await taskFolderService.delete_folder(TEAM_ID, tree.A)

    assert result["deleted_folder_ids"] == sorted([tree.A, tree.A1, tree.A1a])
    assert result["deleted_task_ids"] == sorted([tree.tA.id, tree.tA1.id, tree.tA1a.id])
    assert result["deleted_folder_count"] == 3
    assert result["deleted_task_count"] == 3

    # 目录：子树全清，B 与别的团队的目录不受影响
    remaining_folders = {f.id for f in await gtTaskFolderManager.list_folders_by_team(TEAM_ID)}
    assert remaining_folders == {tree.B}
    assert await gtTaskFolderManager.get_folder(tree.A_other) is not None

    # 任务：被删任务的 stages/events 一条不留
    remaining_tasks = {t.id for t in await gtAgentTaskManager.list_tasks(TEAM_ID, limit=100)}
    assert remaining_tasks == {tree.tB.id, tree.tNone.id, tree.tChild.id}
    for task_id in result["deleted_task_ids"]:
        assert await gtAgentTaskManager.get_task(task_id) is None
        assert await gtAgentTaskStageManager.get_stages_by_task(task_id) == []
        assert await gtAgentTaskEventManager.count_events(task_id) == 0

    # 外部子任务解挂，但**不删**
    detached = await gtAgentTaskManager.get_task(tree.tChild.id)
    assert detached is not None and detached.parent_id is None

    # 未受影响的任务：节点与事件都还在
    assert len(await gtAgentTaskStageManager.get_stages_by_task(tree.tB.id)) == 1
    assert await gtAgentTaskEventManager.count_events(tree.tB.id) == 1


@pytest.mark.asyncio
async def test_delete_leaf_folder_keeps_siblings_and_unclassified_tasks(tree):
    result = await taskFolderService.delete_folder(TEAM_ID, tree.B)

    assert result["deleted_folder_ids"] == [tree.B]
    assert result["deleted_task_ids"] == [tree.tB.id]
    assert await gtAgentTaskManager.get_task(tree.tNone.id) is not None
    assert await gtAgentTaskManager.get_task(tree.tA.id) is not None


@pytest.mark.asyncio
async def test_delete_publishes_single_folder_changed_event_with_ids(tree):
    with patch("service.messageBus.publish") as publish:
        await taskFolderService.delete_folder(TEAM_ID, tree.A)

    folder_calls = [
        call for call in publish.call_args_list
        if call.args and call.args[0] == MessageBusTopic.TASK_FOLDER_CHANGED
    ]
    assert len(folder_calls) == 1
    payload = folder_calls[0].kwargs
    assert payload["action"] == "deleted"
    assert payload["team_id"] == TEAM_ID
    assert payload["deleted_folder_ids"] == sorted([tree.A, tree.A1, tree.A1a])
    assert payload["deleted_task_ids"] == sorted([tree.tA.id, tree.tA1.id, tree.tA1a.id])
    assert payload["folder"] is None


@pytest.mark.asyncio
async def test_delete_rolls_back_everything_when_task_delete_fails(tree):
    """中途失败必须整体回滚：不许留「任务删了、目录还在」或「目录删了、任务还在」。"""
    before_folders = {f.id for f in await gtTaskFolderManager.list_folders_by_team(TEAM_ID)}
    before_tasks = {t.id for t in await gtAgentTaskManager.list_tasks(TEAM_ID, limit=100)}

    with patch(
        "service.taskFolderService.gtTaskFolderManager.delete_folders_by_ids",
        side_effect=RuntimeError("boom"),
    ):
        with pytest.raises(RuntimeError):
            await taskFolderService.delete_folder(TEAM_ID, tree.A)

    assert {f.id for f in await gtTaskFolderManager.list_folders_by_team(TEAM_ID)} == before_folders
    assert {t.id for t in await gtAgentTaskManager.list_tasks(TEAM_ID, limit=100)} == before_tasks
    # 节点/事件也要回到原样
    assert len(await gtAgentTaskStageManager.get_stages_by_task(tree.tA1.id)) == 1
    assert await gtAgentTaskEventManager.count_events(tree.tA1.id) == 1


# ---------------------------------------------------------------------------
# 五、任务改目录：只动 folder_id
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_move_task_folder_only_touches_folder_id(tree):
    before_stages = await gtAgentTaskStageManager.get_stages_by_task(tree.tB.id)
    before_events = await gtAgentTaskEventManager.count_events(tree.tB.id)
    before_status = tree.tB.status

    with patch("service.messageBus.publish") as publish:
        result = await taskService.move_task_folder(TEAM_ID, tree.tB.id, tree.A1)

    assert result["success"] is True
    assert result["task"]["folder_id"] == tree.A1

    refreshed = await gtAgentTaskManager.get_task(tree.tB.id)
    assert refreshed.folder_id == tree.A1
    assert refreshed.status == before_status, "改目录不得碰状态机"
    assert refreshed.current_stage == 0 and refreshed.current_owner_id == 7
    after_stages = await gtAgentTaskStageManager.get_stages_by_task(tree.tB.id)
    assert [(s.stage_index, s.owner_id, s.stage_status) for s in after_stages] == [
        (s.stage_index, s.owner_id, s.stage_status) for s in before_stages
    ]
    assert await gtAgentTaskEventManager.count_events(tree.tB.id) == before_events, "不得写时间线"

    changed = [
        call for call in publish.call_args_list
        if call.args and call.args[0] == MessageBusTopic.TASK_CHANGED
    ]
    assert len(changed) == 1, "必须发且只发一条 TASK_CHANGED"
    assert changed[0].kwargs["old_status"] == before_status.value


@pytest.mark.asyncio
async def test_move_task_to_unclassified_sets_null(tree):
    result = await taskService.move_task_folder(TEAM_ID, tree.tA.id, None)

    assert result["task"]["folder_id"] is None
    assert (await gtAgentTaskManager.get_task(tree.tA.id)).folder_id is None


@pytest.mark.asyncio
async def test_move_task_to_same_folder_is_idempotent_without_publish(tree):
    with patch("service.messageBus.publish") as publish:
        result = await taskService.move_task_folder(TEAM_ID, tree.tA.id, tree.A)

    assert result["task"]["folder_id"] == tree.A
    publish.assert_not_called()


@pytest.mark.asyncio
async def test_move_task_to_foreign_team_folder_is_rejected(tree):
    with pytest.raises(TogoException) as exc:
        await taskService.move_task_folder(TEAM_ID, tree.tA.id, tree.A_other)
    assert exc.value.error_code == "folder_team_mismatch"


@pytest.mark.asyncio
async def test_move_foreign_team_task_is_not_found(tree):
    with pytest.raises(TogoException) as exc:
        await taskService.move_task_folder(TEAM_ID, tree.tOther.id, tree.A)
    assert exc.value.error_code == "task_not_found"


# ---------------------------------------------------------------------------
# 六、create_task 的目录归属与继承
# ---------------------------------------------------------------------------

@pytest.fixture
def create_task_guards(monkeypatch):
    """把 create_task 的权限/链校验放行（这里只测目录归属，不重复测既有校验）。"""
    from service import deptService

    async def _no_subordinates(*_args, **_kwargs):
        return []

    async def _no_stage_owner_error(*_args, **_kwargs):
        return None

    monkeypatch.setattr(deptService, "get_sub_agent_ids", _no_subordinates)
    monkeypatch.setattr(taskService, "_validate_stage_owners", _no_stage_owner_error)


@pytest.mark.asyncio
async def test_child_task_inherits_parent_folder(tree, create_task_guards):
    result = await taskService.create_task(
        team_id=TEAM_ID,
        creator_id=7,
        title="子任务继承目录",
        stages=[7],
        parent_id=tree.tA1.id,
    )

    assert result["success"] is True
    created = await gtAgentTaskManager.get_task(result["task_id"])
    assert created.folder_id == tree.A1, "未传 folder_id ⇒ 继承父任务目录"


@pytest.mark.asyncio
async def test_explicit_folder_overrides_inheritance(tree, create_task_guards):
    result = await taskService.create_task(
        team_id=TEAM_ID,
        creator_id=7,
        title="显式指定目录",
        stages=[7],
        parent_id=tree.tA1.id,
        folder_id=tree.B,
    )

    created = await gtAgentTaskManager.get_task(result["task_id"])
    assert created.folder_id == tree.B


@pytest.mark.asyncio
async def test_task_without_parent_and_folder_stays_unclassified(env, create_task_guards):
    result = await taskService.create_task(
        team_id=TEAM_ID, creator_id=7, title="无目录", stages=[7]
    )

    created = await gtAgentTaskManager.get_task(result["task_id"])
    assert created.folder_id is None


@pytest.mark.asyncio
async def test_create_task_with_foreign_team_folder_is_rejected(tree, create_task_guards):
    result = await taskService.create_task(
        team_id=TEAM_ID,
        creator_id=7,
        title="跨团队目录",
        stages=[7],
        folder_id=tree.A_other,
    )

    assert result["success"] is False
    assert result["error_code"] == "permission_denied"


@pytest.mark.asyncio
async def test_create_task_with_missing_folder_is_rejected(tree, create_task_guards):
    result = await taskService.create_task(
        team_id=TEAM_ID, creator_id=7, title="目录不存在", stages=[7], folder_id=999999
    )

    assert result["success"] is False
    assert "不存在" in result["message"]


# ---------------------------------------------------------------------------
# 六、目录计数（只读契约增量：GET /teams/<id>/task_folders/counts.json）
#
# 判据都不看实现：只调 `count_by_folder` 比对数字。三条硬约束各钉一条：
# 只读（不发 WS）、全量口径（不受 limit / include_closed 影响）、team 隔离。
# ---------------------------------------------------------------------------

async def _root_folder_ids(team_id: int) -> set[int]:
    """根级目录 ID 集合（子树聚合**不能直接相加**：A 已经含了 A1/A1a 的数）。"""
    folders = await taskFolderService.list_folders(team_id)
    return {f["id"] for f in folders["folders"] if f["parent_id"] is None}


def _total(row: dict) -> int:
    return sum(row["status_counts"].values())


def _active(row: dict) -> int:
    return sum(cnt for status, cnt in row["status_counts"].items() if status not in {"DONE", "CANCELLED"})


@pytest.mark.asyncio
async def test_count_by_folder_aggregates_subtree(tree):
    """每个目录的数是**子树聚合**（该目录 + 全部后代），`folder_id=None` 表示无目录任务。"""
    result = await taskFolderService.count_by_folder(TEAM_ID)
    by_id = {row["folder_id"]: row for row in result["folders"]}

    assert set(by_id) == {None, tree.A, tree.A1, tree.A1a, tree.B}, "空目录与无目录项都要出现，不能漏项"
    assert _total(by_id[tree.A]) == 3      # tA + tA1 + tA1a（后两条在子目录里）
    assert _total(by_id[tree.A1]) == 2     # tA1 + tA1a
    assert _total(by_id[tree.A1a]) == 1
    assert _total(by_id[tree.B]) == 1
    assert _total(by_id[None]) == 2        # tNone + tChild
    # 守恒：**根级目录**的子树数 + 无目录 = 本团队全部任务（6 条），一条都不能在统计里消失。
    roots = await _root_folder_ids(TEAM_ID)
    assert (
        sum(_total(row) for row in result["folders"] if row["folder_id"] in roots)
        + _total(by_id[None])
        == 6
    )


@pytest.mark.asyncio
async def test_count_by_folder_separates_terminal_from_active(tree):
    """`status_counts` 分状态给出，终态与活跃可据此精确区分，两者都要子树聚合。"""
    await _task(title="已完结", folder_id=tree.A1a, status=TaskStatus.DONE)
    await _task(title="已取消", folder_id=tree.B, status=TaskStatus.CANCELLED)

    result = await taskFolderService.count_by_folder(TEAM_ID)
    by_id = {row["folder_id"]: row for row in result["folders"]}

    assert _total(by_id[tree.A]) == 4, "A 子树含 A1a 里那条 DONE"
    assert _active(by_id[tree.A]) == 3, "终态不进活跃数"
    assert _total(by_id[tree.A1a]) == 2
    assert _active(by_id[tree.A1a]) == 1
    assert _total(by_id[tree.B]) == 2
    assert _active(by_id[tree.B]) == 1
    assert by_id[tree.B]["status_counts"].get("CANCELLED") == 1


@pytest.mark.asyncio
async def test_count_by_folder_is_not_affected_by_list_limit(tree):
    """**全量口径**：`list_tasks` 只取 1 条时，计数仍然是全量 —— 这正是加这个接口的理由。"""
    await _task(title="已完结", folder_id=tree.A, status=TaskStatus.DONE)

    page = await gtAgentTaskManager.list_tasks(TEAM_ID, limit=1)
    assert len(page) == 1, "前置条件：分页接口确实只回 1 条（否则本判据测不到东西）"

    result = await taskFolderService.count_by_folder(TEAM_ID)
    by_id = {row["folder_id"]: row for row in result["folders"]}
    assert _total(by_id[tree.A]) == 4, "A 子树全量 4 条（tA + tA1 + tA1a + DONE），不受 limit=1 影响"


@pytest.mark.asyncio
async def test_count_by_folder_counts_dirty_folder_id_as_unfiled(tree):
    """`folder_id` 指向不存在目录（脏数据）的任务按 `folder_id=None` 算，不许在任何格子里消失。"""
    await _task(title="孤儿", folder_id=999999)

    result = await taskFolderService.count_by_folder(TEAM_ID)
    by_id = {row["folder_id"]: row for row in result["folders"]}

    assert _total(by_id[None]) == 3, "tNone + tChild + 孤儿"
    roots = await _root_folder_ids(TEAM_ID)
    assert (
        sum(_total(row) for row in result["folders"] if row["folder_id"] in roots)
        + _total(by_id[None])
        == 7
    )


@pytest.mark.asyncio
async def test_count_by_folder_is_team_isolated(tree):
    """别的团队的目录与其任务一律不出现在本团队的计数里。"""
    result = await taskFolderService.count_by_folder(OTHER_TEAM_ID)
    by_id = {row["folder_id"]: row for row in result["folders"]}

    assert [row["folder_id"] for row in result["folders"]] == [None, tree.A_other]
    assert _total(by_id[tree.A_other]) == 1
    assert _total(by_id[None]) == 0
    assert all(row["folder_id"] != tree.A_other for row in
               (await taskFolderService.count_by_folder(TEAM_ID))["folders"])


@pytest.mark.asyncio
async def test_count_by_folder_publishes_no_events(tree):
    """**只读**：不写状态、不产生任何 WS 事件（小马哥的硬约束①）。"""
    with patch("service.messageBus.publish") as publish:
        await taskFolderService.count_by_folder(TEAM_ID)

    assert publish.call_count == 0, "计数接口不得发任何事件（含 task_folder_changed / task_changed）"


@pytest.mark.asyncio
async def test_count_by_folder_without_folders_returns_empty_list(env):
    """一条目录都没有时：只返回 `folder_id=None` 的空统计项（不报错、不返回 None）。"""
    result = await taskFolderService.count_by_folder(TEAM_ID)

    assert result == {
        "folders": [{"folder_id": None, "status_counts": {}}],
    }


@pytest.mark.asyncio
async def test_count_by_folder_counts_beyond_tasks_page_limit(tree):
    """>500 条时计数仍是**全量**：这正是加这个接口的理由（团队 2 现实是 531 条 / DONE 491）。

    判据用真分页对照：`taskService.list_tasks(limit=500)` 只回 500 条（前端拿到的是这一页），
    而 counts 接口对同一批数据仍报全量 —— 两者必须能同时成立，否则「删除确认框数字偏小」
    这个危险方向就没被堵住。
    """
    bulk = 501
    for index in range(bulk):
        await _task(title=f"批量-{index:03d}", folder_id=tree.B, status=TaskStatus.DONE)

    page = await taskService.list_tasks(TEAM_ID, limit=500)
    assert len(page["tasks"]) == 500, "前置条件：分页接口在 limit=500 下确实只回 500 条"
    # 团队 1 原有 6 条（树 fixture）+ 501 条批量 = 507；分页只回 500
    assert page["total"] == 6 + bulk, "前置条件：库里确实是 507 条（分页只回其中 500）"

    result = await taskFolderService.count_by_folder(TEAM_ID)
    by_id = {row["folder_id"]: row for row in result["folders"]}
    assert _total(by_id[tree.B]) == 1 + bulk, "B 目录必须报 502（全量），不能跟分页一起被截到 500"
    assert _active(by_id[tree.B]) == 1, "501 条都是 DONE ⇒ 只有 tB 算活跃"
