"""#745：`create_task` 成功提示收成一句（工具层判据）。

背景（Operator 定稿，见任务 #745 事件 #4454）：旧提示是「`任务已创建，…`；建单后系统会自动
给当前持棒人派 TODO_TASK job 并拉起消费，无需另发 send_chat_msg 通知（依赖未满足为 PENDING /
自建自派 / 持棒人为特殊 Agent 或已离职时不派）。」——成功返回里把工具 description 里的例外
清单又抄了一遍。定稿收成一句括号：`（已自动通知当前处理人<名字>）`。

这里钉两条**工具层**的判据（服务层的三态口径见 `tests/unit/service/test_task_service.py`、
console 真入口见 `tests/integration/test_funcToolService/test_console_task.py`）：

1. 工具原样透出服务层给的那句 `hint`，`message` 里能看到它、且不再夹带派发规则长文；
2. 「`hint` 必须能在 `message` 里看到」这条既有约束不因文案变短而松掉——服务层若把
   这句从 `message` 里漏掉，工具层负责补上（否则模型只看到 `hint` 键、正文里没有）。
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from dal.db import gtAgentManager
from service import taskService
from service.funcToolService import tools
from service.roomService import ToolCallContext

TEAM_ID = 1
AGENT_ID = 7


def _ctx() -> ToolCallContext:
    return ToolCallContext(agent_id=AGENT_ID, team_id=TEAM_ID, tool_name="test")


@pytest.fixture
def allow_task_creation(monkeypatch):
    """放行 create_task 的权限/链校验（本文件只测提示，不重复造部门树）。"""
    from service import deptService

    async def _no_subordinates(*_args, **_kwargs):
        return []

    async def _no_stage_owner_error(*_args, **_kwargs):
        return None

    monkeypatch.setattr(deptService, "get_sub_agent_ids", _no_subordinates)
    monkeypatch.setattr(taskService, "_validate_stage_owners", _no_stage_owner_error)


@pytest.mark.asyncio
async def test_tool_passes_through_terse_hint(env, allow_task_creation, monkeypatch):
    """真入口：`hint` 是服务层那句短提示，`message` 里看得到，且不再有旧长文。"""
    monkeypatch.setattr(
        gtAgentManager,
        "get_agents_by_ids",
        AsyncMock(return_value=[SimpleNamespace(id=AGENT_ID, display_name="阿张")]),
    )

    result = await tools.create_task(
        title="工具提示", stages=[AGENT_ID], _context=_ctx()
    )

    assert result["success"] is True, result
    hint = result["hint"]
    assert hint == "（已自动通知当前处理人阿张）", hint
    assert result["message"] == f"任务已创建，task_id={result['task_id']}，状态=TODO{hint}"
    # 旧长文不得回潮（例外清单归 description，不进成功返回）
    assert "TODO_TASK" not in result["message"], result["message"]
    assert "send_chat_msg" not in result["message"], result["message"]


@pytest.mark.asyncio
async def test_tool_appends_hint_when_message_lacks_it(monkeypatch):
    """兜底：服务层返回 `hint` 却没拼进 `message` 时，工具层补上（约束不回退）。"""
    fake = AsyncMock(
        return_value={
            "success": True,
            "task_id": 1,
            "message": "任务已创建，task_id=1，状态=TODO",
            "hint": "（已自动通知当前处理人阿张）",
        }
    )
    monkeypatch.setattr(taskService, "create_task", fake)

    result = await tools.create_task(title="兜底", stages=[AGENT_ID], _context=_ctx())

    assert result["message"] == (
        "任务已创建，task_id=1，状态=TODO（已自动通知当前处理人阿张）"
    ), result["message"]
    assert result["hint"] in result["message"]


@pytest.mark.asyncio
async def test_tool_does_not_touch_failed_result(monkeypatch):
    """失败返回原样透出：不许给失败体补提示（既有的错误结构不动）。"""
    failure = {"success": False, "message": "stages 不能为空", "error_code": "invalid_stages"}
    monkeypatch.setattr(taskService, "create_task", AsyncMock(return_value=dict(failure)))

    result = await tools.create_task(title="失败", stages=[AGENT_ID], _context=_ctx())

    assert result == failure, result
