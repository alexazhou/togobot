"""#566：need_fix_6 问题 1 / 2 / 5 的工具面修复单测。

三条修复的可观察契约：

- **问题 1**：`parent_name` 的文档与行为一致 —— `root` 是**可用**的根部门别名（按结构找根，
  不写死名称「总部」）；实际名称（如「总部」）仍然照旧可用；找不到父组织时**报错必须列出
  当前可选的父组织名称**。
- **问题 2**：`get_agent_info` 详情补 `employ_status` / `driver` / `allow_tools` / `allow_skills`
  （列表模式不补，保持 `agent ls` 轻量）；`create_agent` 的返回文案说明「新成员默认为离职态，
  加入部门/组织并 reload 后即在岗」。
- **问题 5**：`create_agent` 返回体回显 `effective_model`，未指定 model 时文案明说「走默认模型 X」。
- **追加 4 条文案**（Operator 2026-12-15 01:59 批）：`update_room` 说明 DEPT 房间不受管、
  `create_dept`/`update_dept` 的 `responsibility` 说明「部门级说明写这里 / 房间 initial_topic 不改」、
  DEPT 拒绝改的报错补正确落点、`reload_team` 说明改回简单口径。

分层口径：都是**分支选择 + 文案契约**的单测，下游（DAL / deptService / llmService）用替身注入；
真库里落库后的形态由 `tests/integration/test_funcToolService/` 的既有用例覆盖。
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
import service.roomService.core as roomCore
from constants import AgentStatus, DriverType, EmployStatus, RoomType
from dal.db import gtScheduleJobManager
from exception import TogoException
from model.dbModel.gtAgent import GtAgent
from model.dbModel.gtDept import GtDept
from model.dbModel.gtRoom import GtRoom
from service.funcToolService import tools
from service.roomService import ToolCallContext

TEAM_ID = 1


@pytest.fixture(autouse=True)
def _language_stub(monkeypatch):
    """`_serialize_dept_node` / 部门路径都读全局语言配置；本文件只测分支与文案，固定 zh-CN。"""
    monkeypatch.setattr(tools.configUtil, "get_language", lambda: "zh-CN")
    yield


def _ctx(tool_name: str = "t") -> ToolCallContext:
    return ToolCallContext(agent_id=1, team_id=TEAM_ID, tool_name=tool_name)


def _agent(
    agent_id: int | None,
    name: str,
    *,
    model: str = "",
    driver: DriverType = DriverType.TSP,
    employ_status: EmployStatus = EmployStatus.ON_BOARD,
    allow_tools: list[str] | None = None,
    allow_skills: list[str] | None = None,
) -> GtAgent:
    return GtAgent(
        id=agent_id,
        team_id=TEAM_ID,
        name=name,
        role_template_id=21,
        employ_status=employ_status,
        model=model,
        driver=driver,
        allow_tools=allow_tools,
        allow_skills=allow_skills,
        i18n={},
    )


def _dept(dept_id: int, name: str, *, parent_id: int | None = None) -> GtDept:
    return GtDept(
        id=dept_id,
        team_id=TEAM_ID,
        name=name,
        responsibility=f"{name} 的职责",
        parent_id=parent_id,
        manager_id=1,
        agent_ids=[1],
        i18n={},
        children=[],
    )


# ── 问题 1：parent_name 的 root 别名 + 报错列可选名 ───────────────────────────

def _patch_dept_world(
    monkeypatch,
    *,
    depts: list[GtDept],
    agents: list[GtAgent] | None = None,
) -> AsyncMock:
    """把 `_upsert_dept` 的下游换成替身，返回 `deptService.upsert_dept` 替身。"""
    agents = agents if agents is not None else [_agent(1, "mgr")]
    by_name = {d.name: d for d in depts}

    async def _get_by_name(team_id: int, name: str) -> GtDept | None:
        return by_name.get(name)

    monkeypatch.setattr(gtDeptManager, "get_dept_by_name", _get_by_name)
    monkeypatch.setattr(gtDeptManager, "get_dept_by_id", AsyncMock(side_effect=lambda i: next((d for d in depts if d.id == i), None)))
    monkeypatch.setattr(gtDeptManager, "get_all_depts", AsyncMock(return_value=list(depts)))
    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=agents))
    monkeypatch.setattr(deptService, "get_dept_tree", AsyncMock(return_value=None))

    async def _upsert(**kwargs: Any) -> GtDept:
        # 用入参拼一个「落库后的」部门返回，方便断言 parent_id 等落值。
        return _dept(99, kwargs["name"], parent_id=kwargs["parent_id"])

    upsert_stub = AsyncMock(side_effect=_upsert)
    monkeypatch.setattr(deptService, "upsert_dept", upsert_stub)
    return upsert_stub


@pytest.mark.asyncio
async def test_root_alias_resolves_to_structural_root_department(monkeypatch) -> None:
    """`parent_name="root"` 必须真的可用：按结构找根（parent_id is None），不写死名称「总部」。

    这条就是 need_fix_6 问题 1 的原形：文档写「根部门用 root」，真团队根部门叫「总部」。
    """
    root = _dept(1, "总部", parent_id=None)
    other = _dept(2, "架构组", parent_id=1)
    upsert_stub = _patch_dept_world(monkeypatch, depts=[root, other])

    result = await tools.create_dept(
        name="新部门",
        responsibility="测试用",
        manager_name="mgr",
        member_names=["mgr"],
        parent_name="root",
        _context=_ctx(),
    )

    assert result["success"] is True, result
    assert upsert_stub.await_args.kwargs["parent_id"] == 1, "root 必须解析到父级为空的根部门（总部 id=1）"


@pytest.mark.asyncio
async def test_real_root_name_still_works(monkeypatch) -> None:
    """填根部门的**实际名称**（总部）仍然照旧可用 —— 加别名不能把老用法弄坏。"""
    root = _dept(1, "总部", parent_id=None)
    upsert_stub = _patch_dept_world(monkeypatch, depts=[root])

    result = await tools.create_dept(
        name="新部门",
        responsibility="测试用",
        manager_name="mgr",
        member_names=["mgr"],
        parent_name="总部",
        _context=_ctx(),
    )

    assert result["success"] is True, result
    assert upsert_stub.await_args.kwargs["parent_id"] == 1


@pytest.mark.asyncio
async def test_exact_name_wins_over_root_alias(monkeypatch) -> None:
    """已经存在叫 `root` 的部门时，**精确名字优先**（旧夹具里根部门名就是 root，不能被别名抢走）。"""
    named_root = _dept(5, "root", parent_id=None)
    upsert_stub = _patch_dept_world(monkeypatch, depts=[named_root])

    result = await tools.create_dept(
        name="新部门",
        responsibility="测试用",
        manager_name="mgr",
        member_names=["mgr"],
        parent_name="root",
        _context=_ctx(),
    )

    assert result["success"] is True, result
    assert upsert_stub.await_args.kwargs["parent_id"] == 5


@pytest.mark.asyncio
async def test_unknown_parent_error_lists_available_parent_names(monkeypatch) -> None:
    """找不到父组织时，报错必须**列出当前可选的父组织名称**（执行人不用再靠试错）。"""
    root = _dept(1, "总部", parent_id=None)
    other = _dept(2, "架构组", parent_id=1)
    upsert_stub = _patch_dept_world(monkeypatch, depts=[root, other])

    result = await tools.create_dept(
        name="新部门",
        responsibility="测试用",
        manager_name="mgr",
        member_names=["mgr"],
        parent_name="不存在的组织",
        _context=_ctx(),
    )

    assert result["success"] is False, result
    message = result["message"]
    assert "未找到父组织: 不存在的组织" in message, message
    assert "总部" in message and "架构组" in message, f"报错必须列出可选父组织名：{message}"
    assert "root" in message, f"报错要点出可用别名：{message}"
    upsert_stub.assert_not_awaited()


@pytest.mark.asyncio
async def test_root_alias_ambiguous_roots_reports_error_with_options(monkeypatch) -> None:
    """根部门不唯一时 `root` 不猜：走「未找到父组织」并列出可选项（避免悄悄挂到某一棵树上）。"""
    a = _dept(1, "总部", parent_id=None)
    b = _dept(2, "分部", parent_id=None)
    upsert_stub = _patch_dept_world(monkeypatch, depts=[a, b])

    result = await tools.create_dept(
        name="新部门",
        responsibility="测试用",
        manager_name="mgr",
        member_names=["mgr"],
        parent_name="root",
        _context=_ctx(),
    )

    assert result["success"] is False, result
    assert "未找到父组织: root" in result["message"], result["message"]
    assert "总部" in result["message"] and "分部" in result["message"]
    upsert_stub.assert_not_awaited()


# ── 问题 2：get_agent_info 详情补 4 个字段 ────────────────────────────────────

def _patch_agent_read(monkeypatch, agents: list[GtAgent]) -> list[Any]:
    """把 `get_agent_info` 的读取下游换成替身；返回 `resolve_model` 的调用记录（用于断言列表模式不解析）。"""
    runtimes = [SimpleNamespace(gt_agent=agent, status=AgentStatus.IDLE) for agent in agents]
    monkeypatch.setattr(agentService, "get_team_agents", lambda team_id: runtimes)
    monkeypatch.setattr(deptService, "get_agent_depts", AsyncMock(return_value=[]))
    monkeypatch.setattr(roomService, "get_all_rooms", lambda: [])
    monkeypatch.setattr(gtScheduleJobManager, "get_first_unfinished_job", AsyncMock(return_value=None))
    resolve_calls: list[Any] = []
    provider = SimpleNamespace(name="fake_provider")
    model_cfg = SimpleNamespace(name="fake-model")

    def _resolve(configured: Any):
        resolve_calls.append(configured)
        return provider, model_cfg

    monkeypatch.setattr(llmService, "resolve_model", Mock(side_effect=_resolve))
    return resolve_calls


@pytest.mark.asyncio
async def test_agent_detail_includes_employ_status_driver_and_allow_lists(monkeypatch) -> None:
    """详情必须能看到 `employ_status` / `driver` / `allow_tools` / `allow_skills`（不用去查库）。"""
    agent = _agent(
        7, "bob",
        employ_status=EmployStatus.ON_BOARD,
        driver=DriverType.NATIVE,
        allow_tools=["Category:Read", "send_chat_msg"],
        allow_skills=["frontend-design"],
    )
    _patch_agent_read(monkeypatch, [agent])

    result = await tools.get_agent_info(agent_id=7, _context=_ctx())

    assert result["success"] is True, result
    detail = result["agent"]
    assert detail["employ_status"] == "ON_BOARD", detail
    assert detail["driver"] == "native", detail
    assert detail["allow_tools"] == ["Category:Read", "send_chat_msg"], detail
    assert detail["allow_skills"] == ["frontend-design"], detail


@pytest.mark.asyncio
async def test_agent_detail_null_allow_lists_mean_default(monkeypatch) -> None:
    """未显式配置时四字段也必须在场（`allow_*` 为 null = 默认授予 / 全部技能）。"""
    agent = _agent(7, "bob", employ_status=EmployStatus.OFF_BOARD, allow_tools=None, allow_skills=None)
    _patch_agent_read(monkeypatch, [agent])

    result = await tools.get_agent_info(agent_id=7, _context=_ctx())

    detail = result["agent"]
    assert detail["employ_status"] == "OFF_BOARD", detail
    assert detail["allow_tools"] is None and detail["allow_skills"] is None, detail
    assert detail["driver"] == "tsp", detail


@pytest.mark.asyncio
async def test_agent_list_mode_does_not_gain_detail_only_fields(monkeypatch) -> None:
    """列表模式（`agent ls`）不带这 4 个字段：保持轻量，避免给列表加 N 次解析。"""
    resolve_calls = _patch_agent_read(monkeypatch, [_agent(7, "bob")])

    result = await tools.get_agent_info(_context=_ctx())

    assert result["success"] is True, result
    row = result["agents"][0]
    for key in ("employ_status", "driver", "allow_tools", "allow_skills"):
        assert key not in row, f"列表模式不该带详情专属字段 {key}：{row}"
    assert resolve_calls == [], f"列表模式不该解析模型：{resolve_calls}"


# ── 问题 5 + 问题 2 的 create_agent 返回文案与回显 ──────────────────────────

def _patch_create_world(
    monkeypatch,
    *,
    saved_model: str = "",
    effective: tuple[str, str] = ("default", "glm-5.4"),
) -> dict[str, Any]:
    """把 `_upsert_agent` 的新建路径下游换成替身；返回可断言的落库对象。"""
    saved = _agent(
        99, "newbie",
        model=saved_model,
        driver=DriverType.TSP,
        employ_status=EmployStatus.OFF_BOARD,
        allow_tools=None,
        allow_skills=None,
    )
    monkeypatch.setattr(tools.gtAgentManager, "batch_save_agents", AsyncMock())
    # `create_agent` 先按名字查重（→ 空）；`_upsert_agent` 先按名定位（→ None），落库后再回读（→ saved）。
    monkeypatch.setattr(
        tools.gtAgentManager, "get_team_agents_by_names", AsyncMock(return_value=[])
    )
    monkeypatch.setattr(tools.gtAgentManager, "get_agent", AsyncMock(side_effect=[None, saved]))
    monkeypatch.setattr(tools.gtAgentManager, "get_agent_by_id", AsyncMock(return_value=saved))
    # #612：新建前会做 display name 同队查重 ⇒ 这个虚构世界里此刻还没有其它成员
    # （落库后才回读，回读走 get_agent_by_id / get_agent，不走这里）。
    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        tools.gtRoleTemplateManager,
        "get_role_template_by_name",
        AsyncMock(return_value=SimpleNamespace(id=21, name="worker")),
    )
    monkeypatch.setattr(
        tools.gtRoleTemplateManager,
        "get_role_template_by_id",
        AsyncMock(return_value=SimpleNamespace(id=21, name="worker")),
    )
    monkeypatch.setattr(
        llmService,
        "resolve_model",
        Mock(return_value=(SimpleNamespace(name=effective[0]), SimpleNamespace(name=effective[1]))),
    )
    return {"saved": saved}


@pytest.mark.asyncio
async def test_create_agent_default_model_is_echoed_and_named_in_message(monkeypatch) -> None:
    """未指定 model：返回体 `effective_model` 回显，文案明说「未指定，走默认模型 X」。"""
    _patch_create_world(monkeypatch)

    result = await tools.create_agent(
        name="newbie", role_template_name="worker", _context=_ctx()
    )

    assert result["success"] is True, result
    assert result["agent"]["effective_model"] == "glm-5.4@default", result["agent"]
    message = result["message"]
    assert "未指定 model" in message, message
    assert "走默认模型 glm-5.4@default" in message, message


@pytest.mark.asyncio
async def test_create_agent_off_board_is_explained_in_message(monkeypatch) -> None:
    """新成员默认离职态必须在文案里解释清楚（否则执行人会以为状态不对、甚至去查库）。"""
    _patch_create_world(monkeypatch)

    result = await tools.create_agent(
        name="newbie", role_template_name="worker", _context=_ctx()
    )

    message = result["message"]
    assert result["agent"]["employ_status"] == "OFF_BOARD", result["agent"]
    assert "离职态" in message, message
    assert "OFF_BOARD" in message, message
    assert "reload" in message and "即在岗" in message, message


@pytest.mark.asyncio
async def test_create_agent_explicit_model_is_echoed(monkeypatch) -> None:
    """显式给 model 时同样回显 effective_model，文案写「使用模型 X]。"""
    _patch_create_world(monkeypatch, saved_model="glm-4.6")

    result = await tools.create_agent(
        name="newbie", role_template_name="worker", model="glm-4.6", _context=_ctx()
    )

    assert result["success"] is True, result
    assert result["agent"]["effective_model"] == "glm-5.4@default", result["agent"]
    assert "使用模型 glm-5.4@default" in result["message"], result["message"]
    assert "未指定 model" not in result["message"], result["message"]


@pytest.mark.asyncio
async def test_create_agent_effective_model_null_when_unresolvable(monkeypatch) -> None:
    """解析不出默认模型（如槽位缺失）时：`effective_model` 为 null，文案明确说不出来而不是瞎猜。"""
    _patch_create_world(monkeypatch)
    monkeypatch.setattr(llmService, "resolve_model", Mock(side_effect=ValueError("no slot")))

    result = await tools.create_agent(
        name="newbie", role_template_name="worker", _context=_ctx()
    )

    assert result["success"] is True, result
    assert result["agent"]["effective_model"] is None, result["agent"]
    assert "未能解析" in result["message"] or "无法解析" in result["message"], result["message"]


@pytest.mark.asyncio
async def test_update_agent_message_unchanged_no_effective_model_key(monkeypatch) -> None:
    """`update_agent` 的返回保持不变（本单只要求 `create_agent` 回显）——避免顺手改大面。"""
    existing = _agent(11, "alice", model="old")
    monkeypatch.setattr(tools.gtAgentManager, "get_agent_by_id", AsyncMock(return_value=existing))
    monkeypatch.setattr(tools.gtAgentManager, "batch_save_agents", AsyncMock())
    monkeypatch.setattr(tools.gtAgentManager, "get_team_all_agents", AsyncMock(return_value=[existing]))
    monkeypatch.setattr(
        tools.gtRoleTemplateManager, "get_role_template_by_id",
        AsyncMock(return_value=SimpleNamespace(id=21, name="worker")),
    )
    monkeypatch.setattr(llmService, "resolve_model", Mock(side_effect=AssertionError("更新不该解析模型")))

    result = await tools.update_agent(agent_id=11, model="new", _context=_ctx())

    assert result["success"] is True, result
    assert "effective_model" not in result["agent"], result["agent"]
    assert result["message"] == "已更新成员 alice。配置已保存，需要 reload_team 后生效。", result["message"]


# ── 追加 4 条：文案/文档契约（Operator 2026-12-15 01:59 批）─────────────────────

def _param_doc(tool_func, param: str) -> str:
    """取出某个工具 docstring 里 `param:` 那一段说明（含续行）。"""
    doc = tool_func.__doc__ or ""
    lines = doc.splitlines()
    collected: list[str] = []
    in_block = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith(f"{param}:"):
            in_block = True
            collected.append(stripped)
            continue
        if in_block:
            # 续行比参数行缩进更深；空行或回到同级即结束。
            if not stripped or stripped.split(":")[0].isidentifier():
                break
            collected.append(stripped)
    return " ".join(collected)


def test_update_room_docstring_says_dept_rooms_are_out_of_scope() -> None:
    """`update_room` 的说明必须点明「DEPT 房间不受管、会被拒」，别让人试错。"""
    doc = tools.update_room.__doc__ or ""
    assert "DEPT 房间不受 update_room 管理" in doc, doc
    assert "部门树" in doc, doc
    assert "ROOM_DEPT_PROTECTED" in doc, doc


def test_dept_responsibility_docstring_blocks_initial_topic_route() -> None:
    """两个部门工具的 `responsibility` 说明要写清「部门级说明写这里、房间 initial_topic 不改」。"""
    for func in (tools.create_dept, tools.update_dept):
        text = _param_doc(func, "responsibility")
        assert text, f"{func.__name__} 缺 responsibility 参数说明"
        assert "部门级说明" in text, f"{func.__name__}: {text}"
        assert "分工" in text and "评审流程" in text, f"{func.__name__}: {text}"
        assert "initial_topic" in text and "不开放修改" in text, f"{func.__name__}: {text}"


def test_reload_team_docstring_is_plain_wording() -> None:
    """`reload_team` 说明改回 Operator 口径：重启全团队 + 中断后自动恢复，**不引导去查 status**。"""
    doc = " ".join((tools.reload_team.__doc__ or "").split())
    assert "会重启团队内所有 agent" in doc, doc
    assert "正在执行的任务会被中断，之后自动恢复" in doc, doc
    assert "配置变更需重载后才生效" in doc, doc
    assert "status" not in doc.lower(), f"不该引导去查状态：{doc}"


@pytest.mark.asyncio
async def test_dept_room_update_rejection_points_to_update_dept(monkeypatch) -> None:
    """DEPT 房间拒绝改的报错必须给出**正确落点**（改 responsibility 走 update_dept），
    而不是只说「请通过部门树管理」把人晾在那。"""
    dept_room = GtRoom(
        id=9,
        team_id=TEAM_ID,
        name="研发部",
        type=RoomType.GROUP,
        initial_topic="",
        max_rounds=10,
        agent_ids=[1, 2],
        biz_id="DEPT:1",
        tags=["DEPT"],
    )
    monkeypatch.setattr(roomCore.gtRoomManager, "get_rooms_by_team", AsyncMock(return_value=[]))
    monkeypatch.setattr(roomCore.gtRoomManager, "get_room_by_id", AsyncMock(return_value=dept_room))

    with pytest.raises(TogoException) as exc_info:
        await roomCore.upsert_room(
            team_id=TEAM_ID,
            name="研发部",
            agent_ids=[1, 2],
            initial_topic="t",
            room_id=9,
        )

    assert exc_info.value.error_code == "ROOM_DEPT_PROTECTED"
    message = str(exc_info.value)
    assert "DEPT 房间不允许直接修改，请通过部门树管理" in message, message
    assert "update_dept" in message and "responsibility" in message, message
