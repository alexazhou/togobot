"""Task / Event 附件（#786）的真后端端到端：真 HTTP + 真 multipart 上传 + 真 WS 推送。

**为什么必须落在 `tests/api`**：本单有三条判据只有在真进程上跑一遍才算数 ——

1. `POST /teams/<id>/tasks/create.json`、`POST /tasks/<id>/comment.json`、
   `POST /tasks/<id>/action.json` 三个入口都把 `resource_ids` 透到了库里，
   并且 `GET /tasks/<id>.json` / `GET /tasks/<id>/events.json` 把它们还原成结构化
   `attachments`（文件名 / MIME 来自 `GtResource`，不是调用方传的）；
2. **WebSocket 推送与 HTTP 查询同口径**：`TASK_CREATED`（`wsController` 消费
   `taskService` 预先解析好的 `attachments`）与 `TASK_EVENT_APPENDED` 的
   `task` / `task_event` dict 里附件结构逐字段等于 HTTP 结果，且不夹带原始 JSON 列；
3. 资源被物理删除后详情返回 `missing: true` 降级项而不 500（不做 blob 预检）。

数据准备全部走真 HTTP（与前端 / Agent 工具同一条路），不裸写 sqlite。

**为什么建单一律带 `hold_on_create=True`**：e2e 团队的 alice/bob 是真 Agent，
`TASK_EVENT_APPENDED` 会触发调度器给持棒人入队 `TODO_TASK` 并拉起 worker（打 mock LLM）。
本文件只验附件链路（与任务状态无关：注入 `attachments` 的代码在出口侧，`TODO` 与
`ON_HOLD` 走同一条），不引入后台 turn 的噪声。「Agent 唤醒通知里能看到附件」已由
`tests/unit/service/agentService/test_prompt_builder.py` 钉住。
"""

from __future__ import annotations

import json
import time
import uuid
from datetime import datetime, timezone

import aiohttp
import async_timeout

from ...base import ServiceTestCase

_TEAM = "e2e"

#: 任意 MIME 都可做任务附件（不限图片）：一份 markdown + 一份 pdf。
_MD_BYTES = "# 附件正文\n".encode()
_PDF_BYTES = b"%PDF-1.4 task attachment test"


def _uniq(prefix: str) -> str:
    """同一后端进程内多次运行不互相干扰（文件名/标题都带唯一后缀）。"""
    return f"{prefix}-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"


class TestTaskResourceAttachmentsApi(ServiceTestCase):
    requires_backend = True
    requires_mock_llm = True

    # ------------------------------------------------------------------ #
    # 辅助
    # ------------------------------------------------------------------ #
    async def _team_and_agent(self, client: aiohttp.ClientSession) -> tuple[int, int]:
        async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
            assert resp.status == 200, await resp.text()
            teams = (await resp.json())["teams"]
        team_id = next(item["id"] for item in teams if item["name"] == _TEAM)
        async with client.get(f"{self.backend_base_url}/teams/{team_id}.json") as resp:
            assert resp.status == 200, await resp.text()
            detail = await resp.json()
        return team_id, detail["agents"][0]["id"]

    async def _upload(
        self,
        client: aiohttp.ClientSession,
        team_id: int,
        *,
        filename: str,
        content: bytes,
        resource_path: str | None = None,
    ) -> tuple[int, dict]:
        form = aiohttp.FormData()
        form.add_field("file", content, filename=filename, content_type="application/octet-stream")
        if resource_path is not None:
            form.add_field("resource_path", resource_path)
        async with client.post(
            f"{self.backend_base_url}/teams/{team_id}/resources/upload.json", data=form
        ) as resp:
            return resp.status, await resp.json()

    async def _upload_doc(
        self, client: aiohttp.ClientSession, team_id: int, *, ext: str = ".md"
    ) -> dict:
        """上传一份**非图片**资源（走 `/.auto/task` 自动映射，与 TUI / 前端同一条路）。"""
        content = _MD_BYTES if ext == ".md" else _PDF_BYTES
        status, body = await self._upload(
            client,
            team_id,
            filename=f"{_uniq('附件')}{ext}",
            content=content,
            resource_path="/.auto/task",
        )
        assert status == 200, body
        return body

    async def _create_task(
        self,
        client: aiohttp.ClientSession,
        team_id: int,
        agent_id: int,
        *,
        title: str,
        resource_ids: list[int] | None = None,
    ) -> tuple[int, dict]:
        payload: dict = {
            "title": title,
            "stages": [{"owner_id": agent_id, "node_type": "EXECUTION", "name": "执行"}],
            "hold_on_create": True,
        }
        if resource_ids is not None:
            payload["resource_ids"] = resource_ids
        async with client.post(
            f"{self.backend_base_url}/teams/{team_id}/tasks/create.json", json=payload
        ) as resp:
            return resp.status, await resp.json()

    async def _task_detail(self, client: aiohttp.ClientSession, task_id: int) -> dict:
        async with client.get(f"{self.backend_base_url}/tasks/{task_id}.json") as resp:
            assert resp.status == 200, await resp.text()
            return await resp.json()

    async def _task_events(
        self, client: aiohttp.ClientSession, task_id: int, **params
    ) -> dict:
        async with client.get(
            f"{self.backend_base_url}/tasks/{task_id}/events.json", params=params or None
        ) as resp:
            assert resp.status == 200, await resp.text()
            return await resp.json()

    async def _wait_ws_event(self, ws, predicate, *, timeout: float = 15.0) -> dict:
        """等一条满足 `predicate` 的 WS 文本消息（不匹配的照常丢弃）。"""
        async with async_timeout.timeout(timeout):
            async for msg in ws:
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                data = json.loads(msg.data)
                if predicate(data):
                    return data
        raise AssertionError("等待 WS 消息超时")

    def _expected_attachment(self, resource: dict) -> dict:
        """`GtResource` → 期望的附件元信息（纯引用：文件名=MIME 都取库里的）。"""
        return {
            "resource_id": resource["id"],
            "filename": resource["resource_path"].rsplit("/", 1)[-1],
            "resource_path": resource["resource_path"],
            "mime_type": resource["mime_type"],
            "size_bytes": resource["size_bytes"],
        }

    # ------------------------------------------------------------------ #
    # 1. 建单挂附件：HTTP 响应 / 详情 / 事件 / WS 四路同口径
    # ------------------------------------------------------------------ #
    async def test_create_task_with_attachments_over_http_and_ws(self):
        title = _uniq("带附件的任务")
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            md = await self._upload_doc(client, team_id)
            pdf = await self._upload_doc(client, team_id, ext=".pdf")
            assert md["mime_type"] == "text/markdown", md
            assert pdf["mime_type"] == "application/pdf", pdf

            ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"
            async with client.ws_connect(ws_url) as ws:
                status, body = await self._create_task(
                    client,
                    team_id,
                    agent_id,
                    title=title,
                    resource_ids=[md["id"], pdf["id"]],
                )
                assert status == 200, body
                task_id = body["task"]["id"]

                created = await self._wait_ws_event(
                    ws,
                    lambda d: d.get("event") == "task_created"
                    and (d.get("task") or {}).get("id") == task_id,
                )

            detail = await self._task_detail(client, task_id)
            events = await self._task_events(client, task_id)

        expected = [self._expected_attachment(md), self._expected_attachment(pdf)]

        # ① 建单响应（`create_task` → `get_task` 口径）
        created_task = body["task"]
        assert created_task["resource_ids"] == [md["id"], pdf["id"]]
        assert created_task["attachments"] == expected
        assert not [key for key in created_task if key.endswith("_json")]

        # ② 详情接口与建单响应逐字段一致（含顺序）
        assert detail["task"]["resource_ids"] == [md["id"], pdf["id"]]
        assert detail["task"]["attachments"] == expected

        # ③ WS `TASK_CREATED` 与 HTTP 同口径，且载荷里不再残留 `attachments` 原值
        ws_task = created["task"]
        assert ws_task["attachments"] == expected
        # `taskService` 随载荷送来的 `attachments` 已被 `wsController` 消费进 `task` dict，
        # 载荷顶层不得残留第二份（否则前端会看到两份、口径还可能不一致）
        assert "attachments" not in created, sorted(created)
        assert not [key for key in ws_task if key.endswith("_json")]

        # ④ `CREATED` 事件不重复挂任务附件（附件属于任务本体）；对外一律数组
        created_event = next(e for e in events["events"] if e["action_type"] == "CREATED")
        assert created_event["resource_ids"] == []
        assert created_event["attachments"] == []
        for event in events["events"]:
            assert isinstance(event.get("attachments"), list), event
            assert isinstance(event.get("resource_ids"), list), event
            assert not [key for key in event if key.endswith("_json")]

    # ------------------------------------------------------------------ #
    # 2. 纯附件评论：`POST /tasks/<id>/comment.json` + WS `TASK_EVENT_APPENDED`
    # ------------------------------------------------------------------ #
    async def test_comment_with_attachment_only_shows_up_in_http_and_ws(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            md = await self._upload_doc(client, team_id)
            status, body = await self._create_task(
                client, team_id, agent_id, title=_uniq("只发附件评论")
            )
            assert status == 200, body
            task_id = body["task"]["id"]

            ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"
            async with client.ws_connect(ws_url) as ws:
                async with client.post(
                    f"{self.backend_base_url}/tasks/{task_id}/comment.json",
                    json={"content": "", "resource_ids": [md["id"]]},
                ) as resp:
                    assert resp.status == 200, await resp.text()
                    comment = await resp.json()

                appended = await self._wait_ws_event(
                    ws,
                    lambda d: d.get("event") == "task_event_appended"
                    and (d.get("task_event") or {}).get("task_id") == task_id,
                )

            events = await self._task_events(client, task_id)

        expected = [self._expected_attachment(md)]
        # 正文为空、只挂附件 —— 附件是这条评论唯一的内容载体
        assert comment["content"] == ""
        assert comment["resource_ids"] == [md["id"]]
        assert comment["attachments"] == expected

        ws_event = appended["task_event"]
        assert ws_event["id"] == comment["id"], "WS 推的应是刚追加的那条事件"
        assert ws_event["attachments"] == expected
        assert ws_event["content"] == ""
        assert not [key for key in ws_event if key.endswith("_json")]

        stored = next(e for e in events["events"] if e["id"] == comment["id"])
        assert stored["attachments"] == expected
        assert stored["resource_ids"] == [md["id"]]

    async def test_comment_rejects_empty_content_and_empty_resource_ids(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            status, body = await self._create_task(
                client, team_id, agent_id, title=_uniq("空评论拒绝")
            )
            assert status == 200, body
            task_id = body["task"]["id"]

            async with client.post(
                f"{self.backend_base_url}/tasks/{task_id}/comment.json",
                json={"content": "   ", "resource_ids": []},
            ) as resp:
                assert resp.status == 400
                rejected = await resp.json()

            events = await self._task_events(client, task_id)

        assert rejected.get("error_code") == "empty_note", rejected
        assert "resource_ids" in (rejected.get("error_desc") or rejected.get("message") or "")
        assert len(events["events"]) == 1, "被拒的评论不得落事件"

    # ------------------------------------------------------------------ #
    # 3. 动作入口（`action.json`）也能挂附件
    # ------------------------------------------------------------------ #
    async def test_action_endpoint_accepts_resource_ids(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            pdf = await self._upload_doc(client, team_id, ext=".pdf")
            status, body = await self._create_task(
                client, team_id, agent_id, title=_uniq("取消并附原因文件")
            )
            assert status == 200, body
            task_id = body["task"]["id"]

            async with client.post(
                f"{self.backend_base_url}/tasks/{task_id}/action.json",
                json={"action": "cancel", "note": "附上取消依据", "resource_ids": [pdf["id"]]},
            ) as resp:
                assert resp.status == 200, await resp.text()
                action_body = await resp.json()

            detail = await self._task_detail(client, task_id)
            events = await self._task_events(client, task_id)

        expected = [self._expected_attachment(pdf)]
        assert action_body["task"]["status"] == "CANCELLED", action_body
        assert detail["task"]["status"] == "CANCELLED"

        cancel_event = next(e for e in events["events"] if e["action_type"] == "CANCEL")
        assert cancel_event["resource_ids"] == [pdf["id"]]
        assert cancel_event["attachments"] == expected

    # ------------------------------------------------------------------ #
    # 4. 资源被删除 ⇒ `missing: true` 降级项（不报错、不做 blob 预检）
    # ------------------------------------------------------------------ #
    async def test_deleted_resource_degrades_to_missing_item(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            kept = await self._upload_doc(client, team_id)
            doomed = await self._upload_doc(client, team_id, ext=".pdf")
            status, body = await self._create_task(
                client,
                team_id,
                agent_id,
                title=_uniq("附件被删后降级"),
                resource_ids=[kept["id"], doomed["id"]],
            )
            assert status == 200, body
            task_id = body["task"]["id"]

            # 设计 D3：delete_resource 不因「被任务引用」而拦截
            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/resources/{doomed['id']}/delete.json"
            ) as resp:
                assert resp.status == 200, await resp.text()

            detail = await self._task_detail(client, task_id)

        attachments = detail["task"]["attachments"]
        assert [a["resource_id"] for a in attachments] == [kept["id"], doomed["id"]]
        assert attachments[0] == self._expected_attachment(kept), "存活的那条不该受影响"
        assert attachments[1] == {
            "resource_id": doomed["id"],
            "filename": "",
            "resource_path": "",
            "mime_type": "",
            "size_bytes": 0,
            "missing": True,
        }
        # 存活项不得被误标 missing（区分「缺失」与「本来就有」）
        assert "missing" not in attachments[0]
        # `resource_ids` 原样保留（引用不做快照、也不因删除被清掉）
        assert detail["task"]["resource_ids"] == [kept["id"], doomed["id"]]

    # ------------------------------------------------------------------ #
    # 5. 校验拦截（HTTP 层要能看到可读错误码）
    # ------------------------------------------------------------------ #
    async def test_rejects_unknown_resource_id(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            title = _uniq("不存在的资源")
            status, body = await self._create_task(
                client, team_id, agent_id, title=title, resource_ids=[999999999]
            )
            async with client.get(f"{self.backend_base_url}/teams/{team_id}/tasks.json") as resp:
                assert resp.status == 200, await resp.text()
                listed = await resp.json()

        assert status == 400, body
        assert body.get("error_code") == "resource_not_found", body
        assert not [t for t in listed["tasks"] if t["title"] == title], "校验失败不得落任务"

    async def test_dedupes_before_counting_and_rejects_more_than_ten(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)

            # 先去重再比：同一个 id 传两遍不算 2 个附件，落地只留一个（保序）
            md = await self._upload_doc(client, team_id)
            status, body = await self._create_task(
                client, team_id, agent_id, title=_uniq("重复 id 去重"), resource_ids=[md["id"], md["id"]]
            )
            assert status == 200, body
            assert body["task"]["resource_ids"] == [md["id"]]
            assert body["task"]["attachments"] == [self._expected_attachment(md)]

            # 11 个不同资源 ⇒ 超上限（上限 10）
            many = [await self._upload_doc(client, team_id) for _ in range(11)]
            title = _uniq("超上限")
            status, rejected = await self._create_task(
                client,
                team_id,
                agent_id,
                title=title,
                resource_ids=[item["id"] for item in many],
            )
            async with client.get(f"{self.backend_base_url}/teams/{team_id}/tasks.json") as resp:
                listed = await resp.json()

        assert status == 400, rejected
        assert rejected.get("error_code") == "task_attachment_too_many", rejected
        assert not [t for t in listed["tasks"] if t["title"] == title], "校验失败不得落任务"

    # ------------------------------------------------------------------ #
    # 6. `/.auto/task` 自动路径（T2 / T5）在 HTTP 上传口成立
    # ------------------------------------------------------------------ #
    async def test_auto_task_alias_maps_into_task_dir_and_other_auto_paths_rejected(self):
        day_before = datetime.now(timezone.utc).strftime("%Y%m%d")
        async with aiohttp.ClientSession() as client:
            team_id, _agent_id = await self._team_and_agent(client)

            async with client.get(
                f"{self.backend_base_url}/teams/{team_id}/resources/list.json"
            ) as resp:
                assert resp.status == 200
                before = await resp.json()

            doc = await self._upload_doc(client, team_id)
            day_after = datetime.now(timezone.utc).strftime("%Y%m%d")

            async with client.get(
                f"{self.backend_base_url}/teams/{team_id}/resources/list.json"
            ) as resp:
                assert resp.status == 200
                after = await resp.json()

            status, rejected = await self._upload(
                client,
                team_id,
                filename="bad.md",
                content=_MD_BYTES,
                resource_path="/.auto/other",
            )

        name = doc["resource_path"].rsplit("/", 1)[-1]
        assert doc["resource_path"] in {
            f"/.system/task/{day_before}/{name}",
            f"/.system/task/{day_after}/{name}",
        }, doc
        # 自动落进系统附件目录 ⇒ 默认不进资源管理列表 / 总数
        assert after["total"] == before["total"], "任务附件不得计入资源总数"
        assert doc["id"] not in [item["id"] for item in after["resources"]]

        assert status == 400, rejected
        assert rejected.get("error_code") == "resource_path_reserved", rejected
        assert "/.auto/" in rejected.get("error_desc", ""), rejected
