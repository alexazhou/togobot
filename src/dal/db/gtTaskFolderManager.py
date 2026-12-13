"""任务目录（`task_folders`）数据访问层（#557）。

只做「取/存/删」，所有约束（深度、重名、防成环、跨团队）在 `taskFolderService` 里判 ——
它们都需要读到**整棵子树**，属于业务规则，不属于 DAL。本模块**不自带事务**：
级联删除要跨 4 张表同生共死，由调用方用 `model.dbModel.base.atomic()` 包住。
"""

from __future__ import annotations

import datetime

from model.dbModel.gtTaskFolder import GtTaskFolder


async def list_folders_by_team(team_id: int) -> list[GtTaskFolder]:
    """取某团队的全部目录（平铺，`id ASC`）。

    为什么一次取全而不是按层懒加载：目录数量是几十条量级（团队级组织维度），
    前端需要整棵树来本地构树与算子树聚合；分层拉会产生 N+1 与「半棵树」状态。
    """
    return list(
        await GtTaskFolder
        .select()
        .where(GtTaskFolder.team_id == team_id)
        .order_by(GtTaskFolder.id.asc())  # type: ignore[attr-defined]
        .aio_execute()
    )


async def get_folder(folder_id: int) -> GtTaskFolder | None:
    """按主键取目录（不做团队校验，调用方用 `team_id` 自行比对）。"""
    return await GtTaskFolder.aio_get_or_none(GtTaskFolder.id == folder_id)


async def save_folder(
    folder: GtTaskFolder,
    *,
    force_insert: bool = False,
    only: list | None = None,
) -> GtTaskFolder:
    """保存目录（全量插入 / 按字段局部更新）。`only` 非空时自动刷新 `updated_at`。"""
    if force_insert:
        await folder.aio_save(force_insert=True)
        return folder
    if only:
        folder.updated_at = datetime.datetime.now()
        if GtTaskFolder.updated_at not in only:
            only = list(only) + [GtTaskFolder.updated_at]
        await folder.aio_save(only=only)
        return folder
    await folder.aio_save()
    return folder


async def delete_folders_by_ids(folder_ids: list[int]) -> int:
    """按 ID 删除目录（**不**级联，级联编排在 service 层的事务里）。"""
    if not folder_ids:
        return 0
    return await (
        GtTaskFolder
        .delete()
        .where(GtTaskFolder.id.in_(folder_ids))  # type: ignore[attr-defined]
        .aio_execute()
    )


async def delete_folders_by_team(team_id: int) -> int:
    """删除某团队的全部目录（团队删除时的配套清理）。"""
    return await (
        GtTaskFolder
        .delete()
        .where(GtTaskFolder.team_id == team_id)
        .aio_execute()
    )
