"""#687：`get_agent_info` / `get_dept_info` 返回成员 id 与角色模板（`role_template`）。

本文件钉住的对外契约：

- `role_template` = `{"id", "name", "display_name"}`（三样都给：`id` 用于按 id 定位，
  `name` 是模板内部标识可回写 `create_agent` / `update_agent` 的 `role_template_name`，
  `display_name` 是当前语言展示名）；模板缺失/未绑定 ⇒ `null`，不报错。
- `get_agent_info`：**列表与单查都返回**，且角色是**一次批量查询**（去重排序后调一次
  `get_role_templates_by_ids`），不是每个成员查一次（与列表模式不解析模型同一取舍）。
- `get_dept_info`：`manager` / `members` 保持**名字字符串**不动（向后兼容，前端渲染与
  `create_dept` / `update_dept` 入参都用名字）；新增 `manager_detail` = `{id, name, role_template}`、
  `member_details` = `[{id, name, role_template}, ...]`（与 `members` 同序同长），递归到 `children`。
- `create_dept` 返回的 `dept` 与 `get_dept_info` 共用同一份序列化 ⇒ 同一形状带明细字段。

分层口径：本文件把下游（agentService / deptService / `gtRoleTemplateManager`）换成替身，
直接断言「返回体怎么拼」「角色查询被调了几次、用什么入参」。真库里角色表与部门树一起查出来
的形态由 `tests/integration/test_funcToolService/` 的既有用例覆盖。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest

import dal.db.gtDeptManager as gtDeptManager
import service.agentService as agentService
import service.deptService as deptService
import service.llmService as llmService
import service.roomService as roomService
from constants import AgentStatus, DriverType, EmployStatus
from dal.db import gtScheduleJobManager
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtDept import GtDept
from model.dbModel.gtRoleTemplate import GtRoleTemplate
from service.funcToolService import tools
from service.roomService import ToolCallContext

TEAM_ID = 1

_WORKER = {"id": 21, "name": "worker", "display_name": "执行者"}


@pytest.fixture(autouse=True)
def _language_stub(monkeypatch):
    """`_serialize_dept_node` / `GtRoleTemplate.display_name` 都读全局语言配置；固定 zh-CN。"""
    monkeypatch.setattr(tools.configUtil, "get_language", lambda: "zh-CN")
    yield


@pytest.fixture
def db_bound():
    """让 `database_bound()` 为 True：角色查询才会真的走到（被替身接住的）manager 调用。

    只是把代理置位（绑一个内存 sqlite）：本文件的 `get_role_templates_by_ids` 整个换成
    AsyncMock，不会真查库。若实现哪天绕开替身去查库，会当场报错而不是静默返回 `null`。
    """
    import peewee

    from model.dbModel.base import bind_database, unbind_database

    bind_database(peewee.SqliteDatabase(":memory:"))
    try:
        yield
    finally:
        unbind_database()


def _ctx(tool_name: str = "t") -> ToolCallContext:
    return ToolCallContext(agent_id=1, team_id=TEAM_ID, tool_name=tool_name)


def _agent(agent_id: int, name: str, role_template_id: int = 21) -> GtAgent:
    return GtAgent(
        id=agent_id,
        team_id=TEAM_ID,
        name=name,
        role_template_id=role_template_id,
        employ_status=EmployStatus.ON_BOARD,
        model="",
        driver=DriverType.NATIVE,
        i18n={},
    )


def _dept(
    dept_id: int,
    name: str,
    *,
    parent_id: int | None = None,
    manager_id: int = 1,
    agent_ids: list[int] | None = None,
) -> GtDept:
    return GtDept(
        id=dept_id,
        team_id=TEAM_ID,
        name=name,
        responsibility=f"{name} 的职责",
        parent_id=parent_id,
        manager_id=manager_id,
        agent_ids=agent_ids if agent_ids is not None else [manager_id],
        i18n={},
        children=[],
    )


def _role_template(template_id: int, name: str, *, zh_display: str | None = None) -> GtRoleTemplate:
    i18n: dict[str, Any] = {}
    if zh_display is not None:
        i18n = {"display_name": {"zh-CN": zh_display, "en": name}}
    return GtRoleTemplate(id=template_id, name=name, i18n=i18n)


def _patch_agent_world(monkeypatch, agents: list[GtAgent]) -> None:
    runtimes = [SimpleNamespace(gt_agent=agent, status=AgentStatus.IDLE) for agent in agents]
    monkeypatch.setattr(agentService, "get_team_agents", lambda team_id: runtimes)
    monkeypatch.setattr(deptService, "get_agent_depts", AsyncMock(return_value=[]))
    monkeypatch.setattr(roomService, "get_all_rooms", lambda: [])
    monkeypatch.setattr(gtScheduleJobManager, "get_first_unfinished_job", AsyncMock(return_value=None))
    monkeypatch.setattr(
        llmService,
        "resolve_model",
        Mock(return_value=(SimpleNamespace(name="p"), SimpleNamespace(name="m"))),
    )


def _patch_dept_world(monkeypatch, *, root: GtDept, agents: list[GtAgent]) -> None:
    monkeypatch.setattr(deptService, "get_dept_tree", AsyncMock(return_value=root))
    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=agents))


def _stub_role_lookup(monkeypatch, templates: list[Any]) -> AsyncMock:
    lookup = AsyncMock(return_value=templates)
    monkeypatch.setattr(tools.gtRoleTemplateManager, "get_role_templates_by_ids", lookup)
    return lookup


# =========================================================================== #
# get_agent_info：列表与单查都带 role_template，批量一次
# =========================================================================== #


@pytest.mark.asyncio
async def test_agent_list_returns_role_template_in_one_batch_query(monkeypatch, db_bound):
    """列表模式：每个成员带 `role_template`；同一模板复用一份；模板缺失 ⇒ `null`（不报错）。"""
    agents = [_agent(1, "alice", 21), _agent(2, "bob", 21), _agent(3, "carol", 99)]
    _patch_agent_world(monkeypatch, agents)
    lookup = _stub_role_lookup(monkeypatch, [_role_template(21, "worker", zh_display="执行者")])

    result = await tools.get_agent_info(_context=_ctx("get_agent_info"))

    assert result["success"] is True, result
    listed = result["agents"]
    assert [a["role_template"] for a in listed] == [_WORKER, _WORKER, None]
    # 字段位置：紧跟在 display_name 之后（与 docstring 描述的字段序一致）。
    assert list(listed[0].keys())[:4] == ["id", "name", "display_name", "role_template"]
    # 批量：去重 + 排序后**只查一次**（不是每个成员一次，也不是每个模板一次）。
    assert lookup.await_count == 1
    assert lookup.await_args.args == ([21, 99],)


@pytest.mark.asyncio
async def test_agent_detail_returns_role_template_by_id_and_by_name(monkeypatch, db_bound):
    """单查（按 id / 按 name）同样带 `role_template`，且只查本成员绑定的那个模板 id。"""
    agents = [_agent(1, "alice", 21), _agent(2, "bob", 22)]
    _patch_agent_world(monkeypatch, agents)

    for locator in ({"agent_id": 1}, {"name": "alice"}):
        lookup = _stub_role_lookup(
            monkeypatch, [_role_template(21, "worker", zh_display="执行者")]
        )
        result = await tools.get_agent_info(_context=_ctx("get_agent_info"), **locator)

        assert result["success"] is True, result
        assert result["agent"]["role_template"] == _WORKER
        assert lookup.await_count == 1
        assert lookup.await_args.args == ([21],)


@pytest.mark.asyncio
async def test_role_display_name_degrades_to_internal_name(monkeypatch, db_bound):
    """`display_name` 取不到（无 i18n / 语言配置未就绪抛错）时回退 `name`，不拖死返回体。"""

    class _NoDisplayName:
        id = 31
        name = "plain"

        @property
        def display_name(self) -> str:
            raise RuntimeError("AppConfig 尚未初始化")

    agents = [_agent(1, "alice", 21), _agent(2, "bob", 31)]
    _patch_agent_world(monkeypatch, agents)
    _stub_role_lookup(monkeypatch, [_role_template(21, "worker"), _NoDisplayName()])

    result = await tools.get_agent_info(_context=_ctx("get_agent_info"))

    assert result["success"] is True, result
    assert [a["role_template"] for a in result["agents"]] == [
        {"id": 21, "name": "worker", "display_name": "worker"},  # 无 i18n ⇒ 回退 name
        {"id": 31, "name": "plain", "display_name": "plain"},  # property 抛错 ⇒ 回退 name
    ]


# =========================================================================== #
# get_dept_info：名字字符串保留 + 明细字段（id + role_template）
# =========================================================================== #


@pytest.mark.asyncio
async def test_dept_info_adds_id_and_role_details_and_keeps_name_strings(monkeypatch, db_bound):
    """部门节点：`manager` / `members` 仍是字符串；明细与 `members` 同序同长并递归到 children。"""
    alice = _agent(1, "alice", 21)
    bob = _agent(2, "bob", 22)  # 模板 22 缺失 ⇒ 该项 role_template 为 null
    root = _dept(1, "root", manager_id=1, agent_ids=[1, 2])
    child = _dept(2, "child", parent_id=1, manager_id=2, agent_ids=[2])
    root.children = [child]
    _patch_dept_world(monkeypatch, root=root, agents=[alice, bob])
    lookup = _stub_role_lookup(monkeypatch, [_role_template(21, "worker", zh_display="执行者")])

    result = await tools.get_dept_info(_context=_ctx("get_dept_info"))

    assert result["success"] is True, result
    dept = result["dept"]
    # 旧字段保持纯名字字符串（向后兼容：前端渲染与 save_dept 入参都是名字）。
    assert dept["manager"] == "alice"
    assert dept["members"] == ["alice", "bob"]
    # 明细字段：带 id 与角色；缺失模板降级 null 而不是报错。
    assert dept["manager_detail"] == {"id": 1, "name": "alice", "role_template": _WORKER}
    assert dept["member_details"] == [
        {"id": 1, "name": "alice", "role_template": _WORKER},
        {"id": 2, "name": "bob", "role_template": None},
    ]
    # 与 members 同序同长。
    assert [d["name"] for d in dept["member_details"]] == dept["members"]
    assert len(dept["member_details"]) == dept["member_count"]
    # children 递归同样带明细。
    child_out = dept["children"][0]
    assert child_out["manager"] == "bob"
    assert child_out["manager_detail"] == {"id": 2, "name": "bob", "role_template": None}
    assert child_out["member_details"] == [{"id": 2, "name": "bob", "role_template": None}]
    # 批量：全树共用一次查询，入参去重排序。
    assert lookup.await_count == 1
    assert lookup.await_args.args == ([21, 22],)

    # 单查（按 id）：同样带明细，且仍只批量查一次。
    lookup.reset_mock()
    single = await tools.get_dept_info(dept_id=2, _context=_ctx("get_dept_info"))
    assert single["success"] is True, single
    assert single["dept"]["dept_id"] == 2
    assert single["dept"]["member_details"] == [
        {"id": 2, "name": "bob", "role_template": None}
    ]
    assert lookup.await_count == 1


@pytest.mark.asyncio
async def test_create_dept_response_dept_uses_same_shape_with_role_details(monkeypatch, db_bound):
    """`create_dept` 返回的 `dept` 与 `get_dept_info` 共用序列化 ⇒ 同一形状带明细与角色。"""
    root = _dept(1, "总部", parent_id=None, manager_id=1, agent_ids=[1])
    mgr = _agent(1, "mgr", 21)
    # 按名字查：「总部」命中根部门，「新部门」不存在（不能一视同仁返回 root，否则会报「已存在」）。
    monkeypatch.setattr(
        gtDeptManager,
        "get_dept_by_name",
        AsyncMock(side_effect=lambda team_id, name: root if name == "总部" else None),
    )
    monkeypatch.setattr(gtDeptManager, "get_all_depts", AsyncMock(return_value=[root]))
    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=[mgr]))
    monkeypatch.setattr(deptService, "get_dept_tree", AsyncMock(return_value=None))
    saved = _dept(99, "新部门", parent_id=1, manager_id=1, agent_ids=[1])
    monkeypatch.setattr(deptService, "upsert_dept", AsyncMock(return_value=saved))
    _stub_role_lookup(monkeypatch, [_role_template(21, "worker", zh_display="执行者")])

    result = await tools.create_dept(
        name="新部门",
        responsibility="测试用",
        manager_name="mgr",
        member_names=["mgr"],
        parent_name="总部",
        _context=_ctx("create_dept"),
    )

    assert result["success"] is True, result
    dept = result["dept"]
    assert dept["manager"] == "mgr"
    assert dept["members"] == ["mgr"]
    assert dept["manager_detail"] == {"id": 1, "name": "mgr", "role_template": _WORKER}
    assert dept["member_details"] == [{"id": 1, "name": "mgr", "role_template": _WORKER}]
