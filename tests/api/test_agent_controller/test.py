import os
import sys

import aiohttp
import pytest

from ...base import ServiceTestCase

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


class _ApiServiceCase(ServiceTestCase):
    """API 测试基类：每个测试类在独立子进程中启动后端与 MockLLM。"""

    async def _disable_team(self, team_id: int) -> None:
        """停用团队（修改 agents/dept_tree 前必须停用）。"""
        async with aiohttp.ClientSession() as client:
            async with client.post(f"{self.backend_base_url}/teams/{team_id}/set_enabled.json", json={"enabled": False}) as resp:
                assert resp.status == 200


class TestAgentController(_ApiServiceCase):
    requires_backend = True
    requires_mock_llm = True

    async def _get_team_id(self, team_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
                assert resp.status == 200
                data = await resp.json()
        team = next(team for team in data["teams"] if team["name"] == team_name)
        return team["id"]

    async def _get_role_template_id(self, template_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/role_templates/list.json") as resp:
                assert resp.status == 200
                data = await resp.json()
        template = next(item for item in data["role_templates"] if item["name"] == template_name)
        return template["id"]

    async def test_get_agents_by_team(self):
        """验证 GET /agents/list.json?team_id=<id> 返回团队成员列表。"""
        team_id = await self._get_team_id("e2e")

        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/list.json?team_id={team_id}") as resp:
                assert resp.status == 200
                data = await resp.json()

        assert "agents" in data
        assert len(data["agents"]) == 2
        names = {item["agent"]["name"] for item in data["agents"]}
        assert "alice" in names
        assert "bob" in names

        item = data["agents"][0]
        # 运行时字段在 agent 外层，不混进 DB 字段
        assert item["status"] in {"IDLE", "ACTIVE", "FAILED", "CLOSED"}
        assert item["exec_env_state"]["exec_env"] in {"host", "container"}
        assert set(item["exec_env_state"]) == {
            "exec_env", "current_container_id", "container_name",
        }
        assert isinstance(item["container_count"], int)

        agent = item["agent"]
        assert "id" in agent
        assert "employee_number" in agent
        assert isinstance(agent["role_template_id"], int)
        assert agent["team_id"] == team_id
        assert "employ_status" in agent
        assert "model" in agent
        assert "driver" in agent
        assert "display_name" not in agent
        assert "i18n" in agent

    async def test_get_agents_without_team_id(self):
        """验证 GET /agents/list.json 无 team_id 时返回空列表。"""
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/list.json") as resp:
                assert resp.status == 200
                data = await resp.json()

        assert data["agents"] == []

    async def test_agent_detail(self):
        """验证 GET /teams/<id>/agents/<name>.json 返回成员详情。"""
        team_id = await self._get_team_id("e2e")

        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/{team_id}/agents/alice.json") as resp:
                assert resp.status == 200
                data = await resp.json()

        assert data["status"] in {"IDLE", "ACTIVE", "FAILED", "CLOSED"}
        assert data["exec_env_state"]["exec_env"] in {"host", "container"}
        assert set(data["exec_env_state"]) == {
            "exec_env", "current_container_id", "container_name",
        }
        assert isinstance(data["container_count"], int)

        agent = data["agent"]
        assert agent["name"] == "alice"
        assert isinstance(agent["role_template_id"], int)
        assert "employ_status" in agent
        assert "model" in agent
        assert "driver" in agent
        assert "display_name" not in agent
        assert "i18n" in agent

    async def test_agent_containers_and_error_message(self):
        """验证容器列表与失败信息走独立接口，详情本身不再携带这两个字段。"""
        team_id = await self._get_team_id("e2e")

        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/{team_id}/agents/alice.json") as resp:
                assert resp.status == 200
                detail = await resp.json()
            agent_id = detail["agent"]["id"]
            assert "containers" not in detail
            assert "error_message" not in detail

            async with client.get(f"{self.backend_base_url}/agents/{agent_id}/containers.json") as resp:
                assert resp.status == 200
                containers = await resp.json()
            async with client.get(f"{self.backend_base_url}/agents/{agent_id}/error_message.json") as resp:
                assert resp.status == 200
                error_data = await resp.json()

        assert isinstance(containers, list)
        assert error_data == {"error_message": None}


class TestAgentsSave(_ApiServiceCase):
    """测试 PUT /teams/<id>/agents/save.json 全量覆盖 Agent 接口。"""

    requires_backend = True
    requires_mock_llm = True

    async def _get_team_id(self, team_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
                data = await resp.json()
        team = next(team for team in data["teams"] if team["name"] == team_name)
        return team["id"]

    async def _get_agents(self, team_id: int) -> list:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/list.json?team_id={team_id}") as resp:
                data = await resp.json()
        return [item["agent"] for item in data["agents"]]

    async def _get_role_template_id(self, template_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/role_templates/list.json") as resp:
                data = await resp.json()
        template = next(item for item in data["role_templates"] if item["name"] == template_name)
        return template["id"]

    async def test_save_agents_create_new(self):
        """验证可以创建新 Agent。"""
        team_id = await self._get_team_id("e2e")
        # 修改 agents 前必须停用团队
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        # 保留 alice，新增 bob
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
                {"id": None, "name": "bob", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }

        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200
                data = await resp.json()

        assert data["status"] == "ok"
        assert all("display_name" not in agent for agent in data["agents"])
        assert all("i18n" in agent for agent in data["agents"])
        assert len(data["agents"]) == 2
        names = {a["name"] for a in data["agents"]}
        assert "alice" in names
        assert "bob" in names
        # 验证新成员有 id
        bob = next(a for a in data["agents"] if a["name"] == "bob")
        assert bob["id"] is not None
        assert "employee_number" in bob

    async def test_save_agents_update_existing(self):
        """验证可以更新现有 Agent。"""
        team_id = await self._get_team_id("e2e")
        # 修改 agents 前必须停用团队
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        # 更新 alice 的 model
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "gpt-4o", "driver": "native"},
            ]
        }

        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200
                data = await resp.json()

        alice = next(a for a in data["agents"] if a["name"] == "alice")
        assert alice["model"] == "gpt-4o"

    async def test_save_agents_offboard_missing(self):
        """验证不在列表中的 Agent 被设为离职状态。"""
        team_id = await self._get_team_id("e2e")
        # 修改 agents 前必须停用团队
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        # 先创建 bob
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
                {"id": None, "name": "bob", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }
        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200

        # 只保留 alice，bob 会被设为离职
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }
        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200
                data = await resp.json()

        # 在职成员只有 alice
        assert len(data["agents"]) == 1
        assert data["agents"][0]["name"] == "alice"

        # bob 应该还在数据库但状态为 OFF_BOARD
        all_agents = await self._get_agents(team_id)
        bob = next((a for a in all_agents if a["name"] == "bob"), None)
        assert bob is not None
        assert bob["employ_status"] == "OFF_BOARD"

    async def test_save_agents_reuse_offboard_name(self):
        """验证离职 Agent 的名字可以被新 Agent 复用。"""
        team_id = await self._get_team_id("e2e")
        # 修改 agents 前必须停用团队
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        # 创建 bob
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
                {"id": None, "name": "bob", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }
        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200

        # 让 bob 离职
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }
        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200

        # 创建新的 bob（复用名字）
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
                {"id": None, "name": "bob", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }
        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status == 200
                data = await resp.json()

        # 应该有两个在职成员
        assert len(data["agents"]) == 2
        names = {a["name"] for a in data["agents"]}
        assert names == {"alice", "bob"}

    async def test_save_agents_duplicate_display_name_rejected(self):
        """#612 的 HTTP 面：两条端到端 i18n.display_name 撞成同名 ⇒ 非 200 + 稳定错误码。

        本单（#616）给 `AgentSaveItem` 加了 `i18n` 字段后，display name 才第一次能从
        HTTP 面设进来 —— 顺带把 #612 的判据补到真实请求上（此前只有服务层单测）。
        """
        team_id = await self._get_team_id("e2e")
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        same = {"display_name": {"zh-CN": "张三"}}
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "driver": "native", "i18n": same},
                {"id": None, "name": "carol", "role_template_id": template_id, "driver": "native", "i18n": same},
            ]
        }

        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status != 200
                data = await resp.json()

        assert data.get("error_code") == "duplicate_agent_display_name", data
        # 被拒请求不落库：alice 的 i18n 还是原值（{}），也没凭空多出 carol
        after = await self._get_agents(team_id)
        assert next(a for a in after if a["name"] == "alice")["i18n"] == {}
        assert all(a["name"] != "carol" for a in after)

    async def test_save_agents_preserves_i18n_when_omitted(self):
        """#616：`agents/save.json` 不再清空既有成员的 i18n（含 display_name）。

        三元语义逐档实测：显式给 i18n ⇒ 生效；**省略 ⇒ 保留原值**（#616 修的就是这一条）；
        `null` ⇒ 同样保留；显式 `{}` ⇒ 清空；新建成员省略 ⇒ `{}`。
        """
        team_id = await self._get_team_id("e2e")
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        async def save_agents(agent_items: list[dict]) -> tuple[int, dict]:
            async with aiohttp.ClientSession() as client:
                async with client.put(
                    f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                    json={"agents": agent_items},
                ) as resp:
                    return resp.status, await resp.json()

        def alice_item(**extra) -> dict:
            return {"id": alice_id, "name": "alice", "role_template_id": template_id,
                    "driver": "native", **extra}

        # 1) 显式带 i18n ⇒ 生效；同批新建的成员不带 i18n ⇒ 落 {}
        status, data = await save_agents([
            alice_item(i18n={"display_name": {"zh-CN": "张三"}}),
            {"id": None, "name": "carol", "role_template_id": template_id, "driver": "native"},
        ])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["i18n"] == {"display_name": {"zh-CN": "张三"}}
        assert by_name["carol"]["i18n"] == {}
        carol_id = by_name["carol"]["id"]

        def carol_item(**extra) -> dict:
            return {"id": carol_id, "name": "carol", "role_template_id": template_id,
                    "driver": "native", **extra}

        # 2) **省略 i18n** ⇒ alice 的 i18n 保持不变（修前这里会变成 {}）
        status, data = await save_agents([alice_item(), carol_item()])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["i18n"] == {"display_name": {"zh-CN": "张三"}}
        assert by_name["carol"]["i18n"] == {}

        # 3) `i18n: null` ⇒ 与省略同义：保留
        status, data = await save_agents([alice_item(i18n=None), carol_item(i18n=None)])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["i18n"] == {"display_name": {"zh-CN": "张三"}}

        # 4) 显式 `{}` ⇒ 清空（三元语义的另一半，别把空 dict 也当「未提供」）
        status, data = await save_agents([alice_item(i18n={}), carol_item()])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["i18n"] == {}

        # 5) 读回一致：GET /agents/list.json 与保存响应同一份值
        reread = await self._get_agents(team_id)
        assert next(a for a in reread if a["name"] == "alice")["i18n"] == {}

    async def test_save_agents_preserves_allow_fields_when_omitted(self):
        """#617：`save.json` 的 `allow_tools` / `allow_skills` 省略 ⇒ 保留原值；显式 list（含 `[]`）按值生效。

        逐档实测：显式给 ⇒ 生效；**省略 ⇒ 保留原值**（修前 allow_tools 会被清成 None = 默认
        授权，allow_skills 则根本没写入）；显式 `null` ⇒ 同省略；显式 `[]` ⇒ 空集（不是 None）；
        新建成员省略 ⇒ None。`allow_tools` 不在 save 响应里，一律从 `GET /agents/list.json` 读回。
        """
        team_id = await self._get_team_id("e2e")
        await self._disable_team(team_id)
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        async def save_agents(agent_items: list[dict]) -> tuple[int, dict]:
            async with aiohttp.ClientSession() as client:
                async with client.put(
                    f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                    json={"agents": agent_items},
                ) as resp:
                    return resp.status, await resp.json()

        async def reread() -> dict:
            return {a["name"]: a for a in await self._get_agents(team_id)}

        def alice_item(**extra) -> dict:
            return {"id": alice_id, "name": "alice", "role_template_id": template_id,
                    "driver": "native", **extra}

        # 1) 显式带 allow_* ⇒ 生效；同批新建的 dave 不带 ⇒ None
        status, data = await save_agents([
            alice_item(allow_tools=["Category:Read"], allow_skills=["skill-creator"]),
            {"id": None, "name": "dave", "role_template_id": template_id, "driver": "native"},
        ])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["allow_skills"] == ["skill-creator"]
        assert by_name["dave"]["allow_skills"] is None
        dave_id = by_name["dave"]["id"]
        after = await reread()
        assert after["alice"]["allow_tools"] == ["Category:Read"]
        assert after["dave"]["allow_tools"] is None

        def dave_item(**extra) -> dict:
            return {"id": dave_id, "name": "dave", "role_template_id": template_id,
                    "driver": "native", **extra}

        # 2) **省略 allow_* ** ⇒ alice 两项都保持原值（修前 allow_tools 被清成 None、allow_skills 写不进）
        status, data = await save_agents([alice_item(), dave_item()])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["allow_skills"] == ["skill-creator"]
        after = await reread()
        assert after["alice"]["allow_tools"] == ["Category:Read"]

        # 3) `allow_tools: null` ⇒ 与省略同义（保留）
        status, data = await save_agents([alice_item(allow_tools=None, allow_skills=None), dave_item()])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["allow_skills"] == ["skill-creator"]
        after = await reread()
        assert after["alice"]["allow_tools"] == ["Category:Read"]

        # 4) 显式 `[]` ⇒ 空集，不是「未提供」，更不是 None（默认授权 / 全部技能）
        status, data = await save_agents([alice_item(allow_tools=[], allow_skills=[]), dave_item()])
        assert status == 200, data
        by_name = {a["name"]: a for a in data["agents"]}
        assert by_name["alice"]["allow_skills"] == []
        after = await reread()
        assert after["alice"]["allow_tools"] == []

    async def test_save_agents_duplicate_names(self):
        """验证请求中 Agent 名字重复时报错。"""
        team_id = await self._get_team_id("e2e")
        agents = await self._get_agents(team_id)
        alice_id = next(a["id"] for a in agents if a["name"] == "alice")
        template_id = await self._get_role_template_id("alice")

        # 两个同名成员
        payload = {
            "agents": [
                {"id": alice_id, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
                {"id": None, "name": "alice", "role_template_id": template_id, "model": "", "driver": "native"},
            ]
        }

        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status != 200
                data = await resp.json()
                assert "重复" in data.get("error_message", "") or "duplicate" in data.get("error_code", "").lower()

    async def test_save_agents_invalid_id(self):
        """验证使用不存在的 Agent id 报错。"""
        team_id = await self._get_team_id("e2e")

        payload = {
            "agents": [
                {"id": 99999, "name": "not_exist", "role_template_id": 1, "model": "", "driver": "native"},
            ]
        }

        async with aiohttp.ClientSession() as client:
            async with client.put(
                f"{self.backend_base_url}/teams/{team_id}/agents/save.json",
                json=payload,
            ) as resp:
                assert resp.status != 200


class TestAgentSupervise(_ApiServiceCase):
    """测试 POST /agents/{id}/supervise.json 接口。"""

    requires_backend = True
    requires_mock_llm = True

    async def _get_team_id(self, team_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
                data = await resp.json()
        team = next(t for t in data["teams"] if t["name"] == team_name)
        return team["id"]

    async def _get_agent_id(self, team_id: int, agent_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/list.json?team_id={team_id}") as resp:
                data = await resp.json()
        return next(
            item["agent"]["id"]
            for item in data["agents"]
            if item["agent"]["name"] == agent_name
        )

    async def test_supervise_creates_control_room(self):
        """首次调用应自动创建控制房间，返回 room_id 和 created=True。"""
        team_id = await self._get_team_id("e2e")
        alice_id = await self._get_agent_id(team_id, "alice")

        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/agents/{alice_id}/supervise.json",
                json={"content": "测试指令", "insert_immediately": False},
            ) as resp:
                assert resp.status == 200
                data = await resp.json()

        assert "room_id" in data
        assert isinstance(data["room_id"], int)
        assert data["created"] is True

    async def test_supervise_reuses_existing_room(self):
        """第二次调用应复用控制房间，created=False。"""
        team_id = await self._get_team_id("e2e")
        alice_id = await self._get_agent_id(team_id, "alice")

        async with aiohttp.ClientSession() as client:
            # 第一次
            async with client.post(
                f"{self.backend_base_url}/agents/{alice_id}/supervise.json",
                json={"content": "第一条指令", "insert_immediately": False},
            ) as resp:
                assert resp.status == 200
                first = await resp.json()

            # 第二次
            async with client.post(
                f"{self.backend_base_url}/agents/{alice_id}/supervise.json",
                json={"content": "第二条指令", "insert_immediately": False},
            ) as resp:
                assert resp.status == 200
                second = await resp.json()

        assert first["room_id"] == second["room_id"]
        assert second["created"] is False

    async def test_supervise_agent_not_found(self):
        """不存在的 agent_id 应返回错误。"""
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/agents/999999/supervise.json",
                json={"content": "test", "insert_immediately": False},
            ) as resp:
                assert resp.status != 200
                data = await resp.json()
        assert data.get("error_code") == "agent_not_found"

    async def test_supervise_empty_content(self):
        """content 为空时应返回错误。"""
        team_id = await self._get_team_id("e2e")
        alice_id = await self._get_agent_id(team_id, "alice")

        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/agents/{alice_id}/supervise.json",
                json={"content": "", "insert_immediately": False},
            ) as resp:
                assert resp.status != 200
                data = await resp.json()
        assert data.get("error_code") == "invalid_request"


class TestAgentControlRoom(_ApiServiceCase):
    """测试 GET /agents/<id>/control_room.json 接口。"""

    requires_backend = True
    requires_mock_llm = True

    async def _get_team_id(self, team_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/teams/list.json") as resp:
                data = await resp.json()
        team = next(t for t in data["teams"] if t["name"] == team_name)
        return team["id"]

    async def _get_agent_id(self, team_id: int, agent_name: str) -> int:
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/list.json?team_id={team_id}") as resp:
                data = await resp.json()
        return next(
            item["agent"]["id"]
            for item in data["agents"]
            if item["agent"]["name"] == agent_name
        )

    async def test_get_control_room_creates(self):
        """调用接口应返回控制房间，如果不存在则自动创建。"""
        team_id = await self._get_team_id("e2e")
        alice_id = await self._get_agent_id(team_id, "alice")

        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/{alice_id}/control_room.json") as resp:
                if resp.status != 200:
                    text = await resp.text()
                    print(f"Error {resp.status}: {text}")
                assert resp.status == 200
                data = await resp.json()

        assert "room_id" in data
        assert isinstance(data["room_id"], int)
        assert "created" in data

    async def test_get_control_room_agent_not_found(self):
        """不存在的 agent_id 应返回错误。"""
        async with aiohttp.ClientSession() as client:
            async with client.get(f"{self.backend_base_url}/agents/999999/control_room.json") as resp:
                assert resp.status != 200
                data = await resp.json()
        assert data.get("error_code") == "agent_not_found"

