"""#595 回归：重复导入 `role_templates` preset 不再白涨 `sqlite_sequence.role_templates.seq`。

**为什么必须用真迁移建表**：`role_templates.id` 是 `INTEGER PRIMARY KEY AUTOINCREMENT`
（`assets/migrate/0001.sql`）。SQLite 对 AUTOINCREMENT 表是「先取号、再判冲突」，冲突回滚后
号不退回 —— 这正是 #595 的缺陷来源。若用 `create_tables` 建表，`AUTOINCREMENT` 根本不存在，
自增号压根不会被消耗，用例就变成恒真的、测不到缺陷。所以这里 `db_tool.migrate_database()`
跑真迁移，并直接读 `sqlite_sequence` 的号。

**用文件库不用 `:memory:`**：DAL 走 `peewee_async` 连接池，`:memory:` 每连接独立。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

import db as db_tool
from constants import RoleTemplateType
from dal.db import gtRoleTemplateManager
from model.dbModel.base import bind_database, unbind_database
from model.dbModel.gtRoleTemplate import GtRoleTemplate
from service import presetService, roleTemplateService
from service.ormService import AioSqliteDatabase
from util import configUtil
from util.configUtil.configTypes import RoleTemplatePreset

_TEMPLATE_NAME = "系统角色"
_TEMPLATE_I18N = {"display_name": {"zh-CN": "系统角色", "en": "System Role"}}


async def _fetch_all(database, sql: str, params=None) -> list[tuple]:
    """用真实异步游标取多行（`aio_execute_sql` 的 `fetch_results` 是要被 await 的）。"""

    async def _fetch(cursor):
        return await cursor.fetchall()

    return list(await database.aio_execute_sql(sql, params, fetch_results=_fetch))


@pytest.fixture
async def role_template_db(tmp_path):
    """临时库 + 真迁移（含 role_templates 的 AUTOINCREMENT）+ 线上同款异步库。"""
    db_path = str(tmp_path / "role_templates.db")
    db_tool.migrate_database(db_path)

    database = AioSqliteDatabase(db_path, pool_params={"timeout": 30})
    bind_database(database)
    await database.aio_connect()
    try:
        yield database
    finally:
        unbind_database()
        await database.aio_close()


async def _seq(database) -> int | None:
    rows = await _fetch_all(
        database, "SELECT seq FROM sqlite_sequence WHERE name = 'role_templates'"
    )
    return int(rows[0][0]) if rows else None


async def _rows(database) -> list[tuple]:
    return await _fetch_all(database, "SELECT id, name FROM role_templates ORDER BY id")


def _system_template(soul: str) -> GtRoleTemplate:
    return GtRoleTemplate(
        name=_TEMPLATE_NAME,
        soul=soul,
        type=RoleTemplateType.SYSTEM,
        i18n=_TEMPLATE_I18N,
    )


async def test_repeated_import_of_existing_system_template_does_not_bump_seq(role_template_db):
    """重复导入同名 SYSTEM 模板：seq 不涨、行 id 不变、更新语义照旧。"""
    first = await roleTemplateService.save_role_template(_system_template("v1"))
    assert first.id == 1
    assert await _seq(role_template_db) == 1

    for i in range(3):
        again = await roleTemplateService.save_role_template(_system_template(f"v{i + 2}"))
        assert again.id == 1, "同名模板必须复用原 id"

    # 关键判据：再导入 3 次，自增计数器一格都不该涨
    assert await _seq(role_template_db) == 1
    assert await _rows(role_template_db) == [(1, _TEMPLATE_NAME)]
    # 冲突路径的「更新」语义没变：soul 取最后一次的值
    assert again.soul == "v4"


async def test_new_user_template_still_gets_next_id(role_template_db):
    """新建 USER 模板照旧拿到新的、不重复不自增的 id。"""
    await roleTemplateService.save_role_template(_system_template("v1"))
    await roleTemplateService.save_role_template(_system_template("v2"))
    await roleTemplateService.save_role_template(_system_template("v3"))
    assert await _seq(role_template_db) == 1, "重复导入不应消耗自增号"

    user1 = await roleTemplateService.save_role_template(
        GtRoleTemplate(name="user-1", soul="u1", type=RoleTemplateType.USER)
    )
    assert user1.id == 2, "新建模板应紧接着上一个已用 id（1）往下发"
    assert await _seq(role_template_db) == 2

    user2 = await roleTemplateService.save_role_template(
        GtRoleTemplate(name="user-2", soul="u2", type=RoleTemplateType.USER)
    )
    assert user2.id == 3

    # 再导一次 preset 不影响已分配的号
    await roleTemplateService.save_role_template(_system_template("v9"))
    assert await _seq(role_template_db) == 3
    assert await _rows(role_template_db) == [
        (1, _TEMPLATE_NAME),
        (2, "user-1"),
        (3, "user-2"),
    ]


async def test_startup_import_twice_keeps_seq(role_template_db, monkeypatch):
    """走真正的启动导入入口（`presetService._import_role_templates_from_app_config`）。"""
    presets = [
        RoleTemplatePreset(name=_TEMPLATE_NAME, soul="v1", i18n=_TEMPLATE_I18N),
        RoleTemplatePreset(name="产品经理", soul="p1"),
    ]
    monkeypatch.setattr(
        configUtil, "get_app_config", lambda: SimpleNamespace(role_templates_preset=presets)
    )

    await presetService._import_role_templates_from_app_config()
    seq_after_first = await _seq(role_template_db)
    assert seq_after_first == 2, "首次导入两个 preset 应各占一个 id"

    await presetService._import_role_templates_from_app_config()
    await presetService._import_role_templates_from_app_config()

    assert await _seq(role_template_db) == seq_after_first, "重复导入不得再涨 seq"
    assert await _rows(role_template_db) == [(1, _TEMPLATE_NAME), (2, "产品经理")]

    # 导入路径后新建模板仍拿到下一个号
    created = await roleTemplateService.save_role_template(
        GtRoleTemplate(name="user-x", soul="x", type=RoleTemplateType.USER)
    )
    assert created.id == 3
    assert await gtRoleTemplateManager.get_role_template_by_name("user-x") is not None
