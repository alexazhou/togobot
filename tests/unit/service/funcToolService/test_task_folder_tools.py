"""Agent 侧任务目录工具（#557 T4）：`list_task_folders` + `create_task`/`update_task` 的 `folder_id`。

判据：

- `list_task_folders` 返回**当前团队**的目录与层级路径（`path` 形如 `A/A1`），别的团队不混进来；
- `create_task(folder_id=...)` 真的把目录透传给服务层（不是「收下参数但不生效」）；
- `update_task(folder_id=...)` 走目录变更路径：只改目录、不触碰流转；
  `clear_folder=True` 移回未归类；
- **互斥**：目录变更与 action / 节点编排 / depends_on 同时给必须被拒（一次调用只做一件事），
  `folder_id` 与 `clear_folder` 同时给也要拒（两种意图冲突）；
- 工具分类是 BASIC（否则没有任何权限的成员连目录都看不到）。

这里用 `conftest.env` 的真实临时库（服务层与 DAL 都是真的），只把 `_context` 换成轻量对象；
`create_task` 的权限/链校验在服务层测试里已覆盖，这里用 monkeypatch 放行以免重复造部门数据。
"""

from __future__ import annotations

import pytest

from dal.db import gtTaskFolderManager
from model.dbModel.gtAgentTask import GtAgentTask
from model.dbModel.gtTaskFolder import GtTaskFolder
from service.agentService import toolRegistry
from service.funcToolService import tools
from service.roomService import ToolCallContext

TEAM_ID = 1
OTHER_TEAM_ID = 2
AGENT_ID = 7


def _ctx(team_id: int = TEAM_ID) -> ToolCallContext:
    return ToolCallContext(agent_id=AGENT_ID, team_id=team_id, tool_name="test")


async def _folder(team_id: int, name: str, parent_id: int | None = None) -> int:
    folder = await gtTaskFolderManager.save_folder(
        GtTaskFolder(team_id=team_id, name=name, parent_id=parent_id), force_insert=True
    )
    return int(folder.id)


async def _task(*, folder_id: int | None = None) -> GtAgentTask:
    from constants import TaskPriority, TaskStatus

    task = GtAgentTask(
        team_id=TEAM_ID,
        title="工具测试任务",
        description="",
        assignee_id=AGENT_ID,
        creator_id=AGENT_ID,
        status=TaskStatus.IN_PROGRESS,
        priority=TaskPriority.NORMAL,
        depends_on=[],
        current_stage=0,
        current_owner_id=AGENT_ID,
        folder_id=folder_id,
    )
    from dal.db import gtAgentTaskManager

    await gtAgentTaskManager.save_task(task, force_insert=True)
    return task


@pytest.fixture
def allow_task_creation(monkeypatch):
    """放行 create_task 的权限/链校验（只测目录透传，不重复造部门树）。"""
    from service import deptService, taskService

    async def _no_subordinates(*_args, **_kwargs):
        return []

    async def _no_stage_owner_error(*_args, **_kwargs):
        return None

    monkeypatch.setattr(deptService, "get_sub_agent_ids", _no_subordinates)
    monkeypatch.setattr(taskService, "_validate_stage_owners", _no_stage_owner_error)


# ---------------------------------------------------------------------------
# list_task_folders
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_list_task_folders_returns_paths_for_current_team_only(env):
    root = await _folder(TEAM_ID, "v0.8 迭代")
    child = await _folder(TEAM_ID, "前端优化", parent_id=root)
    await _folder(OTHER_TEAM_ID, "别的团队")

    result = await tools.list_task_folders(_context=_ctx())

    assert result["success"] is True
    assert result["count"] == 2, "只返回当前团队的目录"
    by_id = {f["id"]: f for f in result["folders"]}
    assert by_id[root]["path"] == "v0.8 迭代"
    assert by_id[child]["path"] == "v0.8 迭代/前端优化"
    assert by_id[child]["parent_id"] == root


@pytest.mark.asyncio
async def test_list_task_folders_empty_team_returns_empty_list(env):
    result = await tools.list_task_folders(_context=_ctx())

    assert result == {"success": True, "folders": [], "count": 0}


@pytest.mark.asyncio
async def test_list_task_folders_requires_team_context(env):
    """没有团队上下文一律拒绝（与其它任务工具同一口径）。

    用 `team_id=0` 而不是 `None`：`_require_team_context` 对 `None` 会直接抛 TypeError
    （既有实现 `_context.team_id <= 0` 的边界行为，与本单无关，未在此改动）。
    """
    ctx = ToolCallContext(agent_id=AGENT_ID, team_id=0, tool_name="list_task_folders")

    result = await tools.list_task_folders(_context=ctx)

    assert result["success"] is False
    assert result["error_code"] == "missing_context"


def test_list_task_folders_is_basic_category():
    """分类必须是 BASIC：归读/写类会让没有该权限的 Agent 看不到目录，也就无法归类任务。"""
    assert toolRegistry.CATEGORY_CONFIG["list_task_folders"] == toolRegistry.ToolCategory.BASIC


# ---------------------------------------------------------------------------
# create_task 透传 folder_id
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_create_task_tool_passes_folder_id(env, allow_task_creation):
    folder = await _folder(TEAM_ID, "工具建单目录")

    result = await tools.create_task(
        title="带目录的建单", stages=[AGENT_ID], folder_id=folder, _context=_ctx()
    )

    assert result["success"] is True, result
    from dal.db import gtAgentTaskManager

    created = await gtAgentTaskManager.get_task(result["task_id"])
    assert created.folder_id == folder


@pytest.mark.asyncio
async def test_create_task_tool_without_folder_id_stays_unclassified(env, allow_task_creation):
    result = await tools.create_task(title="不指定目录", stages=[AGENT_ID], _context=_ctx())

    assert result["success"] is True, result
    from dal.db import gtAgentTaskManager

    created = await gtAgentTaskManager.get_task(result["task_id"])
    assert created.folder_id is None


# ---------------------------------------------------------------------------
# update_task：目录变更路径 + 互斥
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_update_task_tool_moves_task_to_folder(env):
    folder = await _folder(TEAM_ID, "工具归类目标")
    task = await _task()

    result = await tools.update_task(task_id=task.id, folder_id=folder, _context=_ctx())

    assert result["success"] is True, result
    assert result["task"]["folder_id"] == folder
    # 工具层返回的是 ORM 序列化结果（`status` 是枚举实例，HTTP 层才转字符串）
    from constants import TaskStatus

    assert result["task"]["status"] == TaskStatus.IN_PROGRESS, "目录变更不得动状态机"


@pytest.mark.asyncio
async def test_update_task_tool_clear_folder_moves_to_unclassified(env):
    folder = await _folder(TEAM_ID, "工具移出目录")
    task = await _task(folder_id=folder)

    result = await tools.update_task(task_id=task.id, clear_folder=True, _context=_ctx())

    assert result["success"] is True, result
    assert result["task"]["folder_id"] is None


@pytest.mark.asyncio
async def test_update_task_folder_conflicts_with_action(env):
    folder = await _folder(TEAM_ID, "互斥目录")
    task = await _task()

    result = await tools.update_task(
        task_id=task.id, folder_id=folder, action="comment", note="顺便说一句", _context=_ctx()
    )

    assert result["success"] is False
    assert result["error_code"] == "invalid_tool_args"
    assert "一次调用只做一件事" in result["message"]


@pytest.mark.asyncio
async def test_update_task_folder_conflicts_with_depends_on(env):
    folder = await _folder(TEAM_ID, "互斥目录2")
    task = await _task()

    result = await tools.update_task(
        task_id=task.id, folder_id=folder, depends_on=[], _context=_ctx()
    )

    assert result["success"] is False
    assert result["error_code"] == "invalid_tool_args"


@pytest.mark.asyncio
async def test_update_task_folder_and_clear_together_is_rejected(env):
    folder = await _folder(TEAM_ID, "冲突目录")
    task = await _task()

    result = await tools.update_task(
        task_id=task.id, folder_id=folder, clear_folder=True, _context=_ctx()
    )

    assert result["success"] is False
    assert result["error_code"] == "invalid_tool_args"
    assert "只能给一个" in result["message"]


@pytest.mark.asyncio
async def test_update_task_without_anything_still_rejects(env):
    """既有口径不能被新参数破坏：什么都没给仍要 `no_update_action`。"""
    task = await _task()

    result = await tools.update_task(task_id=task.id, _context=_ctx())

    assert result["success"] is False
    assert result["error_code"] == "no_update_action"
