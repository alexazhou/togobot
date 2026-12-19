"""T3 收件箱工具（`list_jobs` / `claim_job` / `confirm_job`）与过渡期兼容壳的单测。

覆盖 `step3_tasks.md` §4.1 第二条：list_jobs 排序/过滤/摘要、claim_job 默认与指定、
已有 RUNNING 拒绝、归属/状态拒绝原因、ROOM_MESSAGE 无未读提示、TODO_TASK 棒已不在本人
与仍在本人、CAS 失败；confirm_job 仅本人 RUNNING、任务仍持棒拒绝并给出四条出路、
房间发言门禁（confirm_no_need_talk 双向）、通过后 COMPLETED + 推进房间轮次 + 私聊尾唤醒、
房间已不存在跳过校验、CAS 失败；以及 `finish_action` 兼容壳的转调路径、`wake_up_agent`
的队列门禁。

**这组用例只测「判定与文案」**：`jobInbox` 里的 manager / `roomService.get_room` /
`taskService.can_cancel` 全部打桩（无 DB、无房间运行时）。SQL 真值（`id ASC` 排序、
`UNFINISHED_JOB_STATUSES` 过滤）由 `tests/unit/dal/test_gt_schedule_job_manager.py`
负责，全链路副作用由集成用例负责——本文件断言的是「传给它们的参数」「按返回结果怎么判」
「拒绝文案说了什么」。
"""

from __future__ import annotations

from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call

import pytest

from constants import (
    AgentActivityType,
    AgentStatus,
    RoomState,
    RoomType,
    ScheduleJobStatus,
    ScheduleJobType,
    TaskStatus,
)
import toolResult
from service.agentService import jobInbox
from service.funcToolService import tools
from service.funcToolService.tools import claim_job, confirm_job, finish_action, list_jobs
from service.roomService.core import ToolCallContext

AGENT_ID = 7
OTHER_AGENT_ID = 8
OPERATOR_ID = 101
CREATED_AT = datetime(2026, 12, 20, 2, 3, 4)


# ---------------------------------------------------------------------------
# 替身与造数
# ---------------------------------------------------------------------------

@pytest.fixture
def inbox(monkeypatch):
    """把 `jobInbox` 用到的外部设施全部替身化，返回可编程的替身集合。"""
    m = SimpleNamespace(room_map={})
    m.jobs = SimpleNamespace(
        get_jobs_by_status=AsyncMock(return_value=[]),
        get_running_jobs=AsyncMock(return_value=[]),
        get_first_unclaimed_job=AsyncMock(return_value=None),
        get_job=AsyncMock(return_value=None),
        transition_job_status=AsyncMock(return_value=None),
        has_unfinished_job=AsyncMock(return_value=True),
    )
    m.tasks = SimpleNamespace(get_task=AsyncMock(return_value=None))
    m.stages = SimpleNamespace(get_stages_by_task=AsyncMock(return_value=[]))
    m.events = SimpleNamespace(list_events=AsyncMock(return_value=[]))
    m.agents = SimpleNamespace(
        get_agent_by_id=AsyncMock(
            return_value=SimpleNamespace(id=AGENT_ID, name="阿张", display_name="阿张")
        ),
        get_agents_by_ids=AsyncMock(return_value=[]),
    )
    m.activity = AsyncMock()
    m.prompts = SimpleNamespace(
        build_task_turn_prompt=MagicMock(return_value="【任务详情 PROMPT】"),
        build_task_event_line=MagicMock(return_value="【最近事件行】"),
        build_turn_begin_prompt_from_messages=MagicMock(return_value="【未读消息 PROMPT】"),
    )
    m.can_cancel = AsyncMock(return_value=False)
    m.claim_task = AsyncMock(return_value={"success": True})

    for name, stub in (
        ("gtScheduleJobManager", m.jobs),
        ("gtAgentTaskManager", m.tasks),
        ("gtAgentTaskStageManager", m.stages),
        ("gtAgentTaskEventManager", m.events),
        ("gtAgentManager", m.agents),
        ("agentActivityService", SimpleNamespace(add_activity=m.activity)),
        ("promptBuilder", m.prompts),
        ("roomService", SimpleNamespace(get_room=lambda room_id: m.room_map.get(room_id))),
    ):
        monkeypatch.setattr(jobInbox, name, stub)

    import service.taskService as taskService

    monkeypatch.setattr(taskService, "can_cancel", m.can_cancel)
    monkeypatch.setattr(taskService, "claim_task", m.claim_task)
    # use ToolCallContext 的 `finish_action` 兼容壳与 `wake_up_agent` 门禁读 tools 模块里的 manager
    monkeypatch.setattr(tools, "gtScheduleJobManager", m.jobs)
    return m


def _ctx(agent_id: int = AGENT_ID) -> ToolCallContext:
    return ToolCallContext(agent_id=agent_id, team_id=2)


def _job(
    job_id: int,
    *,
    job_type: ScheduleJobType = ScheduleJobType.ROOM_MESSAGE,
    status: ScheduleJobStatus = ScheduleJobStatus.PENDING,
    agent_id: int = AGENT_ID,
    task_data: dict | None = None,
    error_message: str | None = None,
    created_at: datetime | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=job_id,
        agent_id=agent_id,
        job_type=job_type,
        status=status,
        task_data=dict(task_data or {}),
        error_message=error_message,
        created_at=created_at or CREATED_AT,
    )


def _room(
    room_id: int = 11,
    *,
    name: str = "总部",
    room_type: RoomType = RoomType.GROUP,
    state: RoomState = RoomState.SCHEDULING,
    spoken: bool = False,
    unread: list | None = None,
    unread_any: bool = False,
    members: tuple[int, ...] = (AGENT_ID, OPERATOR_ID),
    finish_ok: bool = True,
) -> MagicMock:
    room = MagicMock()
    room.room_id = room_id
    room.name = name
    room.room_type = room_type
    room.state = state
    room.OPERATOR_MEMBER_ID = OPERATOR_ID
    room.has_spoken_in_turn = MagicMock(return_value=spoken)
    room.get_unread_messages = AsyncMock(return_value=list(unread or []))
    room.has_unread_messages = AsyncMock(return_value=unread_any)
    room.get_agent_ids = MagicMock(return_value=list(members))
    room.get_current_turn_agent_id = MagicMock(return_value=AGENT_ID)
    room.handle_finish_request = AsyncMock(return_value=finish_ok)
    return room


def _msg(sender_id: int, sender: str, content: str) -> SimpleNamespace:
    return SimpleNamespace(sender_id=sender_id, sender_display_name=sender, content=content)


def _task(
    task_id: int = 42,
    *,
    status: TaskStatus = TaskStatus.TODO,
    owner_id: int = AGENT_ID,
    title: str = "修复 T3 的收件箱",
    current_stage: int = 0,
) -> MagicMock:
    task = MagicMock()
    task.id = task_id
    task.title = title
    task.description = "任务描述"
    task.status = status
    task.current_owner_id = owner_id
    task.current_stage = current_stage
    # 旧判定源（派单人 / 审核人快照列）：刻意填成「像本人」，证明判定不看它们
    task.assignee_id = AGENT_ID
    task.reviewer_id = AGENT_ID
    return task


# ---------------------------------------------------------------------------
# 共用判定：needs_task_attention 真值表
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "status, owner_id, expected",
    [
        (TaskStatus.TODO, AGENT_ID, True),
        (TaskStatus.IN_PROGRESS, AGENT_ID, True),
        (TaskStatus.WAIT_REVIEW, AGENT_ID, True),
        (TaskStatus.REVIEWING, AGENT_ID, True),
        # 棒不在本人手上（按 current_owner_id，不按 assignee / reviewer）
        (TaskStatus.TODO, OTHER_AGENT_ID, False),
        (TaskStatus.IN_PROGRESS, OTHER_AGENT_ID, False),
        # 本人但状态不需要处理（终态 / 搁置 / 未放行）
        (TaskStatus.ON_HOLD, AGENT_ID, False),
        (TaskStatus.DONE, AGENT_ID, False),
        (TaskStatus.CANCELLED, AGENT_ID, False),
        (TaskStatus.PENDING, AGENT_ID, False),
        # 终态即使棒名义上还在也不该再唤醒
        (TaskStatus.DONE, AGENT_ID, False),
        (TaskStatus.CANCELLED, AGENT_ID, False),
    ],
)
def test_needs_task_attention_truth_table(status, owner_id, expected):
    assert jobInbox.needs_task_attention(_task(status=status, owner_id=owner_id), AGENT_ID) is expected


# ---------------------------------------------------------------------------
# list_jobs
# ---------------------------------------------------------------------------

async def test_list_jobs_queries_unfinished_and_describes_rows(inbox):
    inbox.jobs.get_jobs_by_status = AsyncMock(return_value=[
        _job(11, status=ScheduleJobStatus.NOTIFIED, task_data={"room_id": 11}, created_at=CREATED_AT),
        _job(
            12,
            job_type=ScheduleJobType.TODO_TASK,
            task_data={"agent_task_id": 42, "latest_event": "- 评论（Operator）：先跑回归"},
        ),
        _job(13, status=ScheduleJobStatus.FAILED, task_data={"room_id": "12"}),
    ])
    inbox.room_map[11] = _room(11, name="总部")
    inbox.room_map[12] = _room(12, name="ToGo开发部")
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, title="修复 T3 的收件箱"))

    result = await list_jobs(_context=_ctx())

    inbox.jobs.get_jobs_by_status.assert_awaited_once_with(AGENT_ID, jobInbox.UNFINISHED_JOB_STATUSES)
    assert result["success"] is True
    assert result["total"] == 3
    # 顺序即 DAL 返回顺序（id ASC 由 DAL 负责），这里不得重排
    assert [row["id"] for row in result["jobs"]] == [11, 12, 13]
    assert result["jobs"][0] == {
        "id": 11,
        "job_type": "ROOM_MESSAGE",
        "status": "NOTIFIED",
        "created_at": "2026-12-20 02:03:04",
        "source": "总部",
        "summary": "房间有消息等待你处理",
    }
    assert result["jobs"][1]["job_type"] == "TODO_TASK"
    assert result["jobs"][1]["source"] == "修复 T3 的收件箱"
    # latest_event 优先于静态摘要
    assert result["jobs"][1]["summary"] == "- 评论（Operator）：先跑回归"
    assert result["jobs"][2]["source"] == "ToGo开发部"
    assert result["jobs"][2]["status"] == "FAILED"
    assert "3 条未完成 job" in result["message"]
    assert "claim_job" in result["message"] and "confirm_job" in result["message"]


async def test_list_jobs_empty_queue_is_success(inbox):
    result = await list_jobs(_context=_ctx())

    assert result["success"] is True
    assert result["jobs"] == []
    assert result["total"] == 0
    assert "没有未完成的 job" in result["message"]


async def test_list_jobs_excludes_terminal_and_degrades_when_entity_gone(inbox):
    """已完成 / 已取消不进队列；来源实体已删时降级显示 id，不抛异常。"""
    pool = [
        _job(21, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11}),
        _job(22, status=ScheduleJobStatus.CANCELLED, task_data={"room_id": 11}),
        _job(
            23,
            job_type=ScheduleJobType.TODO_TASK,
            status=ScheduleJobStatus.FAILED,
            task_data={"agent_task_id": 77},
        ),
        _job(24, status=ScheduleJobStatus.PENDING, task_data={"room_id": 55}),
    ]
    # 模拟 DAL 的 status 过滤语义（真 SQL 由 tests/unit/dal 覆盖）
    inbox.jobs.get_jobs_by_status = AsyncMock(
        side_effect=lambda agent_id, statuses: [j for j in pool if j.status in statuses]
    )

    result = await list_jobs(_context=_ctx())

    assert [row["id"] for row in result["jobs"]] == [23, 24]
    task_row, room_row = result["jobs"]
    assert task_row["source"] == "任务#77" and "任务不存在" in task_row["summary"]
    assert room_row["source"] == "房间#55" and "房间不存在" in room_row["summary"]


async def test_list_jobs_summary_falls_back_to_task_status(inbox):
    inbox.jobs.get_jobs_by_status = AsyncMock(return_value=[
        _job(31, job_type=ScheduleJobType.TODO_TASK, task_data={"agent_task_id": 42}),
    ])
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.IN_PROGRESS))

    result = await list_jobs(_context=_ctx())

    assert result["jobs"][0]["summary"] == "任务状态 IN_PROGRESS"


# ---------------------------------------------------------------------------
# claim_job
# ---------------------------------------------------------------------------

async def test_claim_job_rejects_when_another_job_is_running(inbox):
    inbox.jobs.get_running_jobs = AsyncMock(return_value=[
        _job(31, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11}),
    ])

    result = await claim_job(job_id=32, _context=_ctx())

    assert result["success"] is False
    assert result["error_code"] == toolResult.INVALID_STATE
    assert "#31" in result["message"] and "RUNNING" in result["message"]
    assert "confirm_job(job_id=31)" in result["message"]
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_claim_job_default_takes_earliest_unclaimed_and_returns_room_messages(inbox):
    pending = _job(41, status=ScheduleJobStatus.NOTIFIED, task_data={"room_id": 11})
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(41, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    room = _room(
        11,
        name="总部",
        unread=[_msg(AGENT_ID, "阿张", "我自己发的那条"), _msg(OPERATOR_ID, "Operator", "在吗？")],
    )
    inbox.room_map[11] = room

    result = await claim_job(_context=_ctx())

    inbox.jobs.get_first_unclaimed_job.assert_awaited_once_with(AGENT_ID)
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        41, ScheduleJobStatus.NOTIFIED, ScheduleJobStatus.RUNNING,
    )
    assert result["success"] is True
    assert (result["job_id"], result["job_type"], result["status"]) == (41, "ROOM_MESSAGE", "RUNNING")
    assert "【未读消息 PROMPT】" in result["message"]
    assert "confirm_job(job_id=41)" in result["message"]
    assert "confirm_no_need_talk=True" in result["message"]
    # 游标推进后广播读状态，前端据此把消息从浮动待读区移入主流
    room.publish_read_status.assert_called_once_with()
    inbox.prompts.build_turn_begin_prompt_from_messages.assert_called_once_with(
        "总部", room.get_unread_messages.return_value, AGENT_ID,
    )
    # 活动只记他人的消息（自己的那条不算「收到」）
    inbox.activity.assert_awaited_once()
    assert inbox.activity.await_args.kwargs["activity_type"] == AgentActivityType.MESSAGE_RECEIVED
    meta = inbox.activity.await_args.kwargs["metadata"]
    assert meta.task_room_id == 11
    assert meta.messages == [{"sender": "Operator", "content": "在吗？"}]


async def test_claim_job_rejects_foreign_missing_and_terminal_jobs(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(51, agent_id=OTHER_AGENT_ID, status=ScheduleJobStatus.PENDING)
    )
    foreign = await claim_job(job_id=51, _context=_ctx())
    assert foreign["success"] is False and foreign["error_code"] == toolResult.PERMISSION_DENIED

    inbox.jobs.get_job = AsyncMock(return_value=None)
    missing = await claim_job(job_id=52, _context=_ctx())
    assert missing["error_code"] == toolResult.NOT_FOUND

    inbox.jobs.get_job = AsyncMock(return_value=_job(53, status=ScheduleJobStatus.COMPLETED))
    done = await claim_job(job_id=53, _context=_ctx())
    assert done["error_code"] == toolResult.INVALID_STATE
    assert "#53" in done["message"] and "COMPLETED" in done["message"]

    inbox.jobs.get_job = AsyncMock(return_value=_job(54, status=ScheduleJobStatus.CANCELLED, error_message="任务已终态"))
    cancelled = await claim_job(job_id=54, _context=_ctx())
    assert cancelled["error_code"] == toolResult.INVALID_STATE
    assert "CANCELLED" in cancelled["message"] and "任务已终态" in cancelled["message"]

    inbox.jobs.get_job = AsyncMock(return_value=_job(55, status=ScheduleJobStatus.RUNNING))
    running = await claim_job(job_id=55, _context=_ctx())
    assert running["error_code"] == toolResult.INVALID_STATE
    assert "confirm_job(job_id=55)" in running["message"]

    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_claim_job_without_unclaimed_job_reports_not_found(inbox):
    result = await claim_job(_context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.NOT_FOUND
    assert "list_jobs" in result["message"]
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_claim_job_room_message_without_new_unread_points_to_direct_confirm(inbox):
    pending = _job(61, status=ScheduleJobStatus.NOTIFIED, task_data={"room_id": 11})
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(61, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    # 未读里只有自己发的那条 ⇒ 没有需要看的消息，认领仍成功但提示可直接确认
    inbox.room_map[11] = _room(11, name="总部", unread=[_msg(AGENT_ID, "阿张", "我自己发的")])

    result = await claim_job(_context=_ctx())

    assert result["success"] is True and result["status"] == "RUNNING"
    assert "没有新增的未读消息" in result["message"]
    assert "confirm_job(job_id=61, confirm_no_need_talk=True)" in result["message"]
    inbox.prompts.build_turn_begin_prompt_from_messages.assert_not_called()
    inbox.activity.assert_not_awaited()


async def test_claim_job_room_message_room_gone_still_claims(inbox):
    pending = _job(71, status=ScheduleJobStatus.PENDING, task_data={"room_id": 11})
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(71, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )

    result = await claim_job(_context=_ctx())

    assert result["success"] is True and result["status"] == "RUNNING"
    assert "已不存在" in result["message"]
    assert "confirm_job(job_id=71)" in result["message"]
    inbox.activity.assert_not_awaited()


async def test_claim_job_todo_task_claims_and_returns_detail_prompt(inbox):
    pending = _job(
        81, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        task_data={"agent_task_id": 42},
    )
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            81, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.TODO))
    inbox.can_cancel.return_value = True

    result = await claim_job(_context=_ctx())

    inbox.claim_task.assert_awaited_once_with(AGENT_ID, 42)
    assert result["success"] is True and result["agent_task_id"] == 42
    assert "【任务详情 PROMPT】" in result["message"]
    assert "confirm_job(job_id=81)" in result["message"]
    prompt_kwargs = inbox.prompts.build_task_turn_prompt.call_args.kwargs
    assert prompt_kwargs["task_id"] == 42
    assert prompt_kwargs["status_value"] == "TODO"
    assert prompt_kwargs["can_cancel"] is True
    assert prompt_kwargs["total_stages"] == 0  # 没读到节点链 ⇒ 中性文案
    assert inbox.activity.await_args.kwargs["activity_type"] == AgentActivityType.TASK_RECEIVED
    assert inbox.activity.await_args.kwargs["detail"] == "修复 T3 的收件箱"


async def test_claim_job_todo_task_rotated_away_only_points_to_confirm(inbox):
    pending = _job(
        82, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        task_data={"agent_task_id": 43},
    )
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            82, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 43},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(43, status=TaskStatus.IN_PROGRESS, owner_id=OTHER_AGENT_ID))

    result = await claim_job(_context=_ctx())

    assert result["success"] is True and result["agent_task_id"] == 43
    assert "不需要你处理" in result["message"]
    assert "confirm_job(job_id=82)" in result["message"]
    inbox.claim_task.assert_not_awaited()
    inbox.prompts.build_task_turn_prompt.assert_not_called()
    inbox.activity.assert_not_awaited()


async def test_claim_job_todo_task_gone_still_claims(inbox):
    pending = _job(
        83, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        task_data={"agent_task_id": 44},
    )
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            83, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 44},
        )
    )

    result = await claim_job(_context=_ctx())

    assert result["success"] is True
    assert "已不存在" in result["message"] and "confirm_job(job_id=83)" in result["message"]
    inbox.claim_task.assert_not_awaited()


async def test_claim_job_cas_lost_reports_current_status(inbox):
    pending = _job(91, status=ScheduleJobStatus.NOTIFIED, task_data={"room_id": 11})
    inbox.jobs.get_first_unclaimed_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(return_value=None)
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(91, status=ScheduleJobStatus.CANCELLED, task_data={"room_id": 11})
    )

    result = await claim_job(_context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "状态已被改变" in result["message"] and "CANCELLED" in result["message"]
    inbox.prompts.build_turn_begin_prompt_from_messages.assert_not_called()


# ---------------------------------------------------------------------------
# confirm_job
# ---------------------------------------------------------------------------

async def test_confirm_job_validates_existence_owner_and_running_state(inbox):
    inbox.jobs.get_job = AsyncMock(return_value=None)
    missing = await confirm_job(job_id=101, _context=_ctx())
    assert missing["success"] is False and missing["error_code"] == toolResult.NOT_FOUND

    inbox.jobs.get_job = AsyncMock(
        return_value=_job(102, agent_id=OTHER_AGENT_ID, status=ScheduleJobStatus.RUNNING)
    )
    foreign = await confirm_job(job_id=102, _context=_ctx())
    assert foreign["error_code"] == toolResult.PERMISSION_DENIED

    inbox.jobs.get_job = AsyncMock(return_value=_job(103, status=ScheduleJobStatus.PENDING))
    pending = await confirm_job(job_id=103, _context=_ctx())
    assert pending["error_code"] == toolResult.INVALID_STATE
    assert "claim_job(job_id=103)" in pending["message"]

    inbox.jobs.get_job = AsyncMock(return_value=_job(104, status=ScheduleJobStatus.COMPLETED))
    done = await confirm_job(job_id=104, _context=_ctx())
    assert done["error_code"] == toolResult.INVALID_STATE and "无需重复确认" in done["message"]

    inbox.jobs.get_job = AsyncMock(return_value=_job(105, status=ScheduleJobStatus.FAILED))
    failed = await confirm_job(job_id=105, _context=_ctx())
    assert failed["error_code"] == toolResult.INVALID_STATE
    assert "claim_job(job_id=105)" in failed["message"]

    inbox.jobs.transition_job_status.assert_not_awaited()


@pytest.mark.parametrize(
    "status, current_stage",
    [(TaskStatus.TODO, 1), (TaskStatus.IN_PROGRESS, 1), (TaskStatus.WAIT_REVIEW, 0), (TaskStatus.REVIEWING, 0)],
)
async def test_confirm_job_todo_task_still_holding_rejected_with_four_exits(inbox, status, current_stage):
    """任务仍停在本人手上时 confirm 必被拒，且文案必须给全四条出路。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            111, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(
        return_value=_task(42, status=status, owner_id=AGENT_ID, current_stage=current_stage)
    )
    inbox.can_cancel.return_value = True

    result = await confirm_job(job_id=111, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    msg = result["message"]
    assert "confirm_job 失败" in msg and "接力棒当前仍在你手上" in msg
    assert f'update_task(task_id=42, action="advance"' in msg
    assert f'update_task(task_id=42, action="hold"' in msg
    assert 'action="cancel"' in msg  # can_cancel=True ⇒ 给取消指令
    if current_stage > 0:
        assert 'action="reject", target_stage=0' in msg
    else:
        assert 'action="reject"' not in msg
    assert "完成后再调用 confirm_job(job_id=111)" in msg
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_confirm_job_todo_task_still_holding_no_cancel_permission_says_ask_creator(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            112, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.IN_PROGRESS, owner_id=AGENT_ID))
    inbox.can_cancel.return_value = False

    result = await confirm_job(job_id=112, _context=_ctx())

    assert result["success"] is False
    assert 'action="cancel"' not in result["message"]
    assert "无权自行取消" in result["message"]
    assert inbox.can_cancel.await_args.args[1] == AGENT_ID


async def test_confirm_job_todo_task_succeeds_once_task_handled(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            113, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.DONE))
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            113, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.COMPLETED,
            task_data={"agent_task_id": 42},
        )
    )

    result = await confirm_job(job_id=113, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        113, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    assert result["job_type"] == "TODO_TASK"
    assert "list_jobs" in result["message"]
    inbox.can_cancel.assert_not_awaited()  # 没进拒绝分支


async def test_confirm_job_todo_task_gone_completes(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            114, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            task_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=None)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(114, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.COMPLETED)
    )

    result = await confirm_job(job_id=114, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_confirm_job_room_message_rejects_silent_turn_with_both_ways_out(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(121, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=False)
    inbox.room_map[11] = room

    result = await confirm_job(job_id=121, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    msg = result["message"]
    assert "confirm_job 失败" in msg
    assert "未在收到消息的房间【总部】发言" in msg
    assert "send_chat_msg" in msg
    assert "confirm_no_need_talk=true 重新调用 confirm_job(job_id=121" in msg
    inbox.jobs.transition_job_status.assert_not_awaited()
    room.handle_finish_request.assert_not_awaited()


async def test_confirm_job_room_message_rejects_flag_when_already_spoken(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(122, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.room_map[11] = _room(11, name="总部", spoken=True)

    result = await confirm_job(job_id=122, confirm_no_need_talk=True, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "已经通过 send_chat_msg 发过消息" in result["message"]
    assert "不需要设置 confirm_no_need_talk=true" in result["message"]
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_confirm_job_room_message_accepts_flag_when_silent(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(123, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(123, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11})
    )
    inbox.room_map[11] = _room(11, name="总部", spoken=False)

    result = await confirm_job(job_id=123, confirm_no_need_talk=True, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_confirm_job_room_message_completes_and_advances_room_turn(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(131, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(131, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=True, room_type=RoomType.PRIVATE, state=RoomState.SCHEDULING)
    inbox.room_map[11] = room

    result = await confirm_job(job_id=131, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        131, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    assert "房间轮次已推进" in result["message"]
    assert "list_jobs" in result["message"]
    room.handle_finish_request.assert_awaited_once_with(AGENT_ID)
    # 非 IDLE（还在 SCHEDULING）⇒ 不触发私聊尾唤醒
    room.has_unread_messages.assert_not_awaited()
    assert "私聊未读消息已触发下一轮" not in result["message"]


async def test_confirm_job_room_message_finish_refused_still_completes(inbox):
    """房间说「发言位不匹配」是告警不是失败：job 已 COMPLETED，不能因此报错卡住队列。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(132, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(132, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=True, finish_ok=False)
    inbox.room_map[11] = room

    result = await confirm_job(job_id=132, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"
    room.get_current_turn_agent_id.assert_called_once_with()


async def test_confirm_job_room_message_wakes_next_turn_on_private_unread(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(133, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(133, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11})
    )
    room = _room(
        11, name="私聊", spoken=True, room_type=RoomType.PRIVATE, state=RoomState.IDLE,
        unread_any=True, members=(OPERATOR_ID, AGENT_ID),
    )
    inbox.room_map[11] = room

    result = await confirm_job(job_id=133, _context=_ctx())

    assert result["success"] is True
    # 第一次是本次 turn 结束；第二次是私聊未读尾唤醒（触发者是房间内另一位成员）
    assert room.handle_finish_request.await_args_list == [call(AGENT_ID), call(OPERATOR_ID)]
    assert "私聊未读消息已触发下一轮" in result["message"]


async def test_confirm_job_room_message_room_gone_skips_talk_gate(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(141, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(141, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11})
    )
    # room_map 里没有 11（房间已删）⇒ 跳过发言校验直接完成，不报错

    result = await confirm_job(job_id=141, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        141, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    assert "ROOM_MESSAGE" in result["message"]


async def test_confirm_job_room_message_without_room_id_completes(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(142, status=ScheduleJobStatus.RUNNING, task_data={})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(142, status=ScheduleJobStatus.COMPLETED, task_data={})
    )

    result = await confirm_job(job_id=142, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_confirm_job_cas_lost_reports_current_status(inbox):
    inbox.jobs.get_job = AsyncMock(side_effect=[
        _job(151, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11}),
        _job(151, status=ScheduleJobStatus.CANCELLED, task_data={"room_id": 11}),
    ])
    inbox.jobs.transition_job_status = AsyncMock(return_value=None)
    room = _room(11, name="总部", spoken=True)
    inbox.room_map[11] = room

    result = await confirm_job(job_id=151, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "状态已被改变" in result["message"] and "CANCELLED" in result["message"]
    room.handle_finish_request.assert_not_awaited()


# ---------------------------------------------------------------------------
# 三个新工具的上下文门禁
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "invoke",
    [
        lambda: list_jobs(),
        lambda: claim_job(job_id=1),
        lambda: confirm_job(job_id=1),
    ],
    ids=["list_jobs", "claim_job", "confirm_job"],
)
async def test_inbox_tools_require_context(invoke):
    result = await invoke()
    assert result["success"] is False and result["error_code"] == toolResult.MISSING_CONTEXT


# ---------------------------------------------------------------------------
# finish_action 兼容壳（T3–T5，T6 删除）
# ---------------------------------------------------------------------------

async def test_finish_action_shell_without_legacy_fields_forwards_to_confirm_job(inbox):
    inbox.jobs.get_running_jobs = AsyncMock(return_value=[
        _job(161, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11}),
    ])
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(161, status=ScheduleJobStatus.RUNNING, task_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(161, status=ScheduleJobStatus.COMPLETED, task_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=True)
    inbox.room_map[11] = room

    result = await finish_action(_context=_ctx())

    inbox.jobs.get_running_jobs.assert_awaited_once_with(AGENT_ID)
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        161, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    room.handle_finish_request.assert_awaited_once_with(AGENT_ID)
    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_finish_action_shell_without_running_job_points_to_confirm_job(inbox):
    inbox.jobs.get_running_jobs = AsyncMock(return_value=[])

    result = await finish_action(_context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "confirm_job" in result["message"]
    assert "list_jobs" in result["message"] and "claim_job" in result["message"]
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_finish_action_shell_without_context_reports_missing_context():
    result = await finish_action()
    assert result["success"] is False and result["error_code"] == toolResult.MISSING_CONTEXT


async def test_finish_action_legacy_chat_room_keeps_old_behaviour(inbox):
    """旧上下文（仍带 chat_room）走旧语义且**不**读新 job 队列。"""
    inbox.jobs.get_running_jobs = AsyncMock(return_value=[])
    room = _room(11, name="总部", spoken=True)

    result = await finish_action(_context=ToolCallContext(agent_id=AGENT_ID, team_id=2, chat_room=room))

    assert result == {"success": True, "message": "已结束了本轮行动."}
    room.handle_finish_request.assert_awaited_once_with(AGENT_ID)
    inbox.jobs.get_running_jobs.assert_not_awaited()


async def test_finish_action_legacy_schedule_job_todo_task_keeps_legacy_text(inbox):
    inbox.jobs.get_running_jobs = AsyncMock(return_value=[])
    job = _job(
        171, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
        task_data={"agent_task_id": 42},
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.IN_PROGRESS, owner_id=AGENT_ID))

    result = await finish_action(
        _context=ToolCallContext(agent_id=AGENT_ID, team_id=2, schedule_job=job),
    )

    assert result["success"] is False
    assert "finish 失败" in result["message"]
    assert "完成后再调用 finish_action。" in result["message"]
    inbox.jobs.get_running_jobs.assert_not_awaited()


async def test_finish_action_legacy_schedule_job_todo_task_passed_succeeds(inbox):
    job = _job(
        172, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
        task_data={"agent_task_id": 42},
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.DONE, owner_id=OTHER_AGENT_ID))

    result = await finish_action(
        _context=ToolCallContext(agent_id=AGENT_ID, team_id=2, schedule_job=job),
    )

    assert result == {"success": True, "message": "已结束了本轮行动."}
    inbox.jobs.transition_job_status.assert_not_awaited()


# ---------------------------------------------------------------------------
# wake_up_agent 的队列门禁（step2 §3.5）
# ---------------------------------------------------------------------------

def _team_agent(agent_id: int = OTHER_AGENT_ID, name: str = "李哥", status: AgentStatus = AgentStatus.FAILED):
    return SimpleNamespace(
        status=status,
        gt_agent=SimpleNamespace(id=agent_id, name=name),
        start_consumer_task=MagicMock(),
    )


async def test_wake_up_agent_rejects_when_queue_empty(monkeypatch, inbox):
    from service import agentService

    target = _team_agent()
    monkeypatch.setattr(agentService, "get_team_agents", lambda team_id: [target])
    inbox.jobs.has_unfinished_job = AsyncMock(return_value=False)

    result = await tools.wake_up_agent("李哥", _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "没有未完成的 job" in result["message"]
    target.start_consumer_task.assert_not_called()


async def test_wake_up_agent_starts_consumer_when_job_pending(monkeypatch, inbox):
    from service import agentService

    target = _team_agent()
    monkeypatch.setattr(agentService, "get_team_agents", lambda team_id: [target])
    inbox.jobs.has_unfinished_job = AsyncMock(return_value=True)

    result = await tools.wake_up_agent("李哥", _context=_ctx())

    assert result["success"] is True
    inbox.jobs.has_unfinished_job.assert_awaited_once_with(OTHER_AGENT_ID)
    target.start_consumer_task.assert_called_once_with()
