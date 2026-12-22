"""调度任务（ScheduleJob）最小领域服务：纯持久化工作队列状态机。

严格零依赖其他业务 Service（不依赖 `roomService` / `taskService` / `agentService` / `agentActivityService`），
只负责 `schedule_jobs` 表的入队去重、状态迁移与队列查询：
1. **入队**：`enqueue_room_job` / `enqueue_task_job`
2. **单条迁移**：`get_job` / `claim_job` / `complete_job` / `cancel_job`
3. **批量迁移**：`mark_remaining_notified` / `consume_pending_notifications` /
   `transition_agent_jobs_status` / `cancel_for_task`
4. **只读查询**：`list_unfinished` / `pick_next_claimable` / `has_unfinished` /
   `get_active_agent_ids` / `get_running_room_id` / `list_unfinished_room_ids`
"""
from __future__ import annotations

import asyncio
import logging
import weakref
from typing import Sequence

from constants import ScheduleJobStatus, ScheduleJobType
from dal.db import gtScheduleJobManager
from dal.db.gtScheduleJobManager import (
    CLAIMABLE_JOB_STATUSES,
    UNFINISHED_JOB_STATUSES,
    job_agent_task_id,
    job_room_id,
)
from model.coreModel.jobModel import ScheduleJobData
from model.dbModel.gtAgentTaskEvent import GtAgentTaskEvent
from model.dbModel.gtScheduleJob import GtScheduleJob

logger = logging.getLogger(__name__)

#: 入队去重的串行化锁（每个事件循环一把，WeakKeyDictionary 随循环回收）。
_job_upsert_locks: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = (
    weakref.WeakKeyDictionary()
)


def _job_upsert_lock() -> asyncio.Lock:
    """取当前事件循环对应的入队串行锁（按循环隔离，避免跨循环复用）。"""
    loop = asyncio.get_running_loop()
    lock = _job_upsert_locks.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _job_upsert_locks[loop] = lock
    return lock


# ---------------------------------------------------------------------------
# 1. 入队（加锁去重 / 刷新）
# ---------------------------------------------------------------------------


async def _find_unfinished_job(
    agent_id: int,
    job_type: ScheduleJobType,
    job_data: ScheduleJobData,
) -> GtScheduleJob | None:
    candidates = await gtScheduleJobManager.get_jobs_by_status(
        agent_id, UNFINISHED_JOB_STATUSES, job_type=job_type,
    )
    for job in candidates:
        if job.job_type != job_type:
            continue
        if job_type == ScheduleJobType.ROOM_MESSAGE:
            if job_data.room_id is not None and job_room_id(job) == job_data.room_id:
                return job
        elif job_type == ScheduleJobType.TODO_TASK:
            if job_data.agent_task_id is not None and job_agent_task_id(job) == job_data.agent_task_id:
                return job
    return None


async def _enqueue_job(
    agent_id: int,
    job_type: ScheduleJobType,
    job_data: ScheduleJobData,
) -> GtScheduleJob | None:
    async with _job_upsert_lock():
        job: GtScheduleJob | None = await _find_unfinished_job(agent_id, job_type, job_data)

        if job is None:
            job = await gtScheduleJobManager.create_job(agent_id, job_type, job_data)
            logger.info(
                "新建调度任务: job_id=%s, agent_id=%s, job_type=%s, job_data=%s",
                job.id, agent_id, job_type.value, job_data,
            )
        elif job_type == ScheduleJobType.TODO_TASK and job_data.task_event_id is not None:
            job = await gtScheduleJobManager.update_job_data(job.id, job_data)

    return job


async def enqueue_room_job(agent_id: int, room_id: int) -> GtScheduleJob | None:
    """房间消息 job 去重入队（不拉起 Agent 消费协程）。"""
    return await _enqueue_job(
        agent_id,
        ScheduleJobType.ROOM_MESSAGE,
        ScheduleJobData(room_id=room_id),
    )


async def enqueue_task_job(
    agent_id: int,
    task_id: int,
    event: GtAgentTaskEvent | None = None,
) -> GtScheduleJob | None:
    """协作任务 job 去重入队（仅记录 task_id 与触发事件 id，不存储任何 prompt 文案）。"""
    job_data = ScheduleJobData(
        agent_task_id=task_id,
        task_event_id=event.id if event is not None else None,
    )
    return await _enqueue_job(agent_id, ScheduleJobType.TODO_TASK, job_data)


# ---------------------------------------------------------------------------
# 2. 单条状态迁移
# ---------------------------------------------------------------------------


async def get_job(job_id: int) -> GtScheduleJob | None:
    """按主键查询调度任务。"""
    return await gtScheduleJobManager.get_job(job_id)


async def claim_job(job: GtScheduleJob) -> GtScheduleJob | None:
    """认领一条 job：若已是 `RUNNING` 直接返回，否则原子 CAS 迁入 `RUNNING`（冲突返回 `None`）。"""
    if job.status == ScheduleJobStatus.RUNNING:
        return job
    return await gtScheduleJobManager.transition_job_status(
        job.id, job.status, ScheduleJobStatus.RUNNING,
    )


async def complete_job(job_id: int) -> GtScheduleJob | None:
    """原子 CAS 将 `RUNNING` job 迁入 `COMPLETED`（状态已变返回 `None`）。"""
    return await gtScheduleJobManager.transition_job_status(
        job_id, ScheduleJobStatus.RUNNING, ScheduleJobStatus.COMPLETED,
    )


async def cancel_job(job: GtScheduleJob, *, reason: str) -> GtScheduleJob | None:
    """原子 CAS 将 job 从当前状态迁入 `CANCELLED`。"""
    cancelled = await gtScheduleJobManager.transition_job_status(
        job.id, job.status, ScheduleJobStatus.CANCELLED, error_message=reason,
    )
    if cancelled is not None:
        logger.info(
            "调度任务已取消: agent_id=%s, job_id=%s, job_type=%s, reason=%s",
            job.agent_id, job.id, job.job_type.name, reason,
        )
    return cancelled


# ---------------------------------------------------------------------------
# 3. 批量状态迁移
# ---------------------------------------------------------------------------


async def mark_remaining_notified(agent_id: int, *, exclude_job_id: int) -> list[GtScheduleJob]:
    """取出除 `exclude_job_id` 外的其余未完成 job，并将其中的 `PENDING` 批量迁为 `NOTIFIED`。"""
    jobs = await gtScheduleJobManager.get_jobs_by_status(agent_id, UNFINISHED_JOB_STATUSES)
    remaining = [job for job in jobs if job.id != exclude_job_id]
    pending_ids = [job.id for job in remaining if job.status == ScheduleJobStatus.PENDING]
    if pending_ids:
        await gtScheduleJobManager.transition_status_bulk(
            pending_ids, ScheduleJobStatus.PENDING, ScheduleJobStatus.NOTIFIED,
        )
    return remaining


async def consume_pending_notifications(agent_id: int) -> list[GtScheduleJob]:
    """拉取运行中新增的 `PENDING` job 并批量迁为 `NOTIFIED`（避免重复通知）。"""
    pending_jobs = await gtScheduleJobManager.get_jobs_by_status(agent_id, (ScheduleJobStatus.PENDING,))
    if not pending_jobs:
        return []
    await gtScheduleJobManager.transition_status_bulk(
        [job.id for job in pending_jobs], ScheduleJobStatus.PENDING, ScheduleJobStatus.NOTIFIED,
    )
    return pending_jobs


async def transition_agent_jobs_status(
    agent_ids: Sequence[int],
    from_statuses: Sequence[ScheduleJobStatus],
    to_status: ScheduleJobStatus,
    *,
    error_message: str | None = None,
) -> int:
    """按 Agent 列表与源状态列表批量迁移 job 到目标状态，返回更新条数。"""
    return await gtScheduleJobManager.transition_agent_jobs_status(
        agent_ids, from_statuses, to_status, error_message=error_message,
    )


async def cancel_for_task(
    agent_task_id: int,
    *,
    reason: str = "task reached terminal state",
) -> int:
    """协作任务进入终态时，取消该任务名下尚未被认领（PENDING / NOTIFIED）的 job。"""
    return await gtScheduleJobManager.cancel_unclaimed_jobs_for_task(
        agent_task_id, error_message=reason,
    )


# ---------------------------------------------------------------------------
# 4. 只读查询
# ---------------------------------------------------------------------------


async def list_unfinished(agent_id: int) -> list[GtScheduleJob]:
    """返回本人全部未完成 job（按 `id ASC`）。"""
    return await gtScheduleJobManager.get_jobs_by_status(agent_id, UNFINISHED_JOB_STATUSES)


async def pick_next_claimable(agent_id: int) -> GtScheduleJob | None:
    """取队首应处理的 job：优先已有 `RUNNING`，否则最早的可认领 job（`PENDING/NOTIFIED/FAILED`）。"""
    jobs = await gtScheduleJobManager.get_jobs_by_status(agent_id, UNFINISHED_JOB_STATUSES)
    if not jobs:
        return None
    running = [j for j in jobs if j.status == ScheduleJobStatus.RUNNING]
    if running:
        return running[0]
    return next((j for j in jobs if j.status in CLAIMABLE_JOB_STATUSES), None)


async def has_unfinished(agent_id: int) -> bool:
    """Agent 是否仍有未完成（PENDING / NOTIFIED / RUNNING / FAILED）的调度任务。"""
    return await gtScheduleJobManager.has_unfinished_job(agent_id)


async def get_active_agent_ids(agent_ids: list[int]) -> set[int]:
    """批量返回存在未完成调度任务的 agent_id 集合。"""
    return await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs(agent_ids)


async def get_running_room_id(agent_id: int) -> int | None:
    """取 Agent 当前 RUNNING job 关联的第一个房间 id（无则返回 None）。"""
    for job in await gtScheduleJobManager.get_running_jobs(agent_id):
        rid = job_room_id(job)
        if rid is not None:
            return rid
    return None


async def list_unfinished_room_ids(agent_id: int) -> list[int]:
    """取 Agent 全部未完成 job 涉及的房间 id 列表（保序去重）。"""
    jobs = await gtScheduleJobManager.get_jobs_by_status(agent_id, UNFINISHED_JOB_STATUSES)
    room_ids: list[int] = []
    for job in jobs:
        rid = job_room_id(job)
        if rid is not None and rid not in room_ids:
            room_ids.append(rid)
    return room_ids
