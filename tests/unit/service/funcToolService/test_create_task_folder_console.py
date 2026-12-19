from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from constants import ToolVisibility
from exception import ForwardToolCall, TogoException
from service.agentService import toolRegistry
from service.funcToolService import core as funcCore
from service.funcToolService.consoleTool import console
from service.funcToolService.tools import create_task_folder, modify_task_folder
from service.roomService.core import ToolCallContext


@pytest.mark.asyncio
async def test_create_task_folder_is_console_only_and_not_directly_exposed():
    funcCore.load_func_tools()
    registry = toolRegistry.AgentToolRegistry()
    for tool in funcCore.get_all_tools():
        registry.register(tool, funcCore.run_tool_call)
    registered = registry.get_registered_tool("create_task_folder")
    assert registered is not None
    assert registered.effective_visibility == ToolVisibility.CONSOLE_ONLY
    exposed = {item.function.name for item in funcCore.get_tools()}
    assert "create_task_folder" not in exposed


@pytest.mark.asyncio
async def test_console_task_folder_create_via_flags(monkeypatch: pytest.MonkeyPatch):
    import service.taskFolderService as taskFolderService

    create_mock = AsyncMock(
        return_value={"success": True, "folder": {"id": 12, "name": "前端优化", "parent_id": None}}
    )
    monkeypatch.setattr(taskFolderService, "create_folder", create_mock)

    ctx = ToolCallContext(team_id=2, agent_id=7)
    with pytest.raises(ForwardToolCall) as exc_info:
        await console('task folder-create --name "前端优化"', _context=ctx)

    assert exc_info.value.tool_name == "create_task_folder"
    res = await create_task_folder(**exc_info.value.tool_args, _context=ctx)
    assert res["success"] is True
    assert res["folder"]["id"] == 12
    create_mock.assert_awaited_once_with(2, name="前端优化", parent_id=None)


@pytest.mark.asyncio
async def test_console_task_folder_create_via_payload(monkeypatch: pytest.MonkeyPatch):
    import service.taskFolderService as taskFolderService

    create_mock = AsyncMock(
        return_value={"success": True, "folder": {"id": 15, "name": "子目录", "parent_id": 12}}
    )
    monkeypatch.setattr(taskFolderService, "create_folder", create_mock)

    ctx = ToolCallContext(team_id=2, agent_id=7)
    with pytest.raises(ForwardToolCall) as exc_info:
        await console(
            "task folder-create --from payload",
            payload={"name": "子目录", "parent_id": 12},
            _context=ctx,
        )

    assert exc_info.value.tool_name == "create_task_folder"
    res = await create_task_folder(**exc_info.value.tool_args, _context=ctx)
    assert res["success"] is True
    assert res["folder"]["parent_id"] == 12
    create_mock.assert_awaited_once_with(2, name="子目录", parent_id=12)


@pytest.mark.asyncio
async def test_console_task_folder_create_maps_togo_exception(monkeypatch: pytest.MonkeyPatch):
    import service.taskFolderService as taskFolderService

    create_mock = AsyncMock(side_effect=TogoException("同级已存在同名目录", error_code="folder_name_conflict"))
    monkeypatch.setattr(taskFolderService, "create_folder", create_mock)

    ctx = ToolCallContext(team_id=2, agent_id=7)
    with pytest.raises(ForwardToolCall) as exc_info:
        await console('task folder-create --name "重复"', _context=ctx)

    res = await create_task_folder(**exc_info.value.tool_args, _context=ctx)
    assert res["success"] is False
    assert res["error_code"] == "folder_name_conflict"
    assert "同名" in res["message"]


@pytest.mark.asyncio
async def test_console_help_task_folder_create():
    res = await console("help task folder-create", _context=ToolCallContext(team_id=2, agent_id=7))
    assert res["success"] is True
    text = str(res)
    assert "--name" in text
    assert "--parent-id" in text


@pytest.mark.asyncio
async def test_modify_task_folder_is_console_only_and_works(monkeypatch: pytest.MonkeyPatch):
    import service.taskFolderService as taskFolderService

    funcCore.load_func_tools()
    registry = toolRegistry.AgentToolRegistry()
    for tool in funcCore.get_all_tools():
        registry.register(tool, funcCore.run_tool_call)
    registered = registry.get_registered_tool("modify_task_folder")
    assert registered is not None
    assert registered.effective_visibility == ToolVisibility.CONSOLE_ONLY
    exposed = {item.function.name for item in funcCore.get_tools()}
    assert "modify_task_folder" not in exposed

    modify_mock = AsyncMock(
        return_value={"success": True, "folder": {"id": 12, "name": "新目录名", "parent_id": 5}}
    )
    monkeypatch.setattr(taskFolderService, "modify_folder", modify_mock)

    ctx = ToolCallContext(team_id=2, agent_id=7)
    with pytest.raises(ForwardToolCall) as exc_info:
        await console('task folder-modify 12 --name "新目录名" --parent-id 5', _context=ctx)

    assert exc_info.value.tool_name == "modify_task_folder"
    res = await modify_task_folder(**exc_info.value.tool_args, _context=ctx)
    assert res["success"] is True
    assert res["folder"]["name"] == "新目录名"
    modify_mock.assert_awaited_once_with(2, 12, name="新目录名", parent_id=5)


@pytest.mark.asyncio
async def test_modify_task_folder_clear_parent_moves_to_root(monkeypatch: pytest.MonkeyPatch):
    import service.taskFolderService as taskFolderService

    modify_mock = AsyncMock(
        return_value={"success": True, "folder": {"id": 12, "name": "原目录", "parent_id": None}}
    )
    monkeypatch.setattr(taskFolderService, "modify_folder", modify_mock)

    ctx = ToolCallContext(team_id=2, agent_id=7)
    with pytest.raises(ForwardToolCall) as exc_info:
        await console("task folder-modify 12 --clear-parent", _context=ctx)

    res = await modify_task_folder(**exc_info.value.tool_args, _context=ctx)
    assert res["success"] is True
    modify_mock.assert_awaited_once_with(
        2, 12, name=taskFolderService.UNSET, parent_id=None
    )


@pytest.mark.asyncio
async def test_console_help_task_folder_modify():
    res = await console("help task folder-modify", _context=ToolCallContext(team_id=2, agent_id=7))
    assert res["success"] is True
    text = str(res)
    assert "folder_id" in text
    assert "--name" in text
    assert "--parent-id" in text
    assert "--clear-parent" in text
