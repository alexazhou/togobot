"""`upload_resource` 工具入口的 `/.auto/chat` 自动映射（#771）。

三个入口（HTTP 上传 / console `resource upload` / `upload_resource` 工具）必须同口径：
映射本身只做在 `resourceService._ingest`，本文件钉的是**工具这一跳没有任何自造的路径
预处理**，并且模型/Agent 拿到的返回体符合契约：

- `resource_path="/.auto/chat"`（带不带结尾 `/`）⇒ 成功，`resource.resource_path` 是
  `/.system/chat/<yyyyMMdd>/<文件名>`；
- `/.auto/` 下其它路径 ⇒ 失败体 `error_code == "resource_path_reserved"`，`message`
  说明这是保留的自动映射前缀；
- 直调与 console 两跳失败口径一致（console 转发同一工具，故只在 console 侧钉转发，
  见 `test_resource_console_434.py`）。
"""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import patch

import pytest

from dal.db import gtResourceManager
from service import resourceService
from service.funcToolService import tools
from service.roomService import ToolCallContext

from tests.unit.service.conftest import AGENT_ID, TEAM_ID

#: 一段最小的 PNG 头（`detect_mime_type` 只看扩展名，内容无意义）。
_PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 8


def _context() -> ToolCallContext:
    return ToolCallContext(agent_id=AGENT_ID, team_id=TEAM_ID, tool_name="upload_resource")


async def _upload(env, *, file_path, resource_path):
    """跑一次 `upload_resource`：只替身 `_agent_workdir`（工具层读 Agent 行取工作目录），
    自动映射与入库全走真实现。"""
    with patch.object(tools, "_agent_workdir", lambda _agent_id: str(env.agent_workdir)):
        return await tools.upload_resource(
            file_path=str(file_path),
            resource_path=resource_path,
            _context=_context(),
        )


@pytest.fixture
def image(env, tmp_path):
    env.agent_workdir.mkdir(parents=True, exist_ok=True)
    target = env.agent_workdir / "shot.png"
    target.write_bytes(_PNG_BYTES)
    return target


async def test_upload_resource_auto_chat_alias_succeeds(env, image, monkeypatch):
    """工具入口：`/.auto/chat`（两种写法）都落到当天聊天图片目录。"""
    monkeypatch.setattr(resourceService, "_chat_attachment_day", lambda: "20261227")

    for alias in ("/.auto/chat", "/.auto/chat/"):
        result = await _upload(env, file_path=image, resource_path=alias)

        assert result["success"] is True, result
        assert result["resource"]["resource_path"] == "/.system/chat/20261227/shot.png"
        assert result["resource"]["mime_type"] == "image/png"
        assert "/.system/chat/20261227/shot.png" in result["message"]

    assert await gtResourceManager.count_resources(TEAM_ID, include_system=True) == 2


async def test_upload_resource_auto_chat_alias_uses_utc_day(env, image):
    """日期段按 UTC（与 Operator 前端发图同口径）。"""
    before = datetime.now(timezone.utc).strftime("%Y%m%d")
    result = await _upload(env, file_path=image, resource_path="/.auto/chat")
    after = datetime.now(timezone.utc).strftime("%Y%m%d")

    assert result.get("success") is True, result
    assert result["resource"]["resource_path"] in {
        f"/.system/chat/{before}/shot.png",
        f"/.system/chat/{after}/shot.png",
    }


async def test_upload_resource_rejects_other_auto_paths(env, image):
    """`/.auto/` 下其它路径 ⇒ 失败体带 `resource_path_reserved`，且不落库/不落盘。"""
    for bad in ("/.auto/other", "/.auto/", "/.auto/chat/x.png", "/.auto"):
        result = await _upload(env, file_path=image, resource_path=bad)

        assert result["success"] is False, result
        assert result["error_code"] == "resource_path_reserved", (bad, result)
        assert "/.auto/" in result["message"], (bad, result)
        assert "自动映射" in result["message"], (bad, result)

    assert await gtResourceManager.count_resources(TEAM_ID, include_system=True) == 0
    staging = env.root / resourceService.STAGING_DIR_NAME
    assert (not staging.is_dir()) or list(staging.iterdir()) == []
