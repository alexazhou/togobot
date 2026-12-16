import operator
from functools import reduce
from model.dbModel.gtRoleTemplate import GtRoleTemplate


async def get_role_template_by_name(template_name: str) -> GtRoleTemplate | None:
    """通过名称获取单个 role template。"""
    return await GtRoleTemplate.aio_get_or_none(GtRoleTemplate.name == template_name)


async def get_role_template_by_id(template_id: int) -> GtRoleTemplate | None:
    """通过 ID 获取单个 role template。"""
    return await GtRoleTemplate.aio_get_or_none(GtRoleTemplate.id == template_id)


async def get_role_templates_by_ids(template_ids: list[int]) -> list[GtRoleTemplate]:
    """按 ID 批量获取 role templates。"""
    if not template_ids:
        return []
    return list(
        await GtRoleTemplate.select()
        .where(GtRoleTemplate.id.in_(template_ids))  # type: ignore[attr-defined]
        .aio_execute()
    )


async def get_all_role_templates() -> list[GtRoleTemplate]:
    """获取所有 role templates。"""
    query = GtRoleTemplate.select().order_by(GtRoleTemplate.name)
    return list(await query.aio_execute())


async def search_role_templates(keywords: list[str]) -> list[GtRoleTemplate]:
    """按关键词搜索 role templates（匹配 name、soul 或 i18n）。
    多个关键词之间使用 OR 逻辑：命中任何一个词即可。
    在内存中进行过滤以保证 i18n 匹配的一致性。
    """
    templates = await get_all_role_templates()
    if not keywords:
        return templates

    keywords = [k.lower() for k in keywords]
    result = []
    
    for t in templates:
        # 待搜索的文本池
        search_texts = [t.name.lower(), t.soul.lower()]
        # 加入所有多语言数据中的文本值
        if t.i18n:
            def collect_values(d):
                for v in d.values():
                    if isinstance(v, dict):
                        collect_values(v)
                    elif isinstance(v, str):
                        search_texts.append(v.lower())
            collect_values(t.i18n)
        
        # 命中逻辑：任意一个关键词在任意一个搜索文本中出现
        matched = False
        for kw in keywords:
            if any(kw in text for text in search_texts):
                matched = True
                break
        
        if matched:
            result.append(t)
            
    return result


async def save_role_template(template: GtRoleTemplate) -> GtRoleTemplate:
    """按对象保存 role template。

    - 有 id：按主键更新
    - 无 id：按 name 保存（同名已存在则更新它的 soul/type/i18n，不存在则新建）
    """
    if template.id is not None:
        await template.aio_save()
        updated = await get_role_template_by_id(template.id)
        if updated is None:
            raise RuntimeError(f"role template update failed: {template.id}")
        return updated

    existing = await get_role_template_by_name(template.name)
    if existing is not None:
        # #595：同名已存在时必须走 UPDATE，不能走 `INSERT ... ON CONFLICT(name) DO UPDATE`。
        # 本表 id 是 `INTEGER PRIMARY KEY AUTOINCREMENT`（assets/migrate/0001.sql）：SQLite 在
        # 判定冲突**之前**就把下一个自增值取走了，冲突回滚后号不退回 —— 于是每次启动导入 preset
        # （对已存在的 SYSTEM 模板逐个 upsert）都会让 `sqlite_sequence.role_templates.seq`
        # 白涨一格。改成「先查后更新」后，重复导入不再消耗自增号。
        await (
            GtRoleTemplate.update(
                soul=template.soul,
                type=template.type,
                i18n=template.i18n or {},
            )
            .where(GtRoleTemplate.name == template.name)
            .aio_execute()
        )
    else:
        # 不存在才插入。仍保留 ON CONFLICT 兜底：并发下另一条连接可能刚好先插入同名行，
        # 这时退化成更新（该罕见并发路径不在 #595 要修的「重复导入」范围内）。
        await (
            GtRoleTemplate.insert(
                name=template.name,
                soul=template.soul,
                type=template.type,
                i18n=template.i18n or {},
            )
            .on_conflict(
                conflict_target=[GtRoleTemplate.name],
                update={
                    GtRoleTemplate.soul: template.soul,
                    GtRoleTemplate.type: template.type,
                    GtRoleTemplate.i18n: template.i18n or {},
                },
            )
            .aio_execute()
        )
    created = await get_role_template_by_name(template.name)
    if created is None:
        raise RuntimeError(f"role template save failed: {template.name}")
    return created


async def delete_role_template(template_id: int) -> bool:
    """删除指定 role template。"""
    deleted = await (
        GtRoleTemplate.delete()
        .where(GtRoleTemplate.id == template_id)
        .aio_execute()
    )
    return bool(deleted)


async def resolve_role_template_id_by_name(template_name: str) -> int:
    """按名称查找角色模板 ID，若不存在或名称为空则返回 0。"""
    if not template_name:
        return 0

    template = await get_role_template_by_name(template_name)
    if template is None:
        return 0
    return template.id
