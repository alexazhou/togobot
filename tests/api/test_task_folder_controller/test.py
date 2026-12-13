"""任务目录 HTTP 接口契约（#557 T3）。

判据只钉**前端要直接消费的形态**，不重复服务层已覆盖的业务规则细枝末节：

- `GET /teams/<id>/task_folders.json` 返回平铺 `{folders, count}`，字段名与 §step2 一致；
- `create` / `modify` / `delete` 的响应形状（含删除返回的两组 ID 与计数）；
- `modify` 的**三态语义**：字段缺席 = 不改、`parent_id: null` = 移到根级；
- `POST /tasks/<id>/folder.json` 改归属并回完整 task（前端直接替换缓存那一条）；
- 业务错误走 400 + `error_code`（`write_error` 统一通道），错误码就是前端要分支处理的值。

后端是独立子进程，测试进程不持有它的 ormService 绑定 ⇒ 造数用裸 sqlite3 直接写同一 DB 文件。
"""

import asyncio
import json
import os
import sqlite3
import sys
import threading
import traceback

import aiohttp
import async_timeout

from ...base import ServiceTestCase

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")

_TEAM = "e2e"


class TestTaskFolderController(ServiceTestCase):
    requires_backend = True
    requires_mock_llm = True

    # ------------------------------------------------------------------
    # 工具
    # ------------------------------------------------------------------

    async def _team_and_agent(self, client: aiohttp.ClientSession) -> tuple[int, int]:
        async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
            assert resp.status == 200
            teams = (await resp.json())["teams"]
        team_id = next(t for t in teams if t["name"] == _TEAM)["id"]

        async with client.get(f"{self.backend_base_url}/teams/{team_id}.json") as resp:
            assert resp.status == 200
            detail = await resp.json()
        return team_id, detail["agents"][0]["id"]

    def _seed_task(
        self,
        *,
        team_id: int,
        agent_id: int,
        title: str,
        folder_id: int | None = None,
        status: str = "IN_PROGRESS",
    ) -> int:
        """直接写一行任务（含当前持棒人），返回 task_id。

        `folder_id` / `status` 是 #557 计数接口要用的：未归类（NULL）、终态（DONE/CANCELLED）
        与进行中必须能分开观察。
        """
        with sqlite3.connect(self._get_test_db_path()) as conn:
            cursor = conn.execute(
                "INSERT INTO agent_tasks (team_id, title, description, assignee_id, creator_id,"
                " status, priority, depends_on, current_owner_id, folder_id)"
                " VALUES (?, ?, '', ?, ?, ?, 'NORMAL', '[]', ?, ?)",
                (team_id, title, agent_id, agent_id, status, agent_id, folder_id),
            )
            return int(cursor.lastrowid)

    async def _create_folder(
        self, client: aiohttp.ClientSession, team_id: int, name: str, parent_id=None
    ) -> dict:
        async with client.post(
            f"{self.backend_base_url}/teams/{team_id}/task_folders/create.json",
            json={"name": name, "parent_id": parent_id},
        ) as resp:
            assert resp.status == 200, await resp.text()
            return await resp.json()

    async def _post_expect_400(
        self, client: aiohttp.ClientSession, url: str, payload: dict
    ) -> dict:
        async with client.post(url, json=payload) as resp:
            assert resp.status == 400, f"期望 400，实际 {resp.status}: {await resp.text()}"
            return await resp.json()

    # ------------------------------------------------------------------
    # 列表与创建
    # ------------------------------------------------------------------

    async def test_list_returns_flat_folders_and_count(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            created = await self._create_folder(client, team_id, "接口测试-列表")

            async with client.get(
                f"{self.backend_base_url}/teams/{team_id}/task_folders.json"
            ) as resp:
                assert resp.status == 200
                data = await resp.json()

        assert isinstance(data["folders"], list)
        assert data["count"] == len(data["folders"])
        row = next(f for f in data["folders"] if f["id"] == created["folder"]["id"])
        # 前端直接消费的字段，一个都不能少
        assert set(row) >= {"id", "team_id", "name", "parent_id", "created_at", "updated_at"}
        assert row["team_id"] == team_id
        assert row["name"] == "接口测试-列表"
        assert row["parent_id"] is None
        assert isinstance(row["created_at"], str), "时间必须是字符串（前端不解析对象）"

    async def test_counts_returns_subtree_numbers_including_terminal(self):
        """`GET .../task_folders/counts.json`：字段名与数字口径（前端徽标 + 删除确认直接消费）。

        - `task_count` 子树聚合且**含** DONE/CANCELLED（删除确认框要的「会一起删多少条」）；
        - `active_count` 排除终态（目录徽标）；
        - 未归类单独给数，且**不受 `tasks.json` 分页影响**（这里任务数远小于 limit，
          分页口径另由服务层用例 `test_count_by_folder_is_not_affected_by_list_limit` 钉住）。
        """
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            parent = await self._create_folder(client, team_id, "计数-父")
            child = await self._create_folder(
                client, team_id, "计数-子", parent["folder"]["id"]
            )
            parent_id = parent["folder"]["id"]
            child_id = child["folder"]["id"]

            self._seed_task(
                team_id=team_id, agent_id=agent_id, title="计数-父-1", folder_id=parent_id
            )
            self._seed_task(
                team_id=team_id, agent_id=agent_id, title="计数-子-1", folder_id=child_id
            )
            self._seed_task(
                team_id=team_id, agent_id=agent_id, title="计数-子-已完成",
                folder_id=child_id, status="DONE",
            )
            self._seed_task(team_id=team_id, agent_id=agent_id, title="计数-未归类")

            async with client.get(
                f"{self.backend_base_url}/teams/{team_id}/task_folders/counts.json"
            ) as resp:
                assert resp.status == 200, await resp.text()
                data = await resp.json()

        assert isinstance(data["folders"], list)
        assert data["count"] == len(data["folders"])
        by_id = {row["folder_id"]: row for row in data["folders"]}
        assert set(by_id[parent_id]) >= {"folder_id", "task_count", "active_count"}
        assert by_id[parent_id]["task_count"] == 3, "父含子：父1 + 子1 + 子已完成"
        assert by_id[parent_id]["active_count"] == 2, "已完成不进 active_count"
        assert by_id[child_id]["task_count"] == 2
        assert by_id[child_id]["active_count"] == 1
        assert isinstance(data["unfiled_task_count"], int)
        assert data["unfiled_task_count"] >= 1, "至少含我刚才写的那条未归类任务"
        assert "unfiled_active_count" in data

    async def test_counts_unknown_team_returns_team_not_found(self):
        async with aiohttp.ClientSession() as client:
            async with client.get(
                f"{self.backend_base_url}/teams/999999/task_folders/counts.json"
            ) as resp:
                assert resp.status == 400
                body = await resp.json()

        assert body["error_code"] == "team_not_found"

    async def test_create_with_parent_returns_parent_id(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            parent = await self._create_folder(client, team_id, "接口测试-父")
            child = await self._create_folder(
                client, team_id, "接口测试-子", parent["folder"]["id"]
            )

        assert child["success"] is True
        assert child["folder"]["parent_id"] == parent["folder"]["id"]

    async def test_create_duplicate_name_returns_conflict_code(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            await self._create_folder(client, team_id, "接口测试-重名")

            body = await self._post_expect_400(
                client,
                f"{self.backend_base_url}/teams/{team_id}/task_folders/create.json",
                {"name": "接口测试-重名"},
            )

        assert body["error_code"] == "folder_name_conflict"

    async def test_create_beyond_depth_returns_depth_code(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            parent_id = None
            for level in range(4):
                created = await self._create_folder(
                    client, team_id, f"接口测试-深{level}", parent_id
                )
                parent_id = created["folder"]["id"]

            body = await self._post_expect_400(
                client,
                f"{self.backend_base_url}/teams/{team_id}/task_folders/create.json",
                {"name": "接口测试-深5", "parent_id": parent_id},
            )

        assert body["error_code"] == "folder_depth_exceeded"

    async def test_unknown_team_returns_team_not_found(self):
        async with aiohttp.ClientSession() as client:
            async with client.get(
                f"{self.backend_base_url}/teams/999999/task_folders.json"
            ) as resp:
                assert resp.status == 400
                body = await resp.json()

        assert body["error_code"] == "team_not_found"

    # ------------------------------------------------------------------
    # 修改：三态语义
    # ------------------------------------------------------------------

    async def test_modify_absent_field_keeps_position_and_null_moves_to_root(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            parent = await self._create_folder(client, team_id, "接口测试-移动父")
            child = await self._create_folder(
                client, team_id, "接口测试-移动子", parent["folder"]["id"]
            )
            child_id = child["folder"]["id"]

            # ① 只改名（parent_id 字段缺席）⇒ 位置不变
            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/task_folders/{child_id}/modify.json",
                json={"name": "接口测试-改名后"},
            ) as resp:
                assert resp.status == 200
                renamed = await resp.json()
            assert renamed["folder"]["name"] == "接口测试-改名后"
            assert renamed["folder"]["parent_id"] == parent["folder"]["id"]

            # ② parent_id: null ⇒ 移到根级（名称不变）
            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/task_folders/{child_id}/modify.json",
                json={"parent_id": None},
            ) as resp:
                assert resp.status == 200
                moved = await resp.json()
            assert moved["folder"]["parent_id"] is None
            assert moved["folder"]["name"] == "接口测试-改名后"

    async def test_modify_into_own_descendant_returns_cycle_code(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            root = await self._create_folder(client, team_id, "接口测试-环根")
            child = await self._create_folder(
                client, team_id, "接口测试-环子", root["folder"]["id"]
            )

            body = await self._post_expect_400(
                client,
                f"{self.backend_base_url}/teams/{team_id}/task_folders/"
                f"{root['folder']['id']}/modify.json",
                {"parent_id": child["folder"]["id"]},
            )

        assert body["error_code"] == "folder_cycle"

    # ------------------------------------------------------------------
    # 任务改目录
    # ------------------------------------------------------------------

    async def test_move_task_folder_returns_full_task_with_new_folder(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            folder = await self._create_folder(client, team_id, "接口测试-任务归类")
            task_id = self._seed_task(team_id=team_id, agent_id=agent_id, title="接口测试-待归类")

            async with client.post(
                f"{self.backend_base_url}/tasks/{task_id}/folder.json",
                json={"folder_id": folder["folder"]["id"]},
            ) as resp:
                assert resp.status == 200, await resp.text()
                body = await resp.json()

            assert body["success"] is True
            assert body["task"]["id"] == task_id
            assert body["task"]["folder_id"] == folder["folder"]["id"]
            assert body["task"]["status"] == "IN_PROGRESS", "改目录不得改状态"

            # 移回未归类
            async with client.post(
                f"{self.backend_base_url}/tasks/{task_id}/folder.json",
                json={"folder_id": None},
            ) as resp:
                assert resp.status == 200
                cleared = await resp.json()
            assert cleared["task"]["folder_id"] is None

    async def test_move_unknown_task_returns_task_not_found(self):
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/tasks/999999/folder.json", json={"folder_id": None}
            ) as resp:
                assert resp.status == 400
                body = await resp.json()

        assert body["error_code"] == "task_not_found"

    # ------------------------------------------------------------------
    # 删除：级联 + 响应形状
    # ------------------------------------------------------------------

    async def test_delete_returns_ids_and_removes_tasks(self):
        async with aiohttp.ClientSession() as client:
            team_id, agent_id = await self._team_and_agent(client)
            folder = await self._create_folder(client, team_id, "接口测试-删除")
            folder_id = folder["folder"]["id"]
            child = await self._create_folder(client, team_id, "接口测试-删除子", folder_id)
            task_a = self._seed_task(team_id=team_id, agent_id=agent_id, title="接口测试-删A")
            task_b = self._seed_task(team_id=team_id, agent_id=agent_id, title="接口测试-删B")
            keep = self._seed_task(team_id=team_id, agent_id=agent_id, title="接口测试-保留")

            for task_id, target in ((task_a, folder_id), (task_b, child["folder"]["id"])):
                async with client.post(
                    f"{self.backend_base_url}/tasks/{task_id}/folder.json",
                    json={"folder_id": target},
                ) as resp:
                    assert resp.status == 200

            async with client.post(
                f"{self.backend_base_url}/teams/{team_id}/task_folders/{folder_id}/delete.json",
                json={},
            ) as resp:
                assert resp.status == 200, await resp.text()
                body = await resp.json()

            assert body["success"] is True
            assert sorted(body["deleted_folder_ids"]) == sorted([folder_id, child["folder"]["id"]])
            assert sorted(body["deleted_task_ids"]) == sorted([task_a, task_b])
            assert body["deleted_folder_count"] == 2
            assert body["deleted_task_count"] == 2

            # 被删任务确实没了（再查详情应 400），保留的那条还在
            async with client.get(f"{self.backend_base_url}/tasks/{task_a}.json") as resp:
                assert resp.status == 400
            async with client.get(f"{self.backend_base_url}/tasks/{keep}.json") as resp:
                assert resp.status == 200

            # 目录树里也不再出现
            async with client.get(
                f"{self.backend_base_url}/teams/{team_id}/task_folders.json"
            ) as resp:
                folders = (await resp.json())["folders"]
            assert folder_id not in {f["id"] for f in folders}

    async def test_delete_unknown_folder_returns_folder_not_found(self):
        async with aiohttp.ClientSession() as client:
            team_id, _ = await self._team_and_agent(client)
            body = await self._post_expect_400(
                client,
                f"{self.backend_base_url}/teams/{team_id}/task_folders/999999/delete.json",
                {},
            )

        assert body["error_code"] == "folder_not_found"

    # ------------------------------------------------------------------
    # WS：task_folder_changed
    # ------------------------------------------------------------------

    async def test_ws_receives_task_folder_changed_on_create(self):
        """目录创建后必须推到 `task_folder_changed`，载荷带 action / team_id / folder。

        前端 T5 的 `eventNormalizer` 直接按这三个字段增量更新本地树，形态错了会静默不刷。
        """
        collected: list[dict] = []
        expected: list[dict] = []
        done = threading.Event()
        errors: list[str] = []

        async def _collect():
            try:
                async with aiohttp.ClientSession() as session:
                    team_id, _ = await self._team_and_agent(session)
                    ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"
                    async with session.ws_connect(ws_url) as ws:
                        async with session.post(
                            f"{self.backend_base_url}/teams/{team_id}/task_folders/create.json",
                            json={"name": "接口测试-WS推送"},
                        ) as resp:
                            assert resp.status == 200, await resp.text()
                            created = await resp.json()

                        async with async_timeout.timeout(5):
                            async for msg in ws:
                                if msg.type == aiohttp.WSMsgType.TEXT:
                                    data = json.loads(msg.data)
                                    if data.get("event") == "task_folder_changed":
                                        collected.append(data)
                                        break
                                elif msg.type in (
                                    aiohttp.WSMsgType.ERROR,
                                    aiohttp.WSMsgType.CLOSED,
                                ):
                                    break
                        expected.append(
                            {"folder_id": created["folder"]["id"], "team_id": team_id}
                        )
            except Exception:
                errors.append(traceback.format_exc())
            finally:
                done.set()

        def _thread():
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            loop.run_until_complete(_collect())
            loop.close()

        threading.Thread(target=_thread, daemon=True).start()
        done.wait(timeout=10)

        assert not errors, errors[0]
        assert collected, "未收到 task_folder_changed 推送"
        assert expected, "没拿到造数上下文（未执行到创建那一步）"
        event, exp = collected[0], expected[0]
        assert event["action"] == "created"
        assert event["team_id"] == exp["team_id"]
        assert event["folder"]["id"] == exp["folder_id"]
        assert event["folder"]["name"] == "接口测试-WS推送"
        assert event["deleted_folder_ids"] == []
        assert event["deleted_task_ids"] == []
