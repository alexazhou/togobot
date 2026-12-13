"""任务目录（`task_folders`）HTTP 接口（#557）。

契约与前端约定见 `docs/design/2026-12-13-task-kanban-view/step2_technical.md` §3 与
本单交付说明（路径、字段、WS 事件名）。

**错误通道**：业务校验一律由 `taskFolderService` 抛 `TogoException`，`baseController.write_error`
统一转成 400 + `error_code` / `error_desc` —— controller 只负责取参与团队存在性校验，
不重复写一套 if。

**`parent_id` 的三态**（`modify`）：字段缺席 = 不改位置；`null` = 移到根级；
整数 = 移到该目录下。这三态靠 `request.model_fields_set` 区分，不能靠 `is None`。
"""

from __future__ import annotations

from pydantic import BaseModel

from controller.baseController import BaseHandler
from dal.db import gtTeamManager
from service import taskFolderService
from util import assertUtil


class CreateTaskFolderRequest(BaseModel):
    name: str
    parent_id: int | None = None


class ModifyTaskFolderRequest(BaseModel):
    """重命名 / 移动目录（字段都可选，但至少要给一个；两个都不给是幂等空操作）。"""

    name: str | None = None
    parent_id: int | None = None


async def _require_team(team_id: int):
    team = await gtTeamManager.get_team_by_id(team_id)
    assertUtil.assertNotNull(
        team,
        error_message=f"Team ID '{team_id}' not found",
        error_code="team_not_found",
    )
    return team


class TaskFolderListHandler(BaseHandler):
    """GET /teams/<team_id>/task_folders.json - 目录平铺列表（前端本地构树）"""

    async def get(self, team_id_str: str) -> None:
        team_id = int(team_id_str)
        await _require_team(team_id)
        self.return_json(await taskFolderService.list_folders(team_id))


class TaskFolderCountsHandler(BaseHandler):
    """GET /teams/<team_id>/task_folders/counts.json - 各目录子树任务数（只读）

    **为什么不是「前端自己数」**：`tasks.json` 默认 `limit=500`、上限 1000 且默认
    `include_closed=false`，任务破千后前端自数必然偏小；删除确认框的数字必须准。

    只读接口：不写库、不发 WS 事件。字段：`folders[{folder_id, task_count, active_count}]`
    （`task_count` 含终态、`active_count` 排除终态，都是子树聚合）+ `unfiled_*` 两个数。
    """

    async def get(self, team_id_str: str) -> None:
        team_id = int(team_id_str)
        await _require_team(team_id)
        self.return_json(await taskFolderService.count_by_folder(team_id))


class TaskFolderCreateHandler(BaseHandler):
    """POST /teams/<team_id>/task_folders/create.json - 新建目录"""

    async def post(self, team_id_str: str) -> None:
        request = self.parse_request(CreateTaskFolderRequest)
        team_id = int(team_id_str)
        await _require_team(team_id)
        self.return_json(
            await taskFolderService.create_folder(team_id, request.name, request.parent_id)
        )


class TaskFolderModifyHandler(BaseHandler):
    """POST /teams/<team_id>/task_folders/<folder_id>/modify.json - 重命名 / 移动目录"""

    async def post(self, team_id_str: str, folder_id_str: str) -> None:
        request = self.parse_request(ModifyTaskFolderRequest)
        team_id = int(team_id_str)
        folder_id = int(folder_id_str)
        await _require_team(team_id)

        kwargs: dict = {}
        if "name" in request.model_fields_set:
            kwargs["name"] = request.name
        if "parent_id" in request.model_fields_set:
            kwargs["parent_id"] = request.parent_id

        self.return_json(
            await taskFolderService.modify_folder(team_id, folder_id, **kwargs)
        )


class TaskFolderDeleteHandler(BaseHandler):
    """POST /teams/<team_id>/task_folders/<folder_id>/delete.json - 级联删除目录与任务"""

    async def post(self, team_id_str: str, folder_id_str: str) -> None:
        team_id = int(team_id_str)
        folder_id = int(folder_id_str)
        await _require_team(team_id)
        self.return_json(await taskFolderService.delete_folder(team_id, folder_id))
