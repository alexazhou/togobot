"""#709：协作任务终态（DONE / CANCELLED）通知创建人 —— 调度侧单测（方案 A：走 TODO_TASK Job 队列）。

只钉 `schedulerService._schedule_for_task_change` 终态分支的判定与过滤规则
（设计文档 `need_improve_2.md` §3）：先取消该任务名下未认领旧 job，再按
「事件确实使任务进入终态（`event.to_status` 为 DONE / CANCELLED）+ 创建人有效 +
非特殊身份 + 操作者不是创建人 + 创建人在职 + 有实时事件」决定是否给创建人入一条
`TODO_TASK` 通知 job。真库全链路由
`tests/integration/test_scheduler_service/test.py` 的终态用例覆盖。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from constants import EmployStatus, ScheduleJobType, SpecialAgent, TaskStatus
from service import schedulerService

CREATOR_ID = 11
ACTOR_ID = 22
TASK_ID = 501


def _task(
    *,
    status: TaskStatus = TaskStatus.DONE,
    creator_id: int | None = CREATOR_ID,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=TASK_ID,
        status=status,
        creator_id=creator_id,
        current_owner_id=ACTOR_ID,
    )


def _event(
    actor_id: int | None = ACTOR_ID,
    to_status: TaskStatus | None = TaskStatus.DONE,
) -> SimpleNamespace:
    """真实终态事件带 `to_status`（DONE / CANCELLED）；`comment` 事件的 `to_status` 为 None。"""
    return SimpleNamespace(
        id=9, actor_id=actor_id, action_type=None,
        from_status=TaskStatus.IN_PROGRESS if to_status is not None else None,
        to_status=to_status, content="做完了",
    )


def _creator(employ_status: EmployStatus = EmployStatus.ON_BOARD) -> SimpleNamespace:
    return SimpleNamespace(
        id=CREATOR_ID, name="creator", display_name="创建人", employ_status=employ_status,
    )


class _Recorder:
    """把调度侧三个外部动作（取消旧 job / 查创建人 / 入队）替换成可断言的替身。"""

    def __init__(self, *, creator_lookup: object = None, cancel_result: int = 0) -> None:
        self.cancel_for_task = AsyncMock(return_value=cancel_result)
        self.ensure_job = AsyncMock()
        self.agent_mgr = SimpleNamespace(get_agent_by_id=AsyncMock(return_value=creator_lookup))

    def __enter__(self) -> "_Recorder":
        self._patches = [
            patch.object(schedulerService.scheduleJobService, "cancel_for_task", new=self.cancel_for_task),
            patch.object(schedulerService, "ensure_job", new=self.ensure_job),
            patch.object(schedulerService, "gtAgentManager", new=self.agent_mgr),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc) -> None:
        for p in reversed(self._patches):
            p.stop()


# ---------------------------------------------------------------------------
# 正例：非创建人结单 / 取消 ⇒ 给创建人入一条 TODO_TASK 通知 job
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [TaskStatus.DONE, TaskStatus.CANCELLED])
async def test_terminal_notifies_creator_with_todo_task_job(status):
    """终态（DONE / CANCELLED）且操作者不是创建人 ⇒ 先取消旧 job，再给创建人入队通知 job。"""
    event = _event(ACTOR_ID, to_status=status)
    with _Recorder(creator_lookup=_creator(), cancel_result=2) as rec:
        await schedulerService._schedule_for_task_change(_task(status=status), event)

    rec.cancel_for_task.assert_awaited_once_with(TASK_ID)
    rec.ensure_job.assert_awaited_once()
    args = rec.ensure_job.call_args.args
    assert args[0] == CREATOR_ID
    assert args[1] == ScheduleJobType.TODO_TASK
    assert args[2].agent_task_id == TASK_ID
    # 触发事件原样带上（提示词里的「最近事件」就是它）
    assert rec.ensure_job.call_args.kwargs["task_event"] is event


async def test_cancel_for_task_runs_before_notify():
    """顺序钉死：先 `cancel_for_task` 清理旧 job，再给创建人入队（否则会被自己刚入队的 job 撞去重）。"""
    calls: list[str] = []
    with _Recorder(creator_lookup=_creator()) as rec:
        rec.cancel_for_task.side_effect = lambda *a, **kw: calls.append("cancel") or 0
        rec.ensure_job.side_effect = lambda *a, **kw: calls.append("ensure")
        await schedulerService._schedule_for_task_change(_task(), _event())

    assert calls == ["cancel", "ensure"]


# ---------------------------------------------------------------------------
# 反例：5 类不派发（每种都必须「取消旧 job 照做 / 不通知创建人」）
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_creator_own_action_does_not_notify_self():
    """反例 1（防自发自收）：创建人自己结单 / 取消 ⇒ 不再通知自己。"""
    with _Recorder(creator_lookup=_creator()) as rec:
        await schedulerService._schedule_for_task_change(_task(), _event(CREATOR_ID))

    rec.cancel_for_task.assert_awaited_once_with(TASK_ID)
    rec.ensure_job.assert_not_awaited()
    rec.agent_mgr.get_agent_by_id.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "creator_id",
    [int(SpecialAgent.OPERATOR.value), int(SpecialAgent.SYSTEM.value), None],
)
async def test_special_or_missing_creator_does_not_get_agent_job(creator_id):
    """反例 2：创建人是 Operator(-1) / SYSTEM(-2) / None ⇒ 不派 Agent 调度任务，也不查库。"""
    with _Recorder(creator_lookup=_creator()) as rec:
        await schedulerService._schedule_for_task_change(_task(creator_id=creator_id), _event())

    rec.cancel_for_task.assert_awaited_once_with(TASK_ID)
    rec.ensure_job.assert_not_awaited()
    rec.agent_mgr.get_agent_by_id.assert_not_awaited()


@pytest.mark.asyncio
async def test_offboard_creator_does_not_get_job():
    """反例 3：创建人已离职（OFF_BOARD）⇒ 跳过不派发。"""
    with _Recorder(creator_lookup=_creator(EmployStatus.OFF_BOARD)) as rec:
        await schedulerService._schedule_for_task_change(_task(), _event())

    rec.cancel_for_task.assert_awaited_once_with(TASK_ID)
    rec.ensure_job.assert_not_awaited()


@pytest.mark.asyncio
async def test_gone_creator_does_not_get_job():
    """反例 4：创建人记录已不存在（get_agent_by_id 返回 None）⇒ 跳过不派发。"""
    with _Recorder(creator_lookup=None) as rec:
        await schedulerService._schedule_for_task_change(_task(), _event())

    rec.ensure_job.assert_not_awaited()
    rec.agent_mgr.get_agent_by_id.assert_awaited_once_with(CREATOR_ID)


@pytest.mark.asyncio
async def test_reconcile_without_event_does_not_notify_creator():
    """反例 5：对账（`event=None`）不派发终态通知 —— 避免给历史 DONE 任务补建通知 job。"""
    with _Recorder(creator_lookup=_creator()) as rec:
        await schedulerService._schedule_for_task_change(_task(), None)

    rec.cancel_for_task.assert_awaited_once_with(TASK_ID)
    rec.ensure_job.assert_not_awaited()
    rec.agent_mgr.get_agent_by_id.assert_not_awaited()


@pytest.mark.asyncio
async def test_comment_event_on_terminal_task_does_not_notify_creator():
    """反例 6（BUG-709-1）：终态任务被追加评论（`to_status=None`，状态未变更）⇒ 整个终态分支都不进。

    终态任务仍允许 `comment`（唯一可对终态任务执行的动作），该事件不改变任务状态，
    不属于 §3「任务状态进入终态」的触发边界：
    - 不得再给创建人入队一条通知 job（会被再次误唤醒）；
    - 也不得 `cancel_for_task` —— 否则创建人那条还没被消费的通知 job 会被误取消，通知丢失。
    """
    with _Recorder(creator_lookup=_creator()) as rec:
        await schedulerService._schedule_for_task_change(_task(), _event(ACTOR_ID, to_status=None))

    rec.cancel_for_task.assert_not_awaited()
    rec.ensure_job.assert_not_awaited()
    rec.agent_mgr.get_agent_by_id.assert_not_awaited()
