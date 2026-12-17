"""任务目录树与目录级联删除（#557）。

设计依据：`docs/design/2026-12-13-task-kanban-view/step2_technical.md` §3.1。

**职责边界**：本模块只做目录本身的业务规则，不碰任务状态机。目录是任务的**组织维度**，
与 `agent_task_stages` 的棒次流转完全正交 —— 改目录不改状态、不写任务事件时间线。

四条约束都在这里判（DAL 只取存删）：

1. **团队隔离**：所有入口的第一件事是「目录属于这个 team 吗」，跨团队一律 `folder_team_mismatch`；
2. **最大深度 4 层**（根级记第 1 层）：创建时看父深度 + 1，移动时看「新父深度 + 自身子树高度」；
3. **同父不重名**：只比同一 `parent_id` 下的名称（不同父目录允许同名，与文件系统直觉一致）；
4. **防成环**：不允许移入自身或自身后代 —— 用「自身子树 ID 集合」判定，而不是逐层上溯，
   因为上溯在脏数据（已是环）上会死循环。

**级联删除**（step2 §3.1）：删除目录 = 永久删除该目录及其全部子目录下的任务。四张表的写
必须在**同一事务**内（`model.dbModel.base.atomic()`），否则失败会留下「任务删了、事件还在」
或者「目录删了、任务还挂在空 folder_id 上」的半截状态。事务提交后才广播 WS 事件 ——
回滚时不该有推送。
"""

from __future__ import annotations

import logging
from typing import Optional

from constants import TaskStatus
from exception import TogoException

from dal.db import (
    gtAgentTaskEventManager,
    gtAgentTaskManager,
    gtAgentTaskStageManager,
    gtTaskFolderManager,
)
from model.dbModel.base import atomic
from model.dbModel.gtTaskFolder import GtTaskFolder

logger = logging.getLogger(__name__)

#: 目录最大嵌套层数（根级目录记为第 1 层）。产品线：左栏窄，再深缩进就不可读了。
MAX_FOLDER_DEPTH = 4

#: 「未传该字段」哨兵：`modify` 用 `None` 表示「不改」，用 `NULL` 表示「移到根级」，
#: 两者必须区分开 —— 所以不能用 `None` 兼任哨兵。
UNSET: object = object()


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------

def _folder_payload(folder: GtTaskFolder) -> dict:
    """目录的对外形态（`to_json()` 原样；`created_at` / `updated_at` 由 `json_dump` 格式化）。"""
    return folder.to_json()


async def _load_tree(team_id: int) -> dict[int, GtTaskFolder]:
    """取该团队全部目录并按 id 建索引（一次查询，供深度/成环/重名判定共用）。"""
    folders = await gtTaskFolderManager.list_folders_by_team(team_id)
    return {int(f.id): f for f in folders}


def _require_folder(tree: dict[int, GtTaskFolder], folder_id: int, *, team_id: int) -> GtTaskFolder:
    folder = tree.get(int(folder_id))
    if folder is None or int(folder.team_id) != int(team_id):
        # 跨团队与不存在给同一个错误码：不向调用方泄露「别的团队有这条目录」。
        raise TogoException(
            f"任务目录 ID '{folder_id}' 不存在", error_code="folder_not_found"
        )
    return folder


def _depth_of(folder: GtTaskFolder, tree: dict[int, GtTaskFolder]) -> int:
    """目录深度（根级 = 1）。父链断掉（脏数据）时按已走到的层数返回，不死循环。"""
    depth = 1
    seen: set[int] = {int(folder.id)}
    parent_id = folder.parent_id
    while parent_id is not None:
        parent = tree.get(int(parent_id))
        if parent is None or int(parent.id) in seen:
            break
        seen.add(int(parent.id))
        depth += 1
        parent_id = parent.parent_id
    return depth


def _subtree_ids(root_id: int, tree: dict[int, GtTaskFolder]) -> set[int]:
    """自身 + 全部后代的 ID 集合（按 parent_id 建邻接表，BFS 一遍，O(n)）。"""
    children: dict[int, list[int]] = {}
    for folder in tree.values():
        if folder.parent_id is not None:
            children.setdefault(int(folder.parent_id), []).append(int(folder.id))

    result: set[int] = set()
    queue = [int(root_id)]
    while queue:
        current = queue.pop()
        if current in result:
            continue  # 脏数据成环时防死循环
        result.add(current)
        queue.extend(children.get(current, []))
    return result


def _subtree_height(root_id: int, tree: dict[int, GtTaskFolder]) -> int:
    """以该目录为根的子树高度（只有自己是 1 层）。"""
    children: dict[int, list[int]] = {}
    for folder in tree.values():
        if folder.parent_id is not None:
            children.setdefault(int(folder.parent_id), []).append(int(folder.id))

    def height(node: int, seen: frozenset[int]) -> int:
        if node in seen:
            return 1
        kids = children.get(node, [])
        if not kids:
            return 1
        return 1 + max(height(kid, seen | {node}) for kid in kids)

    return height(int(root_id), frozenset())


def _normalize_name(raw: object) -> str:
    """名称归一：去首尾空白。空名 / 非字符串一律拒绝。

    非字符串（典型：JSON 里传了 `null`）**不做 `str()` 兜底** —— `str(None)` 会变成
    `"None"` 这种真名字落库，比直接报错难查得多。
    """
    name = raw.strip() if isinstance(raw, str) else ""
    if not name:
        raise TogoException("目录名称不能为空", error_code="folder_name_empty")
    return name


def _ensure_name_free(
    tree: dict[int, GtTaskFolder],
    *,
    team_id: int,
    parent_id: Optional[int],
    name: str,
    exclude_id: Optional[int] = None,
) -> None:
    """同一父目录下不允许重名（大小写敏感、精确比较，与 SQLite TEXT 默认比较一致）。"""
    for folder in tree.values():
        if int(folder.team_id) != int(team_id):
            continue
        if int(folder.id) == (exclude_id or 0):
            continue
        folder_parent = int(folder.parent_id) if folder.parent_id is not None else None
        target_parent = int(parent_id) if parent_id is not None else None
        if folder_parent == target_parent and (folder.name or "").strip() == name:
            raise TogoException(
                f"同级目录下已存在同名目录 '{name}'", error_code="folder_name_conflict"
            )


def _require_parent(
    tree: dict[int, GtTaskFolder], parent_id: Optional[int], *, team_id: int
) -> Optional[GtTaskFolder]:
    if parent_id is None:
        return None
    if int(parent_id) not in tree or int(tree[int(parent_id)].team_id) != int(team_id):
        raise TogoException(
            f"父目录 ID '{parent_id}' 不存在", error_code="folder_parent_not_found"
        )
    return tree[int(parent_id)]


def _publish_folder_changed(
    team_id: int,
    action: str,
    *,
    folder: Optional[GtTaskFolder] = None,
    deleted_folder_ids: Optional[list[int]] = None,
    deleted_task_ids: Optional[list[int]] = None,
) -> None:
    """广播目录树变动（**必须在事务之外调用**）。

    载荷形态见 step2 §3.3：`created` / `updated` 带 `folder`；`deleted` 带两组 ID 列表，
    前端据此直接清理本地缓存（不必重新拉一遍树）。
    """
    from constants import MessageBusTopic
    from service import messageBus

    messageBus.publish(
        MessageBusTopic.TASK_FOLDER_CHANGED,
        team_id=int(team_id),
        action=action,
        folder=_folder_payload(folder) if folder is not None else None,
        deleted_folder_ids=list(deleted_folder_ids or []),
        deleted_task_ids=list(deleted_task_ids or []),
    )


# ---------------------------------------------------------------------------
# 查询
# ---------------------------------------------------------------------------

async def list_folders(team_id: int) -> dict:
    """某团队的全部目录（平铺、`id ASC`）。构树由前端纯函数做。"""
    folders = await gtTaskFolderManager.list_folders_by_team(team_id)
    return {"folders": [_folder_payload(f) for f in folders], "count": len(folders)}


# ---------------------------------------------------------------------------
# 创建 / 修改
# ---------------------------------------------------------------------------

async def create_folder(team_id: int, name: str, parent_id: Optional[int] = None) -> dict:
    """新建目录。深度超限 / 同父重名 / 父目录不存在都在这里拦住。"""
    folder_name = _normalize_name(name)
    tree = await _load_tree(team_id)
    parent = _require_parent(tree, parent_id, team_id=team_id)

    depth = 1 if parent is None else _depth_of(parent, tree) + 1
    if depth > MAX_FOLDER_DEPTH:
        raise TogoException(
            f"目录层级超过上限：最多 {MAX_FOLDER_DEPTH} 层（当前会变成第 {depth} 层）",
            error_code="folder_depth_exceeded",
        )
    _ensure_name_free(tree, team_id=team_id, parent_id=parent_id, name=folder_name)

    folder = GtTaskFolder(
        team_id=int(team_id),
        name=folder_name,
        parent_id=int(parent_id) if parent_id is not None else None,
    )
    await gtTaskFolderManager.save_folder(folder, force_insert=True)
    logger.info(
        f"任务目录创建：team_id={team_id}, folder_id={folder.id}, name={folder_name!r}, "
        f"parent_id={parent_id}, depth={depth}"
    )
    _publish_folder_changed(team_id, "created", folder=folder)
    return {"success": True, "folder": _folder_payload(folder)}


async def modify_folder(
    team_id: int,
    folder_id: int,
    *,
    name: object = UNSET,
    parent_id: object = UNSET,
) -> dict:
    """重命名 / 移动目录（两个字段可只改一个）。

    `name=UNSET` 表示不改名；`parent_id=UNSET` 表示不移动，`parent_id=None` 表示**移到根级**。
    移动时同时校验：目标父目录同团队、不是自身或自身后代、移动后子树不超深、新父下不重名。
    """
    tree = await _load_tree(team_id)
    folder = _require_folder(tree, folder_id, team_id=team_id)
    only: list = []

    if name is not UNSET:
        folder_name = _normalize_name(name)
        target_parent = folder.parent_id
        _ensure_name_free(
            tree,
            team_id=team_id,
            parent_id=target_parent,
            name=folder_name,
            exclude_id=int(folder.id),
        )
        folder.name = folder_name
        only.append(GtTaskFolder.name)

    if parent_id is not UNSET:
        if parent_id is None:
            new_parent_id: Optional[int] = None
        elif isinstance(parent_id, int) and not isinstance(parent_id, bool):
            new_parent_id = int(parent_id)
        else:
            # 契约是 `int | null`：字符串/布尔一律拒绝，不做「看起来像数字就转」的宽容，
            # 否则前端传 "abc" 会被静默当成别的目录（或在 int() 处炸成 500）。
            raise TogoException(
                f"非法的父目录 ID：{parent_id!r}", error_code="invalid_folder_id"
            )
        _require_parent(tree, new_parent_id, team_id=team_id)
        if new_parent_id is not None:
            if new_parent_id == int(folder.id):
                raise TogoException("不能把目录移动到自身", error_code="folder_cycle")
            if new_parent_id in _subtree_ids(int(folder.id), tree):
                raise TogoException(
                    "不能把目录移动到它自己的子目录下", error_code="folder_cycle"
                )
            new_parent = tree[new_parent_id]
            depth_after = _depth_of(new_parent, tree) + _subtree_height(int(folder.id), tree)
            if depth_after > MAX_FOLDER_DEPTH:
                raise TogoException(
                    f"移动后目录层级超过上限：最多 {MAX_FOLDER_DEPTH} 层"
                    f"（当前会变成第 {depth_after} 层）",
                    error_code="folder_depth_exceeded",
                )
        # 重名判定必须放在「目标父目录」下算：移动到根级时父为 None。
        _ensure_name_free(
            tree,
            team_id=team_id,
            parent_id=new_parent_id,
            name=(folder.name or "").strip(),
            exclude_id=int(folder.id),
        )
        folder.parent_id = new_parent_id
        only.append(GtTaskFolder.parent_id)

    if not only:
        # 两个字段都没传：不写库、不广播，直接回当前形态（幂等，便于调用方无脑重试）。
        return {"success": True, "folder": _folder_payload(folder)}

    await gtTaskFolderManager.save_folder(folder, only=only)
    logger.info(
        f"任务目录更新：team_id={team_id}, folder_id={folder.id}, "
        f"name={folder.name!r}, parent_id={folder.parent_id}"
    )
    _publish_folder_changed(team_id, "updated", folder=folder)
    return {"success": True, "folder": _folder_payload(folder)}


# ---------------------------------------------------------------------------
# 目录计数（只读；契约增量，小马哥 2026-12-13 22:19 批）
# ---------------------------------------------------------------------------

#: 终态集合：这两个状态不计入 `active_count`（徽标只关心还要不要干活）。
TERMINAL_TASK_STATUSES: frozenset = frozenset({TaskStatus.DONE, TaskStatus.CANCELLED})


async def count_by_folder(team_id: int) -> dict:
    """每个目录的**子树**任务数（该目录 + 全部后代）。

    **只读**：不写任何状态、不产生 WS 事件（小马哥的硬约束①）。

    **服务端全量口径**（硬约束②，加这个接口就是为了它）：走一次 `GROUP BY (folder_id, status)`
    分组统计，与 `list_tasks` 的 `limit` / `include_closed` **无关** —— 前端不需要拉全量任务
    也能拿到准数。

    三个数分开给，是因为它们的用途不同、**不保证相等**：

    - `task_count`：**含** `DONE` / `CANCELLED`。删除确认框要的是「删这个目录会一起删掉多少条」，
      终态任务同样会被级联删除，所以必须含。
    - `active_count`：**排除**终态。目录徽标（step1 §3.2）只显示还要处理的任务数。
    - `unfiled_*`：`folder_id IS NULL` 的任务。**指向不存在目录的脏数据也按未归类算**
      （`folder_id` 落在一个不在本团队目录树里的值），否则那批任务会在任何统计里都消失。

    **team 隔离**（硬约束③）：分组查询带 `team_id`，目录树也只取本团队 —— 跨团队目录
    既不会出现在 `folders` 里，其下任务也不会被算进任何一格。
    """
    folders = await gtTaskFolderManager.list_folders_by_team(team_id)
    tree = {int(folder.id): folder for folder in folders}
    rows = await gtAgentTaskManager.count_tasks_by_folder(team_id)

    # 先按「直接归属」累加，再做子树聚合 —— 两步分开，避免同一批任务被重复计入。
    direct_total: dict[int, int] = {folder_id: 0 for folder_id in tree}
    direct_active: dict[int, int] = {folder_id: 0 for folder_id in tree}
    direct_cancelled: dict[int, int] = {folder_id: 0 for folder_id in tree}
    direct_by_status: dict[int, dict[str, int]] = {folder_id: {} for folder_id in tree}
    unfiled_total = 0
    unfiled_active = 0
    unfiled_cancelled = 0
    unfiled_by_status: dict[str, int] = {}
    for folder_id, status, count in rows:
        status_key = status.value if isinstance(status, TaskStatus) else str(status)
        active = status not in TERMINAL_TASK_STATUSES
        cancelled = status == TaskStatus.CANCELLED
        if folder_id is not None and folder_id in tree:
            direct_total[folder_id] += count
            direct_by_status[folder_id][status_key] = direct_by_status[folder_id].get(status_key, 0) + count
            if active:
                direct_active[folder_id] += count
            if cancelled:
                direct_cancelled[folder_id] += count
        else:
            unfiled_total += count
            unfiled_by_status[status_key] = unfiled_by_status.get(status_key, 0) + count
            if active:
                unfiled_active += count
            if cancelled:
                unfiled_cancelled += count

    payload = []
    for folder_id in sorted(tree):
        subtree = _subtree_ids(folder_id, tree)
        status_counts: dict[str, int] = {}
        for node_id in subtree:
            for status_key, cnt in direct_by_status.get(node_id, {}).items():
                status_counts[status_key] = status_counts.get(status_key, 0) + cnt
        payload.append(
            {
                "folder_id": folder_id,
                "task_count": sum(direct_total.get(i, 0) for i in subtree),
                "active_count": sum(direct_active.get(i, 0) for i in subtree),
                "cancelled_count": sum(direct_cancelled.get(i, 0) for i in subtree),
                "status_counts": status_counts,
            }
        )

    return {
        "folders": payload,
        "count": len(payload),
        "unfiled_task_count": unfiled_total,
        "unfiled_active_count": unfiled_active,
        "unfiled_cancelled_count": unfiled_cancelled,
        "unfiled_status_counts": unfiled_by_status,
    }


# ---------------------------------------------------------------------------
# 级联删除
# ---------------------------------------------------------------------------

async def delete_folder(team_id: int, folder_id: int) -> dict:
    """删除目录及其整个子树，**并永久删除子树内全部任务**（step2 §3.1）。

    单事务内按「先清子表、再删主表、最后删目录」的顺序执行：

    1. 收集子树目录 ID（含自身）与其下任务 ID；
    2. `parent_id` 指向这批任务的外部子任务解挂（置 NULL）—— 否则会留下指向不存在父任务的孤儿；
    3. 删 `agent_task_stages` / `agent_task_events`（避免孤立时间线与棒次）；
    4. 删 `agent_tasks`；
    5. 删 `task_folders`。

    任何一步抛异常，`atomic()` 整体回滚 —— 不留「任务删了、目录还在」的半截数据。
    事务提交后才广播 `task_folder_changed(deleted)`。
    """
    tree = await _load_tree(team_id)
    folder = _require_folder(tree, folder_id, team_id=team_id)
    folder_ids = sorted(_subtree_ids(int(folder.id), tree))
    task_ids = sorted(await gtAgentTaskManager.get_task_ids_by_folder_ids(team_id, folder_ids))

    async with atomic():
        if task_ids:
            await gtAgentTaskManager.detach_children_of_tasks(task_ids)
            await gtAgentTaskStageManager.delete_stages_by_task_ids(task_ids)
            await gtAgentTaskEventManager.delete_events_by_task_ids(task_ids)
            await gtAgentTaskManager.delete_tasks_by_ids(task_ids)
        await gtTaskFolderManager.delete_folders_by_ids(folder_ids)

    logger.info(
        f"任务目录级联删除：team_id={team_id}, folder_id={folder.id}, "
        f"folders={len(folder_ids)}, tasks={len(task_ids)}"
    )
    _publish_folder_changed(
        team_id,
        "deleted",
        deleted_folder_ids=folder_ids,
        deleted_task_ids=task_ids,
    )
    return {
        "success": True,
        "deleted_folder_ids": folder_ids,
        "deleted_task_ids": task_ids,
        "deleted_folder_count": len(folder_ids),
        "deleted_task_count": len(task_ids),
    }
