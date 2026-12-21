"""Agent 活动记录公共辅助函数：统一附加 `task_room_id` 与执行环境 metadata。"""
from __future__ import annotations

from constants import AgentActivityStatus
from model.coreModel.agentModel import ExecEnvState
from service import agentActivityService
from service.agentActivityService import AgentActivityMeta


def build_activity_metadata(
    *,
    task_room_id: int | None,
    exec_env: ExecEnvState | None,
    **extra,
) -> AgentActivityMeta:
    """构建活动记录 metadata，自动附加 task_room_id 与执行环境。"""
    meta = AgentActivityMeta(
        task_room_id=task_room_id,
        **extra,
    )
    if exec_env is not None:
        return meta.merge_exec_env(exec_env)
    return meta


async def finish_activity(
    activity_id: int | None,
    *,
    status: AgentActivityStatus,
    exec_env: ExecEnvState | None,
    detail: str | None = None,
    error_message: str | None = None,
    metadata_patch: AgentActivityMeta | None = None,
    activity_service=None,
) -> None:
    """更新 activity 终态，并把执行环境 patch 为结束时的真实环境。"""
    if activity_id is None:
        return
    patch = metadata_patch if metadata_patch is not None else AgentActivityMeta()
    if exec_env is not None:
        patch.merge_exec_env(exec_env)
    svc = activity_service if activity_service is not None else agentActivityService
    await svc.update_activity_progress(
        activity_id,
        status=status,
        detail=detail,
        error_message=error_message,
        metadata_patch=patch,
    )
