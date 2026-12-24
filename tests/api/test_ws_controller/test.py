import asyncio
import json
import os
import sys
import threading
import time
import traceback
import urllib.request
import uuid

import aiohttp
import async_timeout
import pytest

from ...base import ServiceTestCase

_TEAM = "e2e"

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


class _ApiServiceCase(ServiceTestCase):
    """API 测试基类：每个测试类在独立子进程中启动后端与 MockLLM。"""


def _delete_room(case, room_name: str) -> None:
    """按名字删掉本用例临时建的房间（best-effort：失败只留残留，不掩盖用例本身的结果）。"""
    try:
        team_id = next(t["id"] for t in _api_get(case, "/teams/list.json")["teams"] if t["name"] == _TEAM)
        room_id = next((r["gt_room"]["id"] for r in _api_get(case, f"/rooms/list.json?team_id={team_id}")["rooms"]
                        if r["gt_room"]["name"] == room_name), None)
        if room_id is not None:
            req = urllib.request.Request(
                f"{case.backend_base_url}/teams/{team_id}/rooms/{room_id}/delete.json", method="POST")
            urllib.request.urlopen(req, timeout=2).close()
    except Exception as exc:  # 清理失败不该让用例红/绿翻转
        print(f"[ws428] 临时房间 {room_name} 清理失败：{type(exc).__name__}: {exc}")


def _api_get(case, path: str) -> dict:
    with urllib.request.urlopen(f"{case.backend_base_url}{path}", timeout=2) as resp:
        return json.loads(resp.read().decode("utf-8"))


@pytest.fixture
def isolated_room(request):
    """function 作用域的房间隔离：给出唯一房名，teardown 清注入队列并断言已清空。

    **不能放到 setUpClass**：mock server 是 per-class 实例，而本 flaky 的根因正是
    「前序用例烘热了房间、吃掉了队列」这类**类内**污染，类级清理挡不住。
    """
    case = request.instance
    name = f"turn_status_{uuid.uuid4().hex[:8]}"
    yield name
    case.clear_mock_inject()
    assert not case.mock_llm_server.inject_queues(), "本用例预置的注入响应未清干净"
    _delete_room(case, name)  # 临时房间也要删：同 worker 内用例串行共用 DB，残留会污染后续用例


class TestWsController(_ApiServiceCase):
    """测试 EventsWsHandler，验证 WebSocket 推送行为。"""

    requires_backend = True
    requires_mock_llm = True

    async def test_ws_receives_message(self):
        """验证 POST 消息后 WebSocket 能收到 event=message 推送，且使用 gt_message 结构。"""
        collected = []
        ws_done = threading.Event()
        room_id_holder = []
        errors = []

        async def _collect():
            ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"
            try:
                async with aiohttp.ClientSession() as session:
                    # 先获取 team_id
                    async with session.get(f"{self.backend_base_url}/teams/list.json") as resp:
                        assert resp.status == 200
                        teams = (await resp.json())["teams"]
                    team = next(t for t in teams if t["name"] == _TEAM)
                    team_id = team["id"]

                    async with session.get(f"{self.backend_base_url}/rooms/list.json?team_id={team_id}") as resp:
                        assert resp.status == 200
                        rooms = (await resp.json())["rooms"]
                    room_id = next(r["gt_room"]["id"] for r in rooms if r["gt_room"]["name"] == "general")
                    room_id_holder.append(room_id)
                    async with session.ws_connect(ws_url) as ws:
                        async with session.post(
                            f"{self.backend_base_url}/rooms/{room_id}/messages/send.json",
                            json={"content": "Testing WebSocket"},
                        ) as resp:
                            assert resp.status == 200

                        async with async_timeout.timeout(5):
                            async for msg in ws:
                                if msg.type == aiohttp.WSMsgType.TEXT:
                                    data = json.loads(msg.data)
                                    if data.get("event") == "message":
                                        collected.append(data)
                                        break
                                elif msg.type in (
                                    aiohttp.WSMsgType.ERROR,
                                    aiohttp.WSMsgType.CLOSED,
                                ):
                                    break
            except Exception:
                errors.append(traceback.format_exc())
            finally:
                ws_done.set()

        def _thread():
            # 在独立线程里跑事件循环，避免与 pytest-asyncio 当前 loop 冲突。
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            loop.run_until_complete(_collect())
            loop.close()

        threading.Thread(target=_thread, daemon=True).start()
        ws_done.wait(timeout=10)

        assert not errors, errors[0]
        assert len(collected) > 0, "未收到任何 event=message 的 WebSocket 推送"
        event = collected[0]
        assert event.get("event") == "message"
        assert "gt_room" in event
        assert event["gt_room"]["id"] == room_id_holder[0]
        assert event["gt_room"]["team_id"] > 0
        assert event["gt_room"]["name"] == "general"
        assert "display_name" not in event["gt_room"]
        assert "i18n" in event["gt_room"]
        assert "gt_message" in event
        assert event["gt_message"]["sender_id"] == -1
        assert event["gt_message"]["content"] == "Testing WebSocket"
        assert event["gt_message"]["insert_immediately"] is False

    async def test_ws_agent_status_contains_real_team_id(self):
        """agent_status 事件中的 gt_agent.team_id 应为真实 Team ID（非 0）。"""
        ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"

        async with aiohttp.ClientSession() as session:
            async with session.get(f"{self.backend_base_url}/teams/list.json") as resp:
                assert resp.status == 200
                teams = (await resp.json())["teams"]
            team = next(t for t in teams if t["name"] == _TEAM)
            team_id = team["id"]

            async with session.get(f"{self.backend_base_url}/rooms/list.json?team_id={team_id}") as resp:
                assert resp.status == 200
                rooms = (await resp.json())["rooms"]
            room_id = next(r["gt_room"]["id"] for r in rooms if r["gt_room"]["name"] == "general")

            # 不预置响应：T4 起默认响应本身就是队列驱动的闭环（claim_job → send_chat_msg
            # → confirm_job），而本用例要的 `agent_status` 帧在消费协程启动转 ACTIVE 时就推了。
            # （旧写法预置的是 `finish_action` —— 该兼容壳已随 #661 T6 删除。）

            async with session.ws_connect(ws_url) as ws:
                async with session.post(
                    f"{self.backend_base_url}/rooms/{room_id}/messages/send.json",
                    json={"content": "trigger status event"},
                ) as resp:
                    assert resp.status == 200

                matched = None
                async with async_timeout.timeout(8):
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            continue
                        data = json.loads(msg.data)
                        if data.get("event") != "agent_status":
                            continue
                        gt_agent = data.get("gt_agent") or {}
                        if gt_agent.get("name") not in {"alice", "bob"}:
                            continue
                        matched = data
                        break

                assert matched is not None, "未收到 alice/bob 的 agent_status 事件"
                assert matched["gt_agent"]["team_id"] == team_id
                assert matched["gt_agent"]["team_id"] > 0
                assert "display_name" not in matched["gt_agent"]
                assert "i18n" in matched["gt_agent"]
                assert "team_name" not in matched

    def _injected_records(self) -> list:
        """capture 窗口里「命中注入」的请求记录（Go mock 没有 python mock 的 /consume_log）。

        注入命中的记录 `matched_by == "inject"`，这就是「本次预置被谁吃掉了」的现场证据。
        """
        return [r for r in self.get_mock_requests() if r.get("matched_by") == "inject"]

    async def _wait_team_quiescent(self, session, team_id: int, timeout: float = 15.0) -> None:
        """等该团队**所有房间**都收敛到 idle，再往注入队列里放东西。

        为什么必须等（#701 打回 B1 实测）：Go mock 的注入队列是**剧本级 FIFO**，不是按房间排队。
        别的房间（general / 测试组，以及刚建好的隔离房间 initial_topic 那条 job）只要还有在途
        job，它们的下一条 LLM 请求就会把本用例的注入取走 ⇒ 本房间的 job 得不到推进 ⇒ 8s 内收不到
        任何带 `current_turn_agent_id` 的 room_status 帧。基线 Python mock 的 `set_mock_response(room=…)`
        是**按房间隔离**的队列，所以没有这一步也不会被抢。
        """
        deadline = time.time() + timeout
        pending: list[int] = []
        while True:
            async with session.get(f"{self.backend_base_url}/rooms/list.json?team_id={team_id}") as resp:
                assert resp.status == 200
                rooms = (await resp.json())["rooms"]
            pending = []
            for r in rooms:
                rid = r["gt_room"]["id"]
                async with session.get(
                    f"{self.backend_base_url}/teams/{team_id}/rooms/{rid}/wait_idle.json?timeout_ms=500"
                ) as resp:
                    assert resp.status == 200
                    data = await resp.json()
                if data.get("status") != "idle":
                    pending.append(rid)
            if not pending:
                return
            if time.time() > deadline:
                raise AssertionError(
                    f"房间未在 {timeout}s 内收敛 ⇒ 注入会被别的房间的在途 job 取走：pending={pending}"
                )

    async def test_ws_room_status_contains_current_turn_agent_id(self, isolated_room):
        """room_status 事件应携带 current_turn_agent_id，供前端自行匹配成员。

        #428 方案 A：用例自带唯一房间（夹具 `isolated_room` 管注入清理），预置一条注入
        ⇒ 预置只可能被本用例打的那次请求消费（b1 用 capture 记录的 `matched_by == "inject"` 证它被消费了）。
        b2 防空转：只认「`agent_read_index` 已读到我这条 POST 消息（seq）」的 status 帧 ——
        即帧由本次 POST 触发，不靠「agent 与首轮不同」这类弱判据。

        **b1 的归属证明（#701 打回 B1 后重做）**：Go mock 的注入是**剧本级 FIFO**，不是按房间排队，
        所以「注入只有我们会发」不等于「注入只有我们房间的请求会取」。两道闸：
          ① 注入前先等全团队所有房间收敛（`_wait_team_quiescent`）⇒ 没有别的在途 job 能抢；
          ② 取到 `matched_by == "inject"` 的记录后，再要求**该次请求的 body 里带着本房间名**
             （`处理房间【<room>】` 只出现在本房间的 job 提示里）⇒ 归属可证，不是「谁取到算谁」。
        """
        room_name = isolated_room
        content = "trigger room status event"
        ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"

        async with aiohttp.ClientSession() as session:
            async with session.get(f"{self.backend_base_url}/teams/list.json") as resp:
                assert resp.status == 200
                teams = (await resp.json())["teams"]
            team_id = next(t for t in teams if t["name"] == _TEAM)["id"]

            # 成员必须含操作者 -1，否则 POST 报 sender_not_in_room
            async with session.get(f"{self.backend_base_url}/agents/list.json?team_id={team_id}") as resp:
                raw = (await resp.json())["agents"]
            agent_ids = [-1] + [a.get("agent", a)["id"] for a in raw if a.get("agent", a).get("name") in ("alice", "bob")]

            async with session.post(
                f"{self.backend_base_url}/teams/{team_id}/rooms/create.json",
                json={"name": room_name, "agent_ids": agent_ids, "initial_topic": "ws428 隔离用例"},
            ) as resp:
                assert resp.status == 200, await resp.text()
            async with session.get(f"{self.backend_base_url}/rooms/list.json?team_id={team_id}") as resp:
                room_id = next(r["gt_room"]["id"] for r in (await resp.json())["rooms"]
                               if r["gt_room"]["name"] == room_name)

            # 先等所有房间收敛（含刚建房间 initial_topic 那条 job）再注入：注入是**剧本级 FIFO**，
            # 别的房间的在途 job 会把它取走（打回 B1 的实测就是被 测试组 房间的 job #2 吃掉）。
            await self._wait_team_quiescent(session, team_id)

            # 预置一条注入：只投第一条 `list_jobs`（b1 靠它证「预置被本用例的请求消费掉了」）——
            # 之后队列耗尽，请求回落到剧本的默认响应。
            injected = self.inject_mock_responses(
                [{"tool_calls": [{"name": "list_jobs", "arguments": {}}]}]
            )
            assert injected.get("pending") == 1, f"预置未入队 ⇒ 隔离没生效：{injected}"

            async with session.ws_connect(ws_url) as ws:
                async with session.post(
                    f"{self.backend_base_url}/rooms/{room_id}/messages/send.json",
                    json={"content": content},
                ) as resp:
                    assert resp.status == 200, await resp.text()

                matched, post_seq = None, None
                async with async_timeout.timeout(8):
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            continue
                        data = json.loads(msg.data)
                        if data.get("event") == "message":
                            gm = data.get("gt_message") or {}
                            if gm.get("room_id") == room_id and gm.get("content") == content:
                                post_seq = gm.get("seq")
                            continue
                        if data.get("event") != "room_status":
                            continue
                        if (data.get("gt_room") or {}).get("id") != room_id or post_seq is None:
                            continue
                        read_index = [int(v) for v in (data.get("agent_read_index") or {}).values()]
                        if not read_index or max(read_index) < post_seq:
                            continue  # 还没读到我这条 POST 消息 ⇒ 该帧不是本次 POST 触发的
                        current_turn_agent_id = data.get("current_turn_agent_id")
                        if not isinstance(current_turn_agent_id, int) or current_turn_agent_id <= 0:
                            continue
                        matched = data
                        break

                assert matched is not None, "未收到包含 current_turn_agent_id 的 room_status 事件"
                assert post_seq is not None, "未收到本房间的 message 事件 ⇒ 帧的触发不可判（防空转）"
                assert matched["gt_room"]["team_id"] == team_id
                assert matched["current_turn_agent_id"] > 0
                assert max(int(v) for v in matched["agent_read_index"].values()) >= post_seq

            # b1：预置确实被消费了，且**取走它的请求就是本房间的 job**（Go mock：记录里
            # `matched_by == "inject"`；归属靠 body 里出现 `处理房间【<本房间>】` 证，
            # 光看「有一条 inject 记录」会被别的房间的在途 job 冒充）。
            # 帧在「开始调度」时就推了，本房间的 LLM 请求稍后才到 ⇒ 轮询等注入被消费（不放宽断言）。
            records = self.wait_mock_requests(
                lambda recs: any(r.get("matched_by") == "inject" for r in recs), timeout=8.0
            )
            injected_records = self._injected_records()
            assert injected_records, f"预置没被消费 ⇒ 隔离未生效：{records[-3:]}"
            assert any(room_name in (r.get("body") or "") for r in injected_records), (
                "注入被**别的房间**的请求取走了（注入是剧本级 FIFO，不是按房间排队）："
                f"消费方={[((r.get('body') or '')[:120]) for r in injected_records]}"
            )


class TestWsOriginWhitelist(_ApiServiceCase):
    """WebSocket Origin 白名单：仅桌面外壳与同源地址可建立连接。"""

    requires_backend = True

    async def test_ws_accepts_tauri_origin(self):
        ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"
        async with aiohttp.ClientSession() as session:
            async with session.ws_connect(
                ws_url, headers={"Origin": "tauri://localhost"}
            ) as ws:
                assert not ws.closed

    async def test_ws_rejects_unknown_origin(self):
        ws_url = f"ws://127.0.0.1:{self.backend_port}/ws/events.json"
        async with aiohttp.ClientSession() as session:
            with pytest.raises(aiohttp.WSServerHandshakeError) as excinfo:
                await session.ws_connect(ws_url, headers={"Origin": "https://evil.example"})
        assert excinfo.value.status == 403
