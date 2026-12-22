"""`schedule_jobs` DAL 回归测试：B318 启动恢复用的批量查询。

被测对象：`gtScheduleJobManager.get_agent_ids_with_unfinished_jobs(agent_ids)`。

**为什么必须跑真实 SQL 而不是断言查询表达式**：
它的语义是「未完成 = PENDING / RUNNING / FAILED」，而 `COMPLETED` / `CANCELLED`
必须被排除。写成表达式断言时，「漏掉 FAILED」和「把 COMPLETED 也算进来」两类错
在形状上都很像对的（`status.in_([...])` 换个元素就行），只有真跑一遍才能证伪。

**为什么要一次 DISTINCT 批量查询**：启动恢复阶段 2 要按 Agent 维度判断 n 个 Agent
是否需要拉起消费协程；逐个 `has_consumable_job` 是 n 次往返，且口径还不同
（那个函数把 FAILED 视为不可消费，与启动期「FAILED 也要重跑」正好相反）。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from constants import ScheduleJobStatus, ScheduleJobType
from dal.db import gtScheduleJobManager
from model.coreModel.jobModel import ScheduleJobData
from model.dbModel.base import bind_database, unbind_database
from model.dbModel.gtScheduleJob import GtScheduleJob
from service.ormService import AioSqliteDatabase

from container_db_schema import migrate_all


@pytest.fixture
async def job_db(tmp_path):
    """临时文件库（跑全量迁移）+ 异步连接；`:memory:` 在连接池下每连接独立，用不了。"""
    db_path = Path(tmp_path) / "schedule_jobs.db"
    migrate_all(db_path, workspace_root=tmp_path)

    db = AioSqliteDatabase(str(db_path), pool_params={"timeout": 30})
    bind_database(db)
    await db.aio_connect()
    try:
        yield db
    finally:
        await db.aio_close()
        unbind_database()


async def _seed(rows: list[tuple[int, ScheduleJobStatus]]) -> None:
    """按 (agent_id, status) 造调度任务记录。"""
    for agent_id, status in rows:
        await GtScheduleJob.aio_create(
            agent_id=agent_id,
            job_type=ScheduleJobType.ROOM_MESSAGE,
            job_data={"room_id": 1},
            status=status,
        )


async def test_pending_running_failed_all_count_as_unfinished(job_db):
    """PENDING / RUNNING / FAILED 三种都必须命中（FAILED 是 B318 要重跑的那一类）。"""
    await _seed([
        (1, ScheduleJobStatus.PENDING),
        (2, ScheduleJobStatus.RUNNING),
        (3, ScheduleJobStatus.FAILED),
    ])

    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([1, 2, 3]) == {1, 2, 3}


async def test_completed_and_cancelled_agents_are_excluded(job_db):
    """只剩 COMPLETED / CANCELLED 的 Agent 不得被拉起（否则每次启动都白转一圈 ACTIVE→IDLE）。"""
    await _seed([
        (1, ScheduleJobStatus.COMPLETED),
        (2, ScheduleJobStatus.CANCELLED),
        (3, ScheduleJobStatus.PENDING),
    ])

    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([1, 2, 3]) == {3}


async def test_agent_without_any_record_is_excluded(job_db):
    """完全没有调度记录的 Agent 不返回。"""
    await _seed([(1, ScheduleJobStatus.PENDING)])

    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([1, 99]) == {1}


async def test_result_is_scoped_to_the_given_agent_ids(job_db):
    """入参之外的 Agent 即使有未完成任务也不能出现在结果里（防「宁多勿少」式扩大）。"""
    await _seed([
        (1, ScheduleJobStatus.PENDING),
        (2, ScheduleJobStatus.FAILED),
    ])

    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([1]) == {1}


async def test_multiple_jobs_per_agent_are_deduplicated(job_db):
    """同一 Agent 多条未完成任务只返回一次（`SELECT DISTINCT` 的去重语义）。"""
    await _seed([
        (1, ScheduleJobStatus.PENDING),
        (1, ScheduleJobStatus.FAILED),
        (1, ScheduleJobStatus.RUNNING),
    ])

    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([1]) == {1}


async def test_empty_input_returns_empty_set_without_query(job_db):
    """空入参直接返回空集合：`id IN ()` 是非法 SQL，提前返回才不会在恢复期炸库。"""
    await _seed([(1, ScheduleJobStatus.PENDING)])

    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([]) == set()


# ── #491：`has_unfinished_room_job` / `job_room_id`（wait_idle 的判据数据源）──
#
# 这两个函数的错法都很安静：漏判 ⇒ `wait_idle` 返回「假 idle」⇒ #446 那条
# 「断言房间第 N 条消息」的 flaky 原样复发，而且表现为「偶尔还红」。
# 所以必须真跑 SQL，覆盖：int / 字符串 room_id、缺失 room_id、别的房间、
# 以及只有 COMPLETED 时不得误判为未完成。


async def test_room_job_detected_for_int_and_string_room_id(job_db):
    """int 与字符串两种写法都必须命中：`"7"` 漏判就是假 idle。"""
    await GtScheduleJob.aio_create(
        agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 7},
        status=ScheduleJobStatus.PENDING,
    )
    await GtScheduleJob.aio_create(
        agent_id=2, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": "8"},
        status=ScheduleJobStatus.RUNNING,
    )

    assert await gtScheduleJobManager.has_unfinished_room_job(7) is True
    assert await gtScheduleJobManager.has_unfinished_room_job(8) is True


async def test_room_job_not_detected_for_other_room(job_db):
    """别的房间的任务不得算到本房间头上。"""
    await GtScheduleJob.aio_create(
        agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 11},
        status=ScheduleJobStatus.PENDING,
    )

    assert await gtScheduleJobManager.has_unfinished_room_job(11) is True
    assert await gtScheduleJobManager.has_unfinished_room_job(12) is False


async def test_room_scoped_job_without_room_id_is_treated_as_busy(job_db):
    """**fail-safe**：房间类任务取不到 `room_id` ⇒ 按「无法证明空闲」处理，不得返回空闲。

    退化方向必须是「宁可超时，不可假 idle」：`schedule_jobs` 没有 room_id 列，房间信息
    在 `job_data["room_id"]`；哪天这个字段改名/写脏，若这里判成「没有本房间的 job」，
    `wait_idle` 会静默退化成「永远 idle」，把 flaky 藏回去而不是暴露出来。
    """
    await GtScheduleJob.aio_create(
        agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE,
        job_data={"roomId": 7},   # 故意写错字段名
        status=ScheduleJobStatus.PENDING,
    )

    assert await gtScheduleJobManager.has_unfinished_room_job(7) is True
    assert await gtScheduleJobManager.has_unfinished_room_job(8) is True


async def test_non_room_scoped_job_is_ignored(job_db):
    """`TODO_TASK` 天生不含 room_id（只有 `agent_task_id`）⇒ 与房间判定无关，不算误判。"""
    await GtScheduleJob.aio_create(
        agent_id=1, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 99},
        status=ScheduleJobStatus.PENDING,
    )

    assert await gtScheduleJobManager.has_unfinished_room_job(1) is False


async def test_room_job_ignores_finished_statuses(job_db):
    """只剩 COMPLETED / CANCELLED / FAILED 时房间算「已停」：FAILED 不再有消费者会跑。"""
    for agent_id, status in (
        (1, ScheduleJobStatus.COMPLETED),
        (2, ScheduleJobStatus.CANCELLED),
        (3, ScheduleJobStatus.FAILED),
    ):
        await GtScheduleJob.aio_create(
            agent_id=agent_id, job_type=ScheduleJobType.ROOM_MESSAGE,
            job_data={"room_id": 21}, status=status,
        )

    assert await gtScheduleJobManager.has_unfinished_room_job(21) is False


def test_job_room_id_tolerates_dirty_job_data():
    """`job_room_id` 对脏数据只返回 None，不抛异常（它跑在每次轮询的热路径上）。"""
    def _job(job_data):  # 只用到 `job_data` 字段
        return GtScheduleJob(agent_id=1, job_data=job_data)

    assert gtScheduleJobManager.job_room_id(_job({"room_id": 5})) == 5
    assert gtScheduleJobManager.job_room_id(_job({"room_id": "5"})) == 5
    assert gtScheduleJobManager.job_room_id(_job({"room_id": None})) is None
    assert gtScheduleJobManager.job_room_id(_job({"room_id": "abc"})) is None
    assert gtScheduleJobManager.job_room_id(_job({})) is None
    assert gtScheduleJobManager.job_room_id(_job(None)) is None


# ── #656（T1）：`NOTIFIED` 状态统一未完成口径 + 新增 DAL 能力 ──
#
# `NOTIFIED`（已通知待认领）是这一轮新增的状态。它的错法非常安静：
# 任何一处「未完成」查询漏掉它，已通知但还没被认领的 job 就会被当成已完成——
# Agent 不再被拉起、去重也会重复建 job，消息/任务静默丢失。
# 所以下面每一条都**真跑 SQL**，把状态枚举、排序、CAS、合并刷新逐项钉死。

async def _seed_job(
    *,
    agent_id: int = 1,
    job_type: ScheduleJobType = ScheduleJobType.ROOM_MESSAGE,
    job_data: ScheduleJobData | dict | None = None,
    status: ScheduleJobStatus = ScheduleJobStatus.PENDING,
) -> GtScheduleJob:
    data = job_data if job_data is not None else {"room_id": 1}
    raw_ref = (
        (data.room_id if job_type == ScheduleJobType.ROOM_MESSAGE else data.agent_task_id)
        if isinstance(data, ScheduleJobData)
        else data.get("room_id" if job_type == ScheduleJobType.ROOM_MESSAGE else "agent_task_id")
    )
    ref_id = int(raw_ref) if raw_ref is not None else None
    return await GtScheduleJob.aio_create(
        agent_id=agent_id,
        job_type=job_type,
        ref_id=ref_id,
        job_data=data,
        status=status,
    )


async def test_notified_counts_as_unfinished_for_agent_level_queries(job_db):
    """只有 NOTIFIED 的 Agent 也必须算「有未完成 job」：拉起/续起/首条查询/未认领查询全都要命中。"""
    job = await _seed_job(agent_id=1, status=ScheduleJobStatus.NOTIFIED)

    assert await gtScheduleJobManager.has_unfinished_job(1) is True
    assert await gtScheduleJobManager.get_agent_ids_with_unfinished_jobs([1, 2]) == {1}
    first = await gtScheduleJobManager.get_first_unfinished_job(1)
    assert first is not None and first.id == job.id
    first_unclaimed = await gtScheduleJobManager.get_first_unclaimed_job(1)
    assert first_unclaimed is not None and first_unclaimed.id == job.id


async def test_notified_room_job_counts_for_room_level_queries(job_db):
    """NOTIFIED 的房间 job 算房间仍忙碌（防假 idle）。"""
    await _seed_job(
        agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 7},
        status=ScheduleJobStatus.NOTIFIED,
    )

    assert await gtScheduleJobManager.has_unfinished_room_job(7) is True
    assert await gtScheduleJobManager.has_unfinished_room_job(8) is False


async def test_get_first_unfinished_job_orders_purely_by_id(job_db):
    """按纯 `id ASC` 混排（不再 job_type 优先）：先到的 TODO_TASK 必须早于后到的 ROOM_MESSAGE。"""
    todo = await _seed_job(
        agent_id=1, job_type=ScheduleJobType.TODO_TASK,
        job_data={"agent_task_id": 5}, status=ScheduleJobStatus.NOTIFIED,
    )
    room = await _seed_job(
        agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE,
        job_data={"room_id": 3}, status=ScheduleJobStatus.PENDING,
    )
    assert room.id > todo.id

    first = await gtScheduleJobManager.get_first_unfinished_job(1)
    assert first is not None and first.id == todo.id

    # 首条被确认后，下一条才轮到后到的 ROOM_MESSAGE（混合状态也按 id 续排）
    assert await gtScheduleJobManager.transition_job_status(
        todo.id, ScheduleJobStatus.NOTIFIED, ScheduleJobStatus.COMPLETED,
    ) is not None
    second = await gtScheduleJobManager.get_first_unfinished_job(1)
    assert second is not None and second.id == room.id


async def test_get_first_unclaimed_job_skips_claimed_ones(job_db):
    """`get_first_unclaimed_job` 跳过 RUNNING / COMPLETED / CANCELLED，取最早一条 PENDING/NOTIFIED/FAILED。"""
    running = await _seed_job(agent_id=1, job_data={"room_id": 1}, status=ScheduleJobStatus.RUNNING)
    notified = await _seed_job(agent_id=1, job_data={"room_id": 2}, status=ScheduleJobStatus.NOTIFIED)
    pending = await _seed_job(agent_id=1, job_data={"room_id": 3}, status=ScheduleJobStatus.PENDING)
    assert running.id < notified.id < pending.id

    first = await gtScheduleJobManager.get_first_unclaimed_job(1)
    assert first is not None and first.id == notified.id

    await gtScheduleJobManager.update_job_status(notified.id, ScheduleJobStatus.COMPLETED)
    assert (await gtScheduleJobManager.get_first_unclaimed_job(1)).id == pending.id

    # FAILED 也在可认领之列（被打断的 job 要能重新认领重跑）
    await gtScheduleJobManager.update_job_status(pending.id, ScheduleJobStatus.FAILED)
    assert (await gtScheduleJobManager.get_first_unclaimed_job(1)).id == pending.id
    assert await gtScheduleJobManager.get_first_unclaimed_job(2) is None


async def test_get_jobs_by_status_filters_and_orders(job_db):
    """按状态 + 可选 job_type 过滤，结果按 `id ASC`；空状态列表不得发 `IN ()`。"""
    p1 = await _seed_job(agent_id=1, job_data={"room_id": 1}, status=ScheduleJobStatus.PENDING)
    n1 = await _seed_job(agent_id=1, job_data={"room_id": 2}, status=ScheduleJobStatus.NOTIFIED)
    await _seed_job(agent_id=1, job_data={"room_id": 3}, status=ScheduleJobStatus.COMPLETED)
    t1 = await _seed_job(
        agent_id=1, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 7},
        status=ScheduleJobStatus.NOTIFIED,
    )
    await _seed_job(agent_id=2, job_data={"room_id": 1}, status=ScheduleJobStatus.PENDING)

    unfinished = await gtScheduleJobManager.get_jobs_by_status(
        1, gtScheduleJobManager.UNFINISHED_JOB_STATUSES,
    )
    assert [j.id for j in unfinished] == [p1.id, n1.id, t1.id]

    only_notified = await gtScheduleJobManager.get_jobs_by_status(
        1, [ScheduleJobStatus.NOTIFIED],
    )
    assert [j.id for j in only_notified] == [n1.id, t1.id]

    todo_only = await gtScheduleJobManager.get_jobs_by_status(
        1, list(gtScheduleJobManager.UNFINISHED_JOB_STATUSES), job_type=ScheduleJobType.TODO_TASK,
    )
    assert [j.id for j in todo_only] == [t1.id]

    assert await gtScheduleJobManager.get_jobs_by_status(1, []) == []


async def test_has_unfinished_job_is_agent_scoped(job_db):
    """`has_unfinished_job` 只看自己的 job；已完成/已取消不算。"""
    await _seed_job(agent_id=1, status=ScheduleJobStatus.COMPLETED)
    await _seed_job(agent_id=1, status=ScheduleJobStatus.CANCELLED)
    await _seed_job(agent_id=2, status=ScheduleJobStatus.NOTIFIED)

    assert await gtScheduleJobManager.has_unfinished_job(1) is False
    assert await gtScheduleJobManager.has_unfinished_job(2) is True


async def test_transition_status_bulk_cas_semantics(job_db):
    """批量 CAS：只改「仍是 from_status」的行，返回实际条数；空列表/全不匹配返回 0。"""
    a = await _seed_job(agent_id=1, status=ScheduleJobStatus.PENDING)
    b = await _seed_job(agent_id=1, status=ScheduleJobStatus.PENDING)
    c = await _seed_job(agent_id=1, status=ScheduleJobStatus.RUNNING)

    assert await gtScheduleJobManager.transition_status_bulk(
        [a.id, b.id, c.id], ScheduleJobStatus.PENDING, ScheduleJobStatus.NOTIFIED,
    ) == 2
    assert await gtScheduleJobManager.get_job(a.id) is not None
    assert (await gtScheduleJobManager.get_job(a.id)).status == ScheduleJobStatus.NOTIFIED
    assert (await gtScheduleJobManager.get_job(b.id)).status == ScheduleJobStatus.NOTIFIED
    assert (await gtScheduleJobManager.get_job(c.id)).status == ScheduleJobStatus.RUNNING

    # 重复迁移：已不是 NOTIFIED 的不再命中
    assert await gtScheduleJobManager.transition_status_bulk(
        [a.id, b.id], ScheduleJobStatus.PENDING, ScheduleJobStatus.NOTIFIED,
    ) == 0
    assert await gtScheduleJobManager.transition_status_bulk(
        [], ScheduleJobStatus.PENDING, ScheduleJobStatus.NOTIFIED,
    ) == 0
    # 已通知但未认领的 job 也能迁 RUNNING（恢复/认领路径可用）
    assert await gtScheduleJobManager.transition_status_bulk(
        [a.id], ScheduleJobStatus.NOTIFIED, ScheduleJobStatus.RUNNING,
    ) == 1
    assert (await gtScheduleJobManager.get_job(a.id)).status == ScheduleJobStatus.RUNNING


async def test_update_job_data_merges_patch_and_keeps_locator_keys(job_db):
    """更新 job_data 按字段合并：只覆盖非空字段，`agent_task_id` 这类定位键不得被抹掉。"""
    job = await _seed_job(
        agent_id=1,
        job_type=ScheduleJobType.TODO_TASK,
        job_data=ScheduleJobData(agent_task_id=7, task_event_id=10),
        status=ScheduleJobStatus.NOTIFIED,
    )

    updated = await gtScheduleJobManager.update_job_data(job.id, ScheduleJobData(task_event_id=20))
    assert updated is not None
    assert updated.job_data.to_json() == {"agent_task_id": 7, "task_event_id": 20}

    # 落库（不是只改了内存对象）
    reloaded = await gtScheduleJobManager.get_job(job.id)
    assert reloaded is not None and reloaded.job_data.agent_task_id == 7
    assert reloaded.job_data.task_event_id == 20

    assert await gtScheduleJobManager.update_job_data(99999, ScheduleJobData(task_event_id=1)) is None


async def test_cancel_unclaimed_jobs_for_task_only_touches_unclaimed_of_that_task(job_db):
    """任务终态：只取消该任务名下未认领（PENDING/NOTIFIED）的 job；RUNNING/别的任务/别的类型不动。"""
    pending = await _seed_job(
        agent_id=1, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 99},
        status=ScheduleJobStatus.PENDING,
    )
    notified = await _seed_job(
        agent_id=2, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": "99"},
        status=ScheduleJobStatus.NOTIFIED,
    )
    running = await _seed_job(
        agent_id=3, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 99},
        status=ScheduleJobStatus.RUNNING,
    )
    other_task = await _seed_job(
        agent_id=4, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 100},
        status=ScheduleJobStatus.PENDING,
    )
    room_job = await _seed_job(
        agent_id=5, job_type=ScheduleJobType.ROOM_MESSAGE,
        job_data={"room_id": 1, "agent_task_id": 99}, status=ScheduleJobStatus.PENDING,
    )

    assert await gtScheduleJobManager.cancel_unclaimed_jobs_for_task(999) == 0
    assert await gtScheduleJobManager.cancel_unclaimed_jobs_for_task(99) == 2

    for job, expected in (
        (pending, ScheduleJobStatus.CANCELLED),
        (notified, ScheduleJobStatus.CANCELLED),
        (running, ScheduleJobStatus.RUNNING),
        (other_task, ScheduleJobStatus.PENDING),
        (room_job, ScheduleJobStatus.PENDING),
    ):
        row = await gtScheduleJobManager.get_job(job.id)
        assert row is not None and row.status == expected, job.id

    cancelled = await gtScheduleJobManager.get_job(pending.id)
    assert cancelled is not None and cancelled.error_message

    # 幂等：再取消一次没有可取消的行
    assert await gtScheduleJobManager.cancel_unclaimed_jobs_for_task(99) == 0


async def test_transition_agent_jobs_status_updates_only_matching_agent_and_status(job_db):
    """按 agent_id + from_status 批量原子迁移，不误伤其他 agent 或其他状态。"""
    target1 = await _seed_job(agent_id=1, status=ScheduleJobStatus.FAILED)
    target2 = await _seed_job(agent_id=1, status=ScheduleJobStatus.FAILED)
    pending_same_agent = await _seed_job(agent_id=1, status=ScheduleJobStatus.PENDING)
    other_agent = await _seed_job(agent_id=2, status=ScheduleJobStatus.FAILED)

    moved = await gtScheduleJobManager.transition_agent_jobs_status(
        [1], [ScheduleJobStatus.FAILED], ScheduleJobStatus.RUNNING, error_message="resumed",
    )

    assert moved == 2
    assert (await gtScheduleJobManager.get_job(target1.id)).status == ScheduleJobStatus.RUNNING
    assert (await gtScheduleJobManager.get_job(target2.id)).status == ScheduleJobStatus.RUNNING
    assert (await gtScheduleJobManager.get_job(pending_same_agent.id)).status == ScheduleJobStatus.PENDING
    assert (await gtScheduleJobManager.get_job(other_agent.id)).status == ScheduleJobStatus.FAILED


async def test_find_unfinished_and_next_claimable_job(job_db):
    """`find_unfinished_job` 按 (agent_id, job_type, ref_id) 命中未完成态；`get_next_claimable_job` 优先 RUNNING。"""
    completed = await _seed_job(agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 10}, status=ScheduleJobStatus.COMPLETED)
    pending = await _seed_job(agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 11}, status=ScheduleJobStatus.PENDING)
    running = await _seed_job(agent_id=1, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 22}, status=ScheduleJobStatus.RUNNING)

    assert await gtScheduleJobManager.find_unfinished_job(1, ScheduleJobType.ROOM_MESSAGE, 10) is None
    assert (await gtScheduleJobManager.find_unfinished_job(1, ScheduleJobType.ROOM_MESSAGE, 11)).id == pending.id
    assert (await gtScheduleJobManager.find_unfinished_job(1, ScheduleJobType.TODO_TASK, 22)).id == running.id
    assert completed.id != pending.id

    assert (await gtScheduleJobManager.get_next_claimable_job(1)).id == running.id
    assert await gtScheduleJobManager.get_next_claimable_job(99) is None


async def test_room_id_queries_with_ref_id(job_db):
    """`get_running_room_id` 取 RUNNING 房间，`list_unfinished_room_ids` 按 id ASC 保序去重。"""
    await _seed_job(agent_id=1, job_type=ScheduleJobType.TODO_TASK, job_data={"agent_task_id": 5}, status=ScheduleJobStatus.RUNNING)
    await _seed_job(agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 11}, status=ScheduleJobStatus.PENDING)
    await _seed_job(agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 11}, status=ScheduleJobStatus.NOTIFIED)
    await _seed_job(agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 22}, status=ScheduleJobStatus.RUNNING)
    await _seed_job(agent_id=1, job_type=ScheduleJobType.ROOM_MESSAGE, job_data={"room_id": 33}, status=ScheduleJobStatus.COMPLETED)

    assert await gtScheduleJobManager.get_running_room_id(1) == 22
    assert await gtScheduleJobManager.list_unfinished_room_ids(1) == [11, 22]
