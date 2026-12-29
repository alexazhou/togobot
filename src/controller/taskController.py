"""任务（协作任务）只读接口。

面向 Web 前端：任务详情 + 事件时间线。

**与工具层的区别**：`content` 一律**不截断**（`truncate_content=False`）。
100 字符截断是面向 Agent 的摘要口径（Agent 可用 `get_task_event` 取全文），
而 UI 时间线需要完整原文，且必须与 `TASK_EVENT_APPENDED` 推送内容保持一致。
"""
from typing import Any, Literal

from pydantic import BaseModel, Field

from constants import SpecialAgent
from controller.baseController import BaseHandler
from dal.db import gtAgentTaskManager, gtTeamManager
from exception import TogoException
from service import taskService
from util import assertUtil


class TaskDetailHandler(BaseHandler):
    """GET /tasks/<task_id>.json - 任务详情（含依赖摘要与时间线首屏）"""

    async def get(self, task_id_str: str) -> None:
        task_id = int(task_id_str)
        task = await gtAgentTaskManager.get_task(task_id)
        assertUtil.assertNotNull(
            task,
            error_message=f"Task ID '{task_id}' not found",
            error_code="task_not_found",
        )

        self.return_json(
            await taskService.get_task(
                team_id=task.team_id,
                task_id=task_id,
                truncate_content=False,
            )
        )


class TaskEventsHandler(BaseHandler):
    """GET /tasks/<task_id>/events.json - 任务事件时间线（游标分页，最新在前）"""

    async def get(self, task_id_str: str) -> None:
        task_id = int(task_id_str)
        task = await gtAgentTaskManager.get_task(task_id)
        assertUtil.assertNotNull(
            task,
            error_message=f"Task ID '{task_id}' not found",
            error_code="task_not_found",
        )

        limit = max(1, min(int(self.get_query_argument("limit", "20")), 200))
        before_id_raw = self.get_query_argument("before_id", None)
        before_id = int(before_id_raw) if before_id_raw not in (None, "") else None

        self.return_json(
            await taskService.list_task_events(
                team_id=task.team_id,
                task_id=task_id,
                limit=limit,
                before_id=before_id,
                truncate_content=False,
            )
        )


class MoveTaskFolderRequest(BaseModel):
    """任务改目录：`folder_id=None` 表示移回「未归类」。"""

    folder_id: int | None = None


class TaskFolderMoveHandler(BaseHandler):
    """POST /tasks/<task_id>/folder.json - 把任务归到某个目录（只改 folder_id）"""

    async def post(self, task_id_str: str) -> None:
        request = self.parse_request(MoveTaskFolderRequest)
        task_id = int(task_id_str)
        task = await gtAgentTaskManager.get_task(task_id)
        assertUtil.assertNotNull(
            task,
            error_message=f"Task ID '{task_id}' not found",
            error_code="task_not_found",
        )

        self.return_json(
            await taskService.move_task_folder(
                team_id=task.team_id,
                task_id=task_id,
                folder_id=request.folder_id,
            )
        )


class CreateTaskRequest(BaseModel):
    """Web 前端人工（Operator）创建协作任务请求。"""

    title: str
    stages: list[int | dict[str, Any]]
    description: str = ""
    priority: str = "NORMAL"
    parent_id: int | None = None
    depends_on: list[int] | None = None
    room_id: int | None = None
    hold_on_create: bool = False
    note: str = ""
    folder_id: int | None = None
    resource_ids: list[int] = Field(default_factory=list)


class TaskCreateHandler(BaseHandler):
    """POST /teams/<team_id>/tasks/create.json - 人工（Operator）创建协作任务"""

    async def post(self, team_id_str: str) -> None:
        team_id = int(team_id_str)
        team = await gtTeamManager.get_team_by_id(team_id)
        if team is not None and getattr(team, "deleted", 0) != 0:
            team = None
        assertUtil.assertNotNull(
            team,
            error_message=f"Team ID '{team_id}' not found",
            error_code="team_not_found",
        )

        request = self.parse_request(CreateTaskRequest)
        title = request.title.strip()
        assertUtil.assertTrue(
            bool(title),
            error_message="任务标题不能为空",
            error_code="invalid_title",
        )

        result = await taskService.create_task(
            team_id=team_id,
            creator_id=SpecialAgent.OPERATOR.value,
            title=title,
            stages=request.stages,
            description=request.description,
            priority=request.priority,
            parent_id=request.parent_id,
            depends_on=request.depends_on,
            room_id=request.room_id,
            hold_on_create=request.hold_on_create,
            note=request.note,
            folder_id=request.folder_id,
            resource_ids=request.resource_ids,
        )
        if not result.get("success"):
            raise TogoException(
                result.get("message", "创建任务失败"),
                error_code=result.get("error_code", "create_task_failed"),
            )

        self.return_json(
            await taskService.get_task(
                team_id=team_id,
                task_id=int(result["task_id"]),
                truncate_content=False,
            )
        )


class CommentTaskRequest(BaseModel):
    """Web 前端人工（Operator）评论协作任务请求。

    `content` 允许空串：**纯附件评论**（只挂 `resource_ids`）是合法用法，
    「正文与附件至少其一非空」的校验在 handler 里做（与 `taskService` 同口径）。
    """

    content: str = ""
    resource_ids: list[int] = Field(default_factory=list)


class TaskCommentHandler(BaseHandler):
    """POST /tasks/<task_id>/comment.json - 人工（Operator）对任务追加评论"""

    async def post(self, task_id_str: str) -> None:
        task_id = int(task_id_str)
        task = await gtAgentTaskManager.get_task(task_id)
        assertUtil.assertNotNull(
            task,
            error_message=f"Task ID '{task_id}' not found",
            error_code="task_not_found",
        )

        request = self.parse_request(CommentTaskRequest)
        content = request.content.strip()
        assertUtil.assertTrue(
            bool(content) or bool(request.resource_ids),
            error_message="评论内容不能为空（如只发附件，请同时传 resource_ids）",
            error_code="empty_note",
        )

        result = await taskService.update_task(
            team_id=task.team_id,
            caller_id=SpecialAgent.OPERATOR.value,
            task_id=task_id,
            action="comment",
            note=content,
            resource_ids=request.resource_ids,
        )
        if not result.get("success"):
            raise TogoException(
                result.get("message", "评论任务失败"),
                error_code=result.get("error_code", "comment_task_failed"),
            )

        event_id = int(result["comment"]["id"])
        event_res = await taskService.get_task_event(
            team_id=task.team_id,
            event_id=event_id,
        )
        self.return_json(event_res["event"])


class TaskActionRequest(BaseModel):
    """Web 前端人工（Operator）流转任务状态请求（恢复 / 暂停 / 取消）。"""

    action: Literal["resume", "hold", "cancel"]
    note: str = ""
    resource_ids: list[int] = Field(default_factory=list)


class TaskActionHandler(BaseHandler):
    """POST /tasks/<task_id>/action.json - 人工（Operator）恢复、暂停或取消任务"""

    async def post(self, task_id_str: str) -> None:
        task_id = int(task_id_str)
        task = await gtAgentTaskManager.get_task(task_id)
        assertUtil.assertNotNull(
            task,
            error_message=f"Task ID '{task_id}' not found",
            error_code="task_not_found",
        )

        request = self.parse_request(TaskActionRequest)
        result = await taskService.update_task(
            team_id=task.team_id,
            caller_id=SpecialAgent.OPERATOR.value,
            task_id=task_id,
            action=request.action,
            note=request.note.strip(),
            resource_ids=request.resource_ids,
        )
        if not result.get("success"):
            raise TogoException(
                result.get("message", "操作任务失败"),
                error_code=result.get("error_code", "task_action_failed"),
            )

        self.return_json(
            await taskService.get_task(
                team_id=task.team_id,
                task_id=task_id,
                truncate_content=False,
            )
        )
