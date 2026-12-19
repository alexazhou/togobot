from __future__ import annotations

from typing import Sequence

from constants import ScheduleJobStatus, ScheduleJobType
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtScheduleJob import GtScheduleJob

#: 「未完成 job」的统一定义（step2_technical.md §2）：PENDING（已创建未通知）、
#: NOTIFIED（已通知待认领）、RUNNING（已认领处理中）、FAILED（被打断待重跑）。
#: 去重、拉起、续起、结束判定必须共用这一个口径——**漏掉 NOTIFIED 会让「已通知但
#: 还没认领」的 job 被当成已完成**（Agent 不再被拉起，消息/任务就此静默丢失）。
UNFINISHED_JOB_STATUSES: tuple[ScheduleJobStatus, ...] = (
    ScheduleJobStatus.PENDING,
    ScheduleJobStatus.NOTIFIED,
    ScheduleJobStatus.RUNNING,
    ScheduleJobStatus.FAILED,
)

#: 「未认领」= 还没被 `claim_job` 认领，只包含 PENDING / NOTIFIED。
#: 用于「任务进终态时取消未认领 job」等只该作用于未认领态的批量操作。
UNCLAIMED_JOB_STATUSES: tuple[ScheduleJobStatus, ...] = (
    ScheduleJobStatus.PENDING,
    ScheduleJobStatus.NOTIFIED,
)

#: 「可被认领」= 未认领的两种状态 + 被打断待重跑的 FAILED（`claim_job` 的 CAS 会迁回 RUNNING）。
CLAIMABLE_JOB_STATUSES: tuple[ScheduleJobStatus, ...] = (
    ScheduleJobStatus.PENDING,
    ScheduleJobStatus.NOTIFIED,
    ScheduleJobStatus.FAILED,
)


async def create_job(
    agent_id: int,
    job_type: ScheduleJobType,
    task_data: dict,
) -> GtScheduleJob:
    """创建 Agent 调度任务记录。"""
    job = GtScheduleJob(
        agent_id=agent_id,
        job_type=job_type,
        task_data=task_data,
        status=ScheduleJobStatus.PENDING,
    )
    await job.aio_save()
    return job


async def has_pending_room_job(
    agent_id: int,
    room_id: int,
    *,
    include_failed: bool = False,
) -> bool:
    """检查 Agent 是否已存在同房间的未完成调度任务（PENDING / NOTIFIED，可含 FAILED）。

    `NOTIFIED` 也是「还没被认领」：已通知 Agent 但尚未 `claim_job` 的房间 job 若不算命中，
    再次收到房间事件时会重复新建，Agent 的收件箱里就会出现同一房间的两条 job。

    Args:
        include_failed: 为 True 时，也将 FAILED 任务计入检查范围（用于防止重复创建任务）。
    """
    statuses = [ScheduleJobStatus.PENDING, ScheduleJobStatus.NOTIFIED]
    if include_failed:
        statuses.append(ScheduleJobStatus.FAILED)
    jobs = await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status.in_(statuses),  # type: ignore[attr-defined]
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_execute()
    )
    return any(job_room_id(job) == room_id for job in jobs)


def job_room_id(job: GtScheduleJob) -> int | None:
    """从 `task_data` 里取出该 job 所属的房间 id；不含房间信息时返回 None。

    房间信息在 JSON 的 `task_data["room_id"]`（`schedule_jobs` 没有 room_id 列）。
    取值做 **int 容错**：历史数据 / 手工写入可能是字符串 `"12"`，直接与 int 比较会漏判，
    而「漏判」在这里等价于「假 idle」，正是这个函数最不能犯的错。
    非数字或缺失一律视为「与任何房间无关」，不参与房间维度判定（如 `TODO_TASK`
    只有 `agent_task_id`）。
    """
    raw = (job.task_data or {}).get("room_id")
    if raw is None:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def job_agent_task_id(job: GtScheduleJob) -> int | None:
    """从 `task_data` 里取出该 job 对应的协作任务 id；不含时返回 None。

    与 `job_room_id` 同款 **int 容错**：JSON 里历史/手工写入可能是字符串 `"12"`，
    直接与 int 比较会漏判，而漏判在这里等价于「任务终态时该取消的 job 没取消」。
    """
    raw = (job.task_data or {}).get("agent_task_id")
    if raw is None:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


#: 「按房间归属」的任务类型。只有这类任务的 `task_data` 里**必须**带 `room_id`；
#: 其余类型（如 `TODO_TASK` 只带 `agent_task_id`）与房间无关，不参与房间维度判定。
_ROOM_SCOPED_JOB_TYPES = (ScheduleJobType.ROOM_MESSAGE,)


async def has_unfinished_room_job(room_id: int) -> bool:
    """检查房间是否存在未完成（PENDING / NOTIFIED / RUNNING）的调度任务。

    与 `has_pending_room_job` 的区别：那个按 **agent** 维度查未认领（PENDING / NOTIFIED），
    这里是按 **room** 维度查「还没被消费完」的任务（含已在执行的 RUNNING）。
    用途是 `wait_idle` 判定「房间确实停下来了」：只看房间状态 IDLE 不够——
    消息入库到 job 被消费之间存在「状态已回 IDLE、job 还在队列里」的空隙。

    **退化方向必须是「宁可超时，不可假 idle」**：房间类任务（`ROOM_MESSAGE`）如果
    `task_data` 里取不到 `room_id`（字段改名、脏数据），一律按**无法证明空闲**返回
    True。否则哪天字段改名，本函数会静默退化成「永远空闲」，把 flaky 藏回去而不是
    暴露出来。反过来，与房间无关的任务类型（`TODO_TASK` 等）按定义被排除，
    不算误判——它们本来就不描述房间回合。

    成本：取回 PENDING/NOTIFIED/RUNNING 候选行后在内存按房间过滤（`schedule_jobs` 无 room_id 列，
    与既有实现同款）。实测最坏（全扫、未命中）5k/20k/50k 候选行 ≈ 0.7 / 2.7 / 7.0 ms
    （sqlite+json 代理测量，不含 ORM 开销）。
    """
    jobs = await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.status.in_(  # type: ignore[attr-defined]
                [
                    ScheduleJobStatus.PENDING,
                    ScheduleJobStatus.NOTIFIED,
                    ScheduleJobStatus.RUNNING,
                ]
            ),
        )
        .aio_execute()
    )
    for job in jobs:
        if job.job_type not in _ROOM_SCOPED_JOB_TYPES:
            continue
        parsed_room_id = job_room_id(job)
        if parsed_room_id is None or parsed_room_id == room_id:
            return True   # 取不出房间 ⇒ 无法证明本房间空闲，按忙碌处理
    return False


async def get_first_unfinished_job(agent_id: int) -> GtScheduleJob | None:
    """获取 Agent 最早的未完成调度任务。

    未完成任务定义为 PENDING / NOTIFIED / RUNNING / FAILED。
    排序规则：**纯 `id ASC`**（= 到达先后，先到先处理）——不再按 `job_type` 优先：
    新方案里一次行动会清空整个队列，Agent 自己 `claim_job` 决定先处理哪条，
    「消息一定先于协作任务」的隐含优先级已不存在（step2_technical.md §3.3）。
    """
    return await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status.in_(UNFINISHED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_first()
    )


async def has_unfinished_job(agent_id: int) -> bool:
    """Agent 是否还有未完成（PENDING / NOTIFIED / RUNNING / FAILED）的调度任务。

    消费循环的循环条件、`confirm_job` 后的结束判定、拉起前的「队列空不拉起」判定
    统一用这一个口径（step2_technical.md §2）。
    """
    row = await (
        GtScheduleJob
        .select(GtScheduleJob.id)
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status.in_(UNFINISHED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .aio_first()
    )
    return row is not None


async def get_jobs_by_status(
    agent_id: int,
    statuses: Sequence[ScheduleJobStatus],
    *,
    job_type: ScheduleJobType | None = None,
) -> list[GtScheduleJob]:
    """按状态取 Agent 的调度任务，按 `id ASC`（到达先后）排序。

    `statuses` 传空序列时直接返回空列表（`IN ()` 是非法 SQL）。
    `job_type` 可选：只要某一类 job 时传入（如人工停止时只收尾房间 job）。
    """
    if not statuses:
        return []
    query = (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status.in_(list(statuses)),  # type: ignore[attr-defined]
        )
    )
    if job_type is not None:
        query = query.where(GtScheduleJob.job_type == job_type)
    return await query.order_by(GtScheduleJob.id.asc()).aio_execute()  # type: ignore[attr-defined]


async def get_first_unclaimed_job(agent_id: int) -> GtScheduleJob | None:
    """取 Agent 最早一条尚未被认领的 job（PENDING / NOTIFIED / FAILED），按 `id ASC`。

    `FAILED` 也在此列：被打断的 job 需要被重新认领重跑（`claim_job` 的 CAS 迁回 RUNNING）。
    """
    return await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status.in_(CLAIMABLE_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_first()
    )


async def has_consumable_job(agent_id: int) -> bool:
    """检查 Agent 是否仍有未完成调度任务（决定消费循环是否要自动续起）。

    直接委托 `has_unfinished_job`：旧实现只看「首条是否为 PENDING」，
    会把 `NOTIFIED`（已通知待认领）和 `RUNNING`（意外退出时还在飞）判成「没活了」，
    于是 Agent 正常退出后不再被拉起，队列里剩下的 job 就静默搁置了
    （step2_technical.md §3.5）。
    """
    return await has_unfinished_job(agent_id)


async def get_agent_ids_with_unfinished_jobs(agent_ids: list[int]) -> set[int]:
    """批量返回存在未完成调度任务（PENDING / NOTIFIED / RUNNING / FAILED）的 agent_id 集合。

    启动/重载恢复阶段 2 用：一次 `SELECT DISTINCT agent_id` 取代 n 次单 Agent 往返查询，
    把「哪些 Agent 还需要拉起消费协程」的判断压到一次数据库往返（B318）。
    FAILED 计入未完成，是因为进程重启/热重载打断的在飞任务需要被自动续跑。
    """
    if not agent_ids:
        return set()
    rows = await (
        GtScheduleJob
        .select(GtScheduleJob.agent_id)
        .distinct()
        .where(
            GtScheduleJob.agent_id.in_(agent_ids),  # type: ignore[attr-defined]
            GtScheduleJob.status.in_(UNFINISHED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )
    return {row.agent_id for row in rows}


async def has_pending_collaboration_job(agent_id: int, agent_task_id: int) -> bool:
    """检查是否已存在对应 agent_task_id 的未认领（PENDING / NOTIFIED）TODO_TASK 调度记录（幂等检查）。

    `NOTIFIED` 计入命中：已通知但还没被认领的协作任务 job 若不算，重复事件会再建一条。
    """
    jobs = await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.job_type == ScheduleJobType.TODO_TASK,
            GtScheduleJob.status.in_(UNCLAIMED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )
    return any(job_agent_task_id(job) == agent_task_id for job in jobs)


async def transition_job_status(
    job_id: int,
    from_status: ScheduleJobStatus,
    to_status: ScheduleJobStatus,
) -> GtScheduleJob | None:
    """原子地迁移调度任务状态。

    仅当任务当前状态等于 ``from_status`` 时，才会更新为 ``to_status``。
    若任务状态已变化，则返回 None。
    """
    result = await (
        GtScheduleJob
        .update(status=to_status)
        .where(
            GtScheduleJob.id == job_id,
            GtScheduleJob.status == from_status,
        )
        .aio_execute()
    )
    if result == 0:
        return None
    return await GtScheduleJob.aio_get_or_none(GtScheduleJob.id == job_id)


async def transition_status_bulk(
    job_ids: Sequence[int],
    from_status: ScheduleJobStatus,
    to_status: ScheduleJobStatus,
) -> int:
    """批量原子迁移状态：把仍处于 `from_status` 的 `job_ids` 改成 `to_status`，返回实际迁移条数。

    CAS 语义与 `transition_job_status` 一致：查询到更新之间被别处改了状态的行不会被覆盖
    （例如批量 `PENDING → NOTIFIED` 时已被 `claim_job` 认领的那条保持 `RUNNING`）。
    `job_ids` 为空直接返回 0（`IN ()` 是非法 SQL）。
    """
    if not job_ids:
        return 0
    return await (
        GtScheduleJob
        .update(status=to_status)
        .where(
            GtScheduleJob.id.in_(list(job_ids)),  # type: ignore[attr-defined]
            GtScheduleJob.status == from_status,
        )
        .aio_execute()
    )


async def refresh_task_data(job_id: int, patch: dict) -> GtScheduleJob | None:
    """把 `patch` **合并**进 job 的 `task_data` 并落库，返回更新后的行；job 不存在返回 None。

    合并而非整份覆盖：`ensure_job` 去重命中时只刷新 `updated_at` / `latest_event`，
    整份替换会把 `room_id` / `agent_task_id` 这类定位键抹掉，后面的去重与收件箱就全失灵了。
    """
    job = await GtScheduleJob.aio_get_or_none(GtScheduleJob.id == job_id)
    if job is None:
        return None
    merged = {**(job.task_data or {}), **(patch or {})}
    await (
        GtScheduleJob
        .update(task_data=merged)
        .where(GtScheduleJob.id == job_id)
        .aio_execute()
    )
    return await GtScheduleJob.aio_get_or_none(GtScheduleJob.id == job_id)


async def cancel_unclaimed_jobs_for_task(
    agent_task_id: int,
    *,
    error_message: str = "task reached terminal state",
) -> int:
    """协作任务进入终态（DONE / CANCELLED）时，取消该任务名下尚未被认领的 job，返回取消条数。

    只取消 **未认领**（PENDING / NOTIFIED）：已认领（RUNNING）的留给 Agent 自己
    `confirm_job` 收尾——在 Agent 手上的 job 被凭空置 CANCELLED，它接着调 `confirm_job`
    就会因「状态不是 RUNNING」被永久拒绝。
    `schedule_jobs` 没有 agent_task_id 列：先取 TODO_TASK + 未认领的候选行在内存按
    `task_data` 过滤，更新语句再带一次状态条件做 CAS，防查询与更新之间被认领。
    """
    candidates = await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.job_type == ScheduleJobType.TODO_TASK,
            GtScheduleJob.status.in_(UNCLAIMED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )
    job_ids = [job.id for job in candidates if job_agent_task_id(job) == agent_task_id]
    if not job_ids:
        return 0
    return await (
        GtScheduleJob
        .update(status=ScheduleJobStatus.CANCELLED, error_message=error_message)
        .where(
            GtScheduleJob.id.in_(job_ids),  # type: ignore[attr-defined]
            GtScheduleJob.status.in_(UNCLAIMED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )


async def get_running_jobs(agent_id: int) -> list[GtScheduleJob]:
    """获取 Agent 的 RUNNING 调度任务（用于启动恢复）。"""
    return await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status == ScheduleJobStatus.RUNNING,
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_execute()
    )


async def update_job_status(
    job_id: int,
    status: ScheduleJobStatus,
    error_message: str | None = None,
) -> GtScheduleJob:
    """更新调度任务状态。"""
    update_fields: dict = {"status": status}
    if error_message is not None:
        update_fields["error_message"] = error_message

    await (
        GtScheduleJob
        .update(**update_fields)
        .where(GtScheduleJob.id == job_id)
        .aio_execute()
    )
    row: GtScheduleJob | None = await GtScheduleJob.aio_get_or_none(
        GtScheduleJob.id == job_id,
    )
    if row is None:
        raise RuntimeError(f"update job status failed: job_id={job_id}")
    return row


async def delete_jobs_by_team(team_id: int) -> int:
    """删除 Team 下所有 Agent 的调度任务记录，返回删除数量。"""
    agent_ids_query = (
        GtAgent
        .select(GtAgent.id)
        .where(GtAgent.team_id == team_id)
    )
    return await (
        GtScheduleJob
        .delete()
        .where(GtScheduleJob.agent_id.in_(agent_ids_query))  # type: ignore[attr-defined]
        .aio_execute()
    )


async def get_job(job_id: int) -> GtScheduleJob | None:
    """按主键查询调度任务。"""
    return await GtScheduleJob.aio_get_or_none(GtScheduleJob.id == job_id)
