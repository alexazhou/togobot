from __future__ import annotations

from typing import Any, Sequence

from constants import ScheduleJobStatus, ScheduleJobType
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtScheduleJob import GtScheduleJob, ScheduleJobData
from util import jsonUtil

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
    job_data: ScheduleJobData | dict,
    *,
    ref_id: int | None = None,
) -> GtScheduleJob:
    """创建 Agent 调度任务记录。"""
    data = (
        job_data
        if isinstance(job_data, ScheduleJobData)
        else jsonUtil.json_data_to_object(job_data, ScheduleJobData)
    )
    resolved_ref_id = ref_id
    if resolved_ref_id is None:
        resolved_ref_id = data.room_id if job_type == ScheduleJobType.ROOM_MESSAGE else data.agent_task_id
    job = GtScheduleJob(
        agent_id=agent_id,
        job_type=job_type,
        ref_id=resolved_ref_id,
        job_data=data,
        status=ScheduleJobStatus.PENDING,
    )
    await job.aio_save()
    return job


def _parse_int(raw) -> int | None:
    if raw is None:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def job_room_id(job: GtScheduleJob) -> int | None:
    """取出该 job 所属的房间 id；优先读 `ref_id`，兼容从 `job_data` 读取。"""
    if job.job_type == ScheduleJobType.ROOM_MESSAGE and job.ref_id is not None:
        return _parse_int(job.ref_id)
    # `job_data` 声明为 `ScheduleJobData`，但 `JsonFieldWithClass.python_value` 解析失败会返回
    # None、老数据也可能是原始 dict —— 下面的 isinstance 分支就是为这两种情况留的，
    # 所以这里按运行期真实形状（对象 / dict / None）标注，读法不变。
    data: ScheduleJobData | dict[str, Any] = job.job_data
    raw = data.room_id if isinstance(data, ScheduleJobData) else (data or {}).get("room_id")
    return _parse_int(raw)


def job_agent_task_id(job: GtScheduleJob) -> int | None:
    """取出该 job 对应的协作任务 id；优先读 `ref_id`，兼容从 `job_data` 读取。"""
    if job.job_type == ScheduleJobType.TODO_TASK and job.ref_id is not None:
        return _parse_int(job.ref_id)
    data: ScheduleJobData | dict[str, Any] = job.job_data
    raw = data.agent_task_id if isinstance(data, ScheduleJobData) else (data or {}).get("agent_task_id")
    return _parse_int(raw)


#: 「按房间归属」的任务类型。只有这类任务的 `task_data` 里**必须**带 `room_id`；
#: 其余类型（如 `TODO_TASK` 只带 `agent_task_id`）与房间无关，不参与房间维度判定。
_ROOM_SCOPED_JOB_TYPES = (ScheduleJobType.ROOM_MESSAGE,)


async def has_unfinished_room_job(room_id: int) -> bool:
    """检查房间是否存在未完成（PENDING / NOTIFIED / RUNNING）的调度任务。

    按 **room** 维度查「还没被消费完」的任务（含已在执行的 RUNNING）。
    用途是 `wait_idle` 判定「房间确实停下来了」：只看房间状态 IDLE 不够——
    消息入库到 job 被消费之间存在「状态已回 IDLE、job 还在队列里」的空隙。

    **退化方向必须是「宁可超时，不可假 idle」**：房间类任务（`ROOM_MESSAGE`）如果
    `ref_id` 与 `job_data` 都取不到 `room_id`（字段改名、脏数据），一律按**无法证明空闲**
    返回 True；与房间无关的任务类型（`TODO_TASK` 等）直接在 SQL 排除。
    """
    jobs = await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.job_type.in_(_ROOM_SCOPED_JOB_TYPES),  # type: ignore[attr-defined]
            GtScheduleJob.status.in_(  # type: ignore[attr-defined]
                [
                    ScheduleJobStatus.PENDING,
                    ScheduleJobStatus.NOTIFIED,
                    ScheduleJobStatus.RUNNING,
                ]
            ),
            (GtScheduleJob.ref_id == room_id) | (GtScheduleJob.ref_id.is_null(True)),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )
    for job in jobs:
        parsed_room_id = job_room_id(job)
        if parsed_room_id is None or parsed_room_id == room_id:
            return True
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


async def find_unfinished_job(
    agent_id: int,
    job_type: ScheduleJobType,
    ref_id: int,
) -> GtScheduleJob | None:
    """按 `(agent_id, job_type, ref_id)` 查找最早一条未完成 job，无则返回 None。"""
    return await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.job_type == job_type,
            GtScheduleJob.ref_id == ref_id,
            GtScheduleJob.status.in_(UNFINISHED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_first()
    )


async def get_next_claimable_job(agent_id: int) -> GtScheduleJob | None:
    """取队首应处理的 job：优先已有 `RUNNING`，否则最早的可认领 job（`PENDING/NOTIFIED/FAILED`）。"""
    running = await (
        GtScheduleJob
        .select()
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.status == ScheduleJobStatus.RUNNING,
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_first()
    )
    if running is not None:
        return running
    return await get_first_unclaimed_job(agent_id)


async def get_running_room_id(agent_id: int) -> int | None:
    """取 Agent 当前 `RUNNING` 房间 job 关联的第一个房间 id（无则返回 None）。"""
    job = await (
        GtScheduleJob
        .select(GtScheduleJob.ref_id)
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.job_type == ScheduleJobType.ROOM_MESSAGE,
            GtScheduleJob.status == ScheduleJobStatus.RUNNING,
            GtScheduleJob.ref_id.is_null(False),  # type: ignore[attr-defined]
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_first()
    )
    return job.ref_id if job is not None else None


async def list_unfinished_room_ids(agent_id: int) -> list[int]:
    """取 Agent 全部未完成房间 job 涉及的房间 id 列表（按 `id ASC` 保序去重）。"""
    rows = await (
        GtScheduleJob
        .select(GtScheduleJob.ref_id)
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.job_type == ScheduleJobType.ROOM_MESSAGE,
            GtScheduleJob.status.in_(UNFINISHED_JOB_STATUSES),  # type: ignore[attr-defined]
            GtScheduleJob.ref_id.is_null(False),  # type: ignore[attr-defined]
        )
        .order_by(GtScheduleJob.id.asc())  # type: ignore[attr-defined]
        .aio_execute()
    )
    room_ids: list[int] = []
    for row in rows:
        if row.ref_id is not None and row.ref_id not in room_ids:
            room_ids.append(row.ref_id)
    return room_ids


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


async def transition_job_status(
    job_id: int,
    from_status: ScheduleJobStatus,
    to_status: ScheduleJobStatus,
    *,
    error_message: str | None = None,
) -> GtScheduleJob | None:
    """原子地迁移调度任务状态。

    仅当任务当前状态等于 ``from_status`` 时，才会更新为 ``to_status``。
    若任务状态已变化，则返回 None。
    """
    update_fields: dict = {"status": to_status}
    if error_message is not None:
        update_fields["error_message"] = error_message
    result = await (
        GtScheduleJob
        .update(**update_fields)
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


async def transition_agent_jobs_status(
    agent_ids: Sequence[int],
    from_statuses: Sequence[ScheduleJobStatus],
    to_status: ScheduleJobStatus,
    *,
    error_message: str | None = None,
) -> int:
    """按 Agent 列表与源状态列表批量原子迁移 job 到目标状态，返回迁移条数。"""
    if not agent_ids or not from_statuses:
        return 0
    update_fields: dict = {"status": to_status}
    if error_message is not None:
        update_fields["error_message"] = error_message
    return await (
        GtScheduleJob
        .update(**update_fields)
        .where(
            GtScheduleJob.agent_id.in_(list(agent_ids)),  # type: ignore[attr-defined]
            GtScheduleJob.status.in_(list(from_statuses)),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )


async def update_job_data(job_id: int, patch: ScheduleJobData) -> GtScheduleJob | None:
    """把 `patch` 中非空字段合并进 job 的 `job_data` 并落库，返回更新后的行；job 不存在返回 None。"""
    job = await GtScheduleJob.aio_get_or_none(GtScheduleJob.id == job_id)
    if job is None:
        return None
    current = job.job_data if job.job_data is not None else ScheduleJobData()
    merged = current.merge(patch)
    await (
        GtScheduleJob
        .update(job_data=merged)
        .where(GtScheduleJob.id == job_id)
        .aio_execute()
    )
    return await GtScheduleJob.aio_get_or_none(GtScheduleJob.id == job_id)


async def cancel_unclaimed_jobs_for_task(
    agent_task_id: int,
    *,
    error_message: str = "task reached terminal state",
) -> int:
    """协作任务进入终态（DONE / CANCELLED）时，取消该任务名下尚未被认领的 job，返回取消条数。"""
    return await (
        GtScheduleJob
        .update(status=ScheduleJobStatus.CANCELLED, error_message=error_message)
        .where(
            GtScheduleJob.job_type == ScheduleJobType.TODO_TASK,
            GtScheduleJob.ref_id == agent_task_id,
            GtScheduleJob.status.in_(UNCLAIMED_JOB_STATUSES),  # type: ignore[attr-defined]
        )
        .aio_execute()
    )


async def cancel_room_jobs_for_room(
    agent_id: int,
    room_id: int,
    *,
    error_message: str = "control room message recalled",
) -> int:
    """CAS 取消 `(agent_id, ROOM_MESSAGE, room_id)` 下仍可认领的 job（PENDING / NOTIFIED / FAILED），返回取消条数。

    口径用 `CLAIMABLE_JOB_STATUSES`：`FAILED` 虽无人执行，但仍会阻塞
    `has_unfinished_job` 与后续去重（`find_unfinished_job` 按未完成口径查），不取消会留下
    「房间已无未读却还挂着一条 job」的僵尸任务被重新认领重跑。`RUNNING` 不在集合内，
    已被 `claim_job` 认领的 job 不会被这里改状态（由消费者自身收尾）。
    """
    return await (
        GtScheduleJob
        .update(status=ScheduleJobStatus.CANCELLED, error_message=error_message)
        .where(
            GtScheduleJob.agent_id == agent_id,
            GtScheduleJob.job_type == ScheduleJobType.ROOM_MESSAGE,
            GtScheduleJob.ref_id == room_id,
            GtScheduleJob.status.in_(CLAIMABLE_JOB_STATUSES),  # type: ignore[attr-defined]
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
