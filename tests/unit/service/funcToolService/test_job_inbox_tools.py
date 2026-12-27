"""T3 收件箱工具（`list_jobs` / `claim_job` / `confirm_job`）的单测。

覆盖 `step3_tasks.md` §4.1 第二条：list_jobs 排序/过滤/摘要、claim_job 默认与指定、
已有 RUNNING 拒绝、归属/状态拒绝原因、ROOM_MESSAGE 无未读提示、TODO_TASK 棒已不在本人
与仍在本人、CAS 失败；confirm_job 仅本人 RUNNING、任务仍持棒拒绝并给出四条出路、
房间发言门禁（confirm_no_need_talk 双向）、通过后 COMPLETED + 推进房间轮次 + 私聊尾唤醒、
房间已不存在跳过校验、CAS 失败；以及 `wake_up_agent` 的队列门禁。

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
from model.coreModel.jobModel import ClaimedJobKind
from service import scheduleJobService, taskService
from service.agentService import agentTurnRunner as runner_mod, promptBuilder
from service.agentService.agentTurnRunner import AgentTurnRunner
from service.funcToolService import tools
from service.funcToolService.tools import finish_job, list_jobs
from service.roomService.chatRoom import ChatRoom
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
        get_next_claimable_job=AsyncMock(return_value=None),
        get_running_jobs=AsyncMock(return_value=[]),
        get_first_unclaimed_job=AsyncMock(return_value=None),
        get_job=AsyncMock(return_value=None),
        transition_job_status=AsyncMock(return_value=None),
        has_unfinished_job=AsyncMock(return_value=True),
    )
    m.tasks = SimpleNamespace(get_task=AsyncMock(return_value=None))
    m.stages = SimpleNamespace(get_stages_by_task=AsyncMock(return_value=[]))
    m.events = SimpleNamespace(
        list_events=AsyncMock(return_value=[]),
        get_latest_event=AsyncMock(return_value=None),
    )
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
        build_room_messages_yaml=MagicMock(return_value="roomName: 总部\nmessages: []"),
    )
    m.can_cancel = AsyncMock(return_value=False)
    m.claim_task = AsyncMock(return_value={"success": True})

    monkeypatch.setattr(scheduleJobService, "gtScheduleJobManager", m.jobs)
    room_stub = SimpleNamespace(get_room=lambda room_id: m.room_map.get(room_id))

    from service import schedulerService as sched_mod

    for target_mod in (tools, promptBuilder, runner_mod):
        monkeypatch.setattr(target_mod, "gtAgentTaskManager", m.tasks)
        monkeypatch.setattr(target_mod, "roomService", room_stub)
    monkeypatch.setattr(sched_mod, "gtAgentTaskManager", m.tasks)
    monkeypatch.setattr(sched_mod, "gtScheduleJobManager", m.jobs)
    monkeypatch.setattr(sched_mod, "chat_room", room_stub)

    for name, stub in (
        ("gtAgentTaskStageManager", m.stages),
        ("gtAgentTaskEventManager", m.events),
        ("gtAgentManager", m.agents),
        ("can_cancel", m.can_cancel),
        ("claim_task", m.claim_task),
    ):
        monkeypatch.setattr(taskService, name, stub)

    monkeypatch.setattr(promptBuilder, "build_task_turn_prompt", m.prompts.build_task_turn_prompt)
    monkeypatch.setattr(promptBuilder, "build_task_event_line", m.prompts.build_task_event_line)
    monkeypatch.setattr(promptBuilder, "build_room_messages_yaml", m.prompts.build_room_messages_yaml)
    monkeypatch.setattr(promptBuilder, "gtAgentTaskEventManager", m.events)
    # `wake_up_agent` 的队列门禁读 tools 模块里的 manager
    monkeypatch.setattr(tools, "gtScheduleJobManager", m.jobs)

    async def _claim_for_agent(agent_id: int):
        claimed_job = await sched_mod._claim_next_valid_job_for_agent(agent_id)
        if claimed_job is None:
            return None
        runner = object.__new__(AgentTurnRunner)
        runner.gt_agent = SimpleNamespace(id=agent_id)
        return await runner._load_claimed_job(claimed_job)

    m.claim_first_valid = _claim_for_agent
    return m


def _ctx(agent_id: int = AGENT_ID, *, current_job_id: int | None = None) -> ToolCallContext:
    return ToolCallContext(agent_id=agent_id, team_id=2, current_job_id=current_job_id)


def _job(
    job_id: int,
    *,
    job_type: ScheduleJobType = ScheduleJobType.ROOM_MESSAGE,
    status: ScheduleJobStatus = ScheduleJobStatus.PENDING,
    agent_id: int = AGENT_ID,
    job_data: dict | None = None,
    error_message: str | None = None,
    created_at: datetime | None = None,
) -> SimpleNamespace:
    from model.dbModel.gtScheduleJob import ScheduleJobData
    from util import jsonUtil

    return SimpleNamespace(
        id=job_id,
        agent_id=agent_id,
        job_type=job_type,
        ref_id=None,
        status=status,
        job_data=jsonUtil.json_data_to_object(job_data or {}, ScheduleJobData),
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
    has_other_unread = bool(unread_any or any(m.sender_id != AGENT_ID for m in (unread or [])))
    room.has_unread_messages_from_other = AsyncMock(return_value=has_other_unread)
    room.get_agent_ids = MagicMock(return_value=list(members))
    room._agent_ids = list(members)
    room._scheduler = MagicMock()
    room.get_current_turn_agent_id = MagicMock(return_value=AGENT_ID)
    room.current_turn_agent_id = AGENT_ID if state == RoomState.SCHEDULING else None
    room.handle_finish_request = AsyncMock(return_value=finish_ok)
    room.peek_unread_messages = AsyncMock(return_value=list(unread or []))

    async def _peek_latest(aid: int) -> tuple[str, str, bool]:
        return await ChatRoom.peek_latest_other_message(room, aid)

    room.peek_latest_other_message = AsyncMock(side_effect=_peek_latest)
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
    creator_id: int | None = None,
) -> MagicMock:
    task = MagicMock()
    task.id = task_id
    task.title = title
    task.description = "任务描述"
    task.status = status
    task.current_owner_id = owner_id
    task.current_stage = current_stage
    # #709：终态创建人通知判定读 `creator_id`（默认 None ⇒ 不是任何人的创建任务）
    task.creator_id = creator_id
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
        # 我提交后 task 停在 REVIEWING 但棒已交给 reviewer ⇒ 我这边不该再被判为「仍持棒」
        (TaskStatus.REVIEWING, OTHER_AGENT_ID, False),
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
    assert taskService.needs_task_attention(_task(status=status, owner_id=owner_id), AGENT_ID) is expected


# ---------------------------------------------------------------------------
# #709：终态创建人通知的共用判定（needs_creator_terminal_notice 真值表）
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "status, creator_id, expected",
    [
        (TaskStatus.DONE, AGENT_ID, True),
        (TaskStatus.CANCELLED, AGENT_ID, True),
        # 非创建人（哪怕当年持过棒）不收终态通知
        (TaskStatus.DONE, OTHER_AGENT_ID, False),
        (TaskStatus.CANCELLED, OTHER_AGENT_ID, False),
        (TaskStatus.DONE, None, False),
        # 创建人但任务仍在途 / 未放行：走持棒门禁，不是终态通知
        (TaskStatus.TODO, AGENT_ID, False),
        (TaskStatus.IN_PROGRESS, AGENT_ID, False),
        (TaskStatus.WAIT_REVIEW, AGENT_ID, False),
        (TaskStatus.REVIEWING, AGENT_ID, False),
        (TaskStatus.ON_HOLD, AGENT_ID, False),
        (TaskStatus.PENDING, AGENT_ID, False),
    ],
)
def test_needs_creator_terminal_notice_truth_table(status, creator_id, expected):
    task = _task(status=status, owner_id=OTHER_AGENT_ID, creator_id=creator_id)
    assert taskService.needs_creator_terminal_notice(task, AGENT_ID) is expected


# ---------------------------------------------------------------------------
# #709：认领门禁 —— 终态创建人通知可被认领，但不写 CLAIM / 不改节点状态
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("status", [TaskStatus.DONE, TaskStatus.CANCELLED])
async def test_auto_claim_creator_terminal_notice_claims_without_claim_task(inbox, status):
    """创建人收终态通知 job：正常 claim_job，但**不**调 claim_task（终态不可再写 CLAIM）。"""
    pending = _job(
        91, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        job_data={"agent_task_id": 42},
    )
    inbox.jobs.get_next_claimable_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            91, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(
        return_value=_task(42, status=status, owner_id=OTHER_AGENT_ID, creator_id=AGENT_ID)
    )

    result = await inbox.claim_first_valid(AGENT_ID)

    assert result is not None
    assert (result.job_id, result.kind, result.agent_task_id) == (91, ClaimedJobKind.TASK_DETAIL, 42)
    assert result.task_status_value == status.value
    inbox.claim_task.assert_not_awaited()
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        91, ScheduleJobStatus.PENDING, ScheduleJobStatus.RUNNING,
    )
    payload = promptBuilder.build_claimed_job_payload(result)
    assert payload["body"] == "【任务详情 PROMPT】"
    prompt_kwargs = inbox.prompts.build_task_turn_prompt.call_args.kwargs
    assert prompt_kwargs["status_value"] == status.value
    assert prompt_kwargs["job_id"] == 91


async def test_auto_claim_terminal_task_not_for_creator_is_still_cancelled(inbox):
    """终态任务只通知创建人：非创建人手里的残留 TODO_TASK 仍按失效 job 取消（不认领、不渲染）。"""
    stale = _job(
        92, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        job_data={"agent_task_id": 43},
    )
    inbox.jobs.get_next_claimable_job = AsyncMock(side_effect=[stale, None])
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(92, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.CANCELLED)
    )
    inbox.tasks.get_task = AsyncMock(
        return_value=_task(43, status=TaskStatus.DONE, owner_id=OTHER_AGENT_ID, creator_id=OTHER_AGENT_ID)
    )

    result = await inbox.claim_first_valid(AGENT_ID)

    assert result is None
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        92, ScheduleJobStatus.PENDING, ScheduleJobStatus.CANCELLED,
        error_message="task no longer needs attention (task_id=43, status=DONE)",
    )
    inbox.claim_task.assert_not_awaited()
    inbox.prompts.build_task_turn_prompt.assert_not_called()


# ---------------------------------------------------------------------------
# list_jobs
# ---------------------------------------------------------------------------

async def test_list_jobs_queries_unfinished_and_describes_rows(inbox):
    inbox.jobs.get_jobs_by_status = AsyncMock(return_value=[
        _job(11, status=ScheduleJobStatus.NOTIFIED, job_data={"room_id": 11}, created_at=CREATED_AT),
        _job(
            12,
            job_type=ScheduleJobType.TODO_TASK,
            job_data={"agent_task_id": 42, "task_event_id": 901},
        ),
        _job(13, status=ScheduleJobStatus.FAILED, job_data={"room_id": "12"}),
    ])
    inbox.room_map[11] = _room(11, name="总部")
    inbox.room_map[12] = _room(12, name="ToGo开发部")
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, title="修复 T3 的收件箱"))
    inbox.events.get_event = AsyncMock(
        return_value=SimpleNamespace(action_type="COMMENT", from_status=None, to_status=None, content="先跑回归")
    )

    result = await list_jobs(_context=_ctx())

    inbox.jobs.get_jobs_by_status.assert_awaited_once_with(AGENT_ID, scheduleJobService.UNFINISHED_JOB_STATUSES)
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
        "display_line": "job #11：处理房间【总部】的消息",
    }
    assert result["jobs"][1]["job_type"] == "TODO_TASK"
    assert result["jobs"][1]["source"] == "修复 T3 的收件箱"
    # 触发事件摘要优先于静态摘要
    assert result["jobs"][1]["summary"] == "COMMENT: 先跑回归"
    assert result["jobs"][2]["source"] == "ToGo开发部"
    assert result["jobs"][2]["status"] == "FAILED"
    assert "3 条未完成 job" in result["message"]
    assert "finish_job" in result["message"] and "claim_job" not in result["message"]


async def test_list_jobs_empty_queue_is_success(inbox):
    result = await list_jobs(_context=_ctx())

    assert result["success"] is True
    assert result["jobs"] == []
    assert result["total"] == 0
    assert "没有未完成的 job" in result["message"]


async def test_list_jobs_excludes_terminal_and_degrades_when_entity_gone(inbox):
    """已完成 / 已取消不进队列；来源实体已删时降级显示 id，不抛异常。"""
    pool = [
        _job(21, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11}),
        _job(22, status=ScheduleJobStatus.CANCELLED, job_data={"room_id": 11}),
        _job(
            23,
            job_type=ScheduleJobType.TODO_TASK,
            status=ScheduleJobStatus.FAILED,
            job_data={"agent_task_id": 77},
        ),
        _job(24, status=ScheduleJobStatus.PENDING, job_data={"room_id": 55}),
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
        _job(31, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 42}),
    ])
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.IN_PROGRESS))

    result = await list_jobs(_context=_ctx())

    assert result["jobs"][0]["summary"] == "任务状态 IN_PROGRESS"


# ---------------------------------------------------------------------------
# auto_claim_next_job_for_agent（系统自动认领与失效跳过）
# ---------------------------------------------------------------------------

async def test_auto_claim_takes_earliest_unclaimed_and_returns_room_messages(inbox):
    pending = _job(41, status=ScheduleJobStatus.NOTIFIED, job_data={"room_id": 11})
    inbox.jobs.get_next_claimable_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(41, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    room = _room(
        11,
        name="总部",
        unread=[_msg(AGENT_ID, "阿张", "我自己发的那条"), _msg(OPERATOR_ID, "Operator", "在吗？")],
    )
    inbox.room_map[11] = room

    result = await inbox.claim_first_valid(AGENT_ID)

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        41, ScheduleJobStatus.NOTIFIED, ScheduleJobStatus.RUNNING,
    )
    assert result is not None
    assert (result.job_id, result.job_type, result.kind) == (41, "ROOM_MESSAGE", ClaimedJobKind.ROOM_MESSAGES)
    assert result.room_name == "总部"
    payload = promptBuilder.build_claimed_job_payload(result)
    assert payload["body"] == "roomName: 总部\nmessages: []"
    room.publish_read_status.assert_called_once_with()
    inbox.prompts.build_room_messages_yaml.assert_called_once_with(
        "总部", room.get_unread_messages.return_value, AGENT_ID,
    )


async def test_auto_claim_room_message_without_new_unread_cancels_before_claim(inbox):
    pending = _job(61, status=ScheduleJobStatus.NOTIFIED, job_data={"room_id": 11})
    inbox.jobs.get_next_claimable_job = AsyncMock(side_effect=[pending, None])
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(61, status=ScheduleJobStatus.CANCELLED, job_data={"room_id": 11})
    )
    room = _room(11, name="总部", unread=[_msg(AGENT_ID, "阿张", "我自己发的")])
    inbox.room_map[11] = room

    result = await inbox.claim_first_valid(AGENT_ID)

    assert result is None
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        61, ScheduleJobStatus.NOTIFIED, ScheduleJobStatus.CANCELLED,
        error_message="no unread messages from other",
    )
    room.handle_finish_request.assert_awaited_once_with(AGENT_ID)
    inbox.prompts.build_room_messages_yaml.assert_not_called()
    inbox.activity.assert_not_awaited()


async def test_auto_claim_skips_deleted_room_and_marks_cancelled(inbox):
    stale = _job(71, status=ScheduleJobStatus.PENDING, job_data={"room_id": 11})
    inbox.jobs.get_next_claimable_job = AsyncMock(side_effect=[stale, None])
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(71, status=ScheduleJobStatus.CANCELLED, job_data={"room_id": 11})
    )

    result = await inbox.claim_first_valid(AGENT_ID)

    assert result is None
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        71, ScheduleJobStatus.PENDING, ScheduleJobStatus.CANCELLED,
        error_message="room not found (room_id=11)",
    )
    inbox.activity.assert_not_awaited()


async def test_auto_claim_todo_task_claims_and_returns_detail_prompt(inbox):
    pending = _job(
        81, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        job_data={"agent_task_id": 42},
    )
    inbox.jobs.get_next_claimable_job = AsyncMock(return_value=pending)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            81, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.TODO))
    inbox.can_cancel.return_value = True

    result = await inbox.claim_first_valid(AGENT_ID)

    inbox.claim_task.assert_awaited_once_with(AGENT_ID, 42)
    assert result is not None
    assert (result.job_id, result.kind, result.agent_task_id) == (81, ClaimedJobKind.TASK_DETAIL, 42)
    payload = promptBuilder.build_claimed_job_payload(result)
    assert payload["body"] == "【任务详情 PROMPT】"
    prompt_kwargs = inbox.prompts.build_task_turn_prompt.call_args.kwargs
    assert prompt_kwargs["task_id"] == 42
    assert prompt_kwargs["job_id"] == 81
    assert prompt_kwargs["status_value"] == "TODO"
    assert prompt_kwargs["can_cancel"] is True
    assert prompt_kwargs["total_stages"] == 0


async def test_auto_claim_skips_rotated_or_deleted_todo_task_and_marks_cancelled(inbox):
    rotated = _job(
        82, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        job_data={"agent_task_id": 43},
    )
    gone = _job(
        83, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.PENDING,
        job_data={"agent_task_id": 44},
    )
    inbox.jobs.get_next_claimable_job = AsyncMock(side_effect=[rotated, gone, None])
    inbox.jobs.transition_job_status = AsyncMock(
        side_effect=[
            _job(82, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.CANCELLED),
            _job(83, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.CANCELLED),
        ]
    )
    inbox.tasks.get_task = AsyncMock(
        side_effect=[_task(43, status=TaskStatus.IN_PROGRESS, owner_id=OTHER_AGENT_ID), None]
    )

    result = await inbox.claim_first_valid(AGENT_ID)

    assert result is None
    assert inbox.jobs.transition_job_status.await_count == 2
    inbox.claim_task.assert_not_awaited()
    inbox.prompts.build_task_turn_prompt.assert_not_called()
    inbox.activity.assert_not_awaited()


# ---------------------------------------------------------------------------
# finish_job
# ---------------------------------------------------------------------------

async def test_finish_job_validates_existence_owner_and_running_state(inbox):
    inbox.jobs.get_job = AsyncMock(return_value=None)
    missing = await finish_job(job_id=101, _context=_ctx())
    assert missing["success"] is False and missing["error_code"] == toolResult.NOT_FOUND

    inbox.jobs.get_job = AsyncMock(
        return_value=_job(102, agent_id=OTHER_AGENT_ID, status=ScheduleJobStatus.RUNNING)
    )
    foreign = await finish_job(job_id=102, _context=_ctx())
    assert foreign["error_code"] == toolResult.PERMISSION_DENIED

    inbox.jobs.get_job = AsyncMock(return_value=_job(103, status=ScheduleJobStatus.PENDING))
    pending = await finish_job(job_id=103, _context=_ctx())
    assert pending["error_code"] == toolResult.INVALID_STATE
    assert "RUNNING" in pending["message"]

    inbox.jobs.get_job = AsyncMock(return_value=_job(104, status=ScheduleJobStatus.COMPLETED))
    done = await finish_job(job_id=104, _context=_ctx())
    assert done["error_code"] == toolResult.INVALID_STATE and "无需重复结束" in done["message"]

    inbox.jobs.get_job = AsyncMock(return_value=_job(105, status=ScheduleJobStatus.FAILED))
    failed = await finish_job(job_id=105, _context=_ctx())
    assert failed["error_code"] == toolResult.INVALID_STATE
    assert "FAILED" in failed["message"]

    inbox.jobs.transition_job_status.assert_not_awaited()


@pytest.mark.parametrize(
    "status, current_stage",
    [(TaskStatus.TODO, 1), (TaskStatus.IN_PROGRESS, 1), (TaskStatus.WAIT_REVIEW, 0), (TaskStatus.REVIEWING, 0)],
)
async def test_finish_job_todo_task_still_holding_rejected_with_four_exits(inbox, status, current_stage):
    """任务仍停在本人手上时 finish_job 必被拒，且文案必须给全四条出路。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            111, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(
        return_value=_task(42, status=status, owner_id=AGENT_ID, current_stage=current_stage)
    )
    inbox.can_cancel.return_value = True

    result = await finish_job(job_id=111, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    msg = result["message"]
    assert "finish_job 失败" in msg and "接力棒当前仍在你手上" in msg
    assert f'update_task(task_id=42, action="advance"' in msg
    assert f'update_task(task_id=42, action="hold"' in msg
    assert 'action="cancel"' in msg
    if current_stage > 0:
        assert 'action="reject", target_stage=0' in msg
    else:
        assert 'action="reject"' not in msg
    assert "完成后再调用 finish_job(job_id=111)" in msg
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_finish_job_todo_task_still_holding_no_cancel_permission_says_ask_creator(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            112, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.IN_PROGRESS, owner_id=AGENT_ID))
    inbox.can_cancel.return_value = False

    result = await finish_job(job_id=112, _context=_ctx())

    assert result["success"] is False
    assert 'action="cancel"' not in result["message"]
    assert "无权自行取消" in result["message"]
    assert inbox.can_cancel.await_args.args[1] == AGENT_ID


async def test_finish_job_todo_task_succeeds_once_task_handled(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            113, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=_task(42, status=TaskStatus.DONE))
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            113, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.COMPLETED,
            job_data={"agent_task_id": 42},
        )
    )

    result = await finish_job(job_id=113, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        113, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    assert result["job_type"] == "TODO_TASK"
    assert "处理完成" in result["message"]
    inbox.can_cancel.assert_not_awaited()


async def test_finish_job_todo_task_reviewing_owned_by_reviewer_completes(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            115, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(
        return_value=_task(42, status=TaskStatus.REVIEWING, owner_id=OTHER_AGENT_ID)
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            115, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.COMPLETED,
            job_data={"agent_task_id": 42},
        )
    )

    result = await finish_job(job_id=115, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        115, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    inbox.can_cancel.assert_not_awaited()


async def test_finish_job_todo_task_gone_completes(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            114, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(return_value=None)
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(114, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.COMPLETED)
    )

    result = await finish_job(job_id=114, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_finish_job_passes_for_creator_terminal_notice(inbox):
    """#709 判据 4：终态创建人通知 job 天然通过 finish_job 门禁（任务已终态，不需要再流转）。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(
            116, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.RUNNING,
            job_data={"agent_task_id": 42},
        )
    )
    inbox.tasks.get_task = AsyncMock(
        return_value=_task(42, status=TaskStatus.DONE, owner_id=OTHER_AGENT_ID, creator_id=AGENT_ID)
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(
            116, job_type=ScheduleJobType.TODO_TASK, status=ScheduleJobStatus.COMPLETED,
            job_data={"agent_task_id": 42},
        )
    )

    result = await finish_job(job_id=116, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        116, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    # 任务已终态 ⇒ 不走「仍持棒」拒绝分支，也不会去问 can_cancel
    inbox.can_cancel.assert_not_awaited()


async def test_finish_job_room_message_rejects_silent_turn_with_both_ways_out(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(121, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=False)
    inbox.room_map[11] = room

    result = await finish_job(job_id=121, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    msg = result["message"]
    assert "finish_job 失败" in msg
    assert "未在收到消息的房间【总部】发言" in msg
    assert "send_chat_msg" in msg
    assert "confirm_no_need_talk=true 重新调用 finish_job(job_id=121" in msg
    inbox.jobs.transition_job_status.assert_not_awaited()
    room.handle_finish_request.assert_not_awaited()


async def test_finish_job_room_message_rejects_flag_when_already_spoken(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(122, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    inbox.room_map[11] = _room(11, name="总部", spoken=True)

    result = await finish_job(job_id=122, confirm_no_need_talk=True, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "已经通过 send_chat_msg 发过消息" in result["message"]
    assert "不需要设置 confirm_no_need_talk=true" in result["message"]
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_finish_job_room_message_accepts_flag_when_silent(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(123, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(123, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11})
    )
    inbox.room_map[11] = _room(11, name="总部", spoken=False)

    result = await finish_job(job_id=123, confirm_no_need_talk=True, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_finish_job_room_message_completes_and_advances_room_turn(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(131, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(131, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=True, room_type=RoomType.PRIVATE, state=RoomState.SCHEDULING)
    inbox.room_map[11] = room

    result = await finish_job(job_id=131, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        131, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    assert "房间轮次已推进" in result["message"]
    room.handle_finish_request.assert_awaited_once_with(AGENT_ID)


async def test_finish_job_room_message_finish_refused_still_completes(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(132, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(132, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=True, finish_ok=False)
    inbox.room_map[11] = room

    result = await finish_job(job_id=132, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"
    room.get_current_turn_agent_id.assert_called_once_with()


async def test_finish_job_room_message_room_gone_skips_talk_gate(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(141, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(141, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11})
    )

    result = await finish_job(job_id=141, _context=_ctx())

    inbox.jobs.transition_job_status.assert_awaited_once_with(
        141, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    assert result["success"] is True and result["status"] == "COMPLETED"
    assert "处理完成" in result["message"]


async def test_finish_job_room_message_without_room_id_completes(inbox):
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(142, status=ScheduleJobStatus.RUNNING, job_data={})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(142, status=ScheduleJobStatus.COMPLETED, job_data={})
    )

    result = await finish_job(job_id=142, _context=_ctx())

    assert result["success"] is True and result["status"] == "COMPLETED"


async def test_finish_job_uses_context_current_job_id_when_job_id_omitted(inbox):
    """`job_id` 缺省时用框架注入的当前 job id（不再按 agent_id 查库取第一条 RUNNING）。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(161, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11})
    )
    inbox.jobs.transition_job_status = AsyncMock(
        return_value=_job(161, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11})
    )
    room = _room(11, name="总部", spoken=True)
    inbox.room_map[11] = room

    result = await finish_job(_context=_ctx(current_job_id=161))

    assert result["success"] is True and result["job_id"] == 161
    inbox.jobs.get_job.assert_awaited_once_with(161)
    # 关键判据：缺省分支不再按 agent_id 查 RUNNING 列表
    inbox.jobs.get_running_jobs.assert_not_awaited()
    inbox.jobs.transition_job_status.assert_awaited_once_with(
        161, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )
    room.handle_finish_request.assert_awaited_once_with(AGENT_ID)


async def test_finish_job_context_current_job_not_running_reports_status(inbox):
    """注入的当前 job 已非 RUNNING（如同一批里先前已 finish）→ 明确报状态，不转去结束别的 job。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(162, status=ScheduleJobStatus.COMPLETED, job_data={"room_id": 11})
    )

    result = await finish_job(_context=_ctx(current_job_id=162))

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "无需重复结束" in result["message"]
    inbox.jobs.get_running_jobs.assert_not_awaited()
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_finish_job_context_current_job_owner_still_checked(inbox):
    """注入的当前 job 同样过归属校验：它不属于本 Agent 时拒绝，不会误结束别人的 job。"""
    inbox.jobs.get_job = AsyncMock(
        return_value=_job(163, agent_id=OTHER_AGENT_ID, status=ScheduleJobStatus.RUNNING)
    )

    result = await finish_job(_context=_ctx(current_job_id=163))

    assert result["success"] is False and result["error_code"] == toolResult.PERMISSION_DENIED
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_finish_job_without_job_id_or_context_job_fails(inbox):
    """上下文没注入当前 job id 且未显式传 `job_id` → 明确失败，不猜、不结束任何 job。"""
    result = await finish_job(_context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "没有正在处理的 job id" in result["message"]
    inbox.jobs.get_running_jobs.assert_not_awaited()
    inbox.jobs.get_job.assert_not_awaited()
    inbox.jobs.transition_job_status.assert_not_awaited()


async def test_finish_job_cas_lost_reports_current_status(inbox):
    inbox.jobs.get_job = AsyncMock(side_effect=[
        _job(151, status=ScheduleJobStatus.RUNNING, job_data={"room_id": 11}),
        _job(151, status=ScheduleJobStatus.CANCELLED, job_data={"room_id": 11}),
    ])
    inbox.jobs.transition_job_status = AsyncMock(return_value=None)
    room = _room(11, name="总部", spoken=True)
    inbox.room_map[11] = room

    result = await finish_job(job_id=151, _context=_ctx())

    assert result["success"] is False and result["error_code"] == toolResult.INVALID_STATE
    assert "状态已被改变" in result["message"] and "CANCELLED" in result["message"]
    room.handle_finish_request.assert_not_awaited()


# ---------------------------------------------------------------------------
# 上下文门禁
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "invoke",
    [
        lambda: list_jobs(),
        lambda: finish_job(job_id=1),
    ],
    ids=["list_jobs", "finish_job"],
)
async def test_inbox_tools_require_context(invoke):
    result = await invoke()
    assert result["success"] is False and result["error_code"] == toolResult.MISSING_CONTEXT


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
    from service import agentService, schedulerService

    target = _team_agent()
    monkeypatch.setattr(agentService, "get_team_agents", lambda team_id: [target])
    inbox.jobs.has_unfinished_job = AsyncMock(return_value=True)
    start_worker = MagicMock()
    monkeypatch.setattr(schedulerService, "start_agent_worker", start_worker)

    result = await tools.wake_up_agent("李哥", _context=_ctx())

    assert result["success"] is True
    inbox.jobs.has_unfinished_job.assert_awaited_once_with(OTHER_AGENT_ID)
    start_worker.assert_called_once_with(OTHER_AGENT_ID, allow_failed=True)
