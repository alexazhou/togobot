"""`GET /stats/token-usage.json` 的 API 判据（#480）：真后端、真库、真 HTTP。

分层：脏数据解析与四维分桶的纯逻辑在 `tests/unit/service/test_token_usage_service.py`；
这里只验「从 HTTP 进来、到库里出去」这一段：参数校验、日期边界（含端点 / 半开区间）、
下钻过滤、以及真实 SQL 路径下四个维度的 `total` 与逐项之和是否守恒。

造数方式与其它 controller 测试一致：后端是独立子进程，测试进程不持有 ormService 绑定，
所以用裸 sqlite3 往同一个库文件写行，写完立刻 commit + close。

**时间戳必须写死**：本接口按 `created_at` 过滤/分桶，靠「插入顺序 = 时间单调」蒙对等于没测。

**日期锚点一律相对运行当天（`_days_ago(N)`），不写固定日历日期**：同一个测试类共享一个测试库、
行会跨用例累积，而 `test_default_window_is_last_30_days` 的造数日期必然随日历漂移（`today-40`）。
原先其它用例写死日历日期（如 `2026-11-18` 的查询窗口），2026-12-28 那天 `today-40` 正好落在
那个窗口里 ⇒ `test_deleted_agent_row_keeps_its_precise_model` 多出一个桶、CI 红（#779）。
现在按**偏移带**隔开：默认窗口用例占 `today-40` 及其默认窗口 `[today-29, today]`，其余用例一律
≥ 100 天前（见各用例的 `_days_ago(N)`），两条带在任何一天都不相交。
"""

from __future__ import annotations

import os
import sqlite3
import sys
from datetime import date, timedelta

import aiohttp

from ...base import ServiceTestCase

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")


def _days_ago(days: int) -> str:
    """运行当天往前 `days` 天的 `YYYY-MM-DD`（本文件唯一的日期锚点，见模块 docstring）。"""
    return (date.today() - timedelta(days=days)).isoformat()


def _usage(prompt: int, completion: int, total: int, *, model: str | None = None) -> str:
    """造一条 usage JSON（可选带 #480 新增的 model 字段）。"""
    parts = [
        f'"prompt_tokens": {prompt}',
        f'"completion_tokens": {completion}',
        f'"total_tokens": {total}',
        '"compact_stage": "none"',
        '"overflow_retry": false',
    ]
    if model is not None:
        parts.append(f'"model": "{model}"')
    return "{" + ", ".join(parts) + "}"


class TestTokenUsageStatsController(ServiceTestCase):
    requires_backend = True

    # ------------------------------------------------------------------ 造数

    def _agent_rows(self) -> list[tuple[int, int, str]]:
        """返回后端测试库里 (agent_id, team_id, name)；库由后端启动时按预设团队建好。"""
        with sqlite3.connect(self._get_test_db_path()) as conn:
            # 只取真实成员：`-2`(SYSTEM) / `-1`(OPERATOR) 是特殊 agent，label 走专用 i18n 文案，
            # 拿它们做「成员显示名」断言会验到另一套逻辑（见 test_special_agent_filter_is_allowed）。
            rows = conn.execute("SELECT id, team_id, name FROM agents WHERE id > 0 ORDER BY id").fetchall()
        assert len(rows) >= 2, f"测试库里的 agent 不足以验证分维度：{rows}"
        return rows

    def _seed_history(
        self, agent_id: int, seq: int, created_at: str, usage: str | None, *, role: str = "ASSISTANT",
    ) -> None:
        with sqlite3.connect(self._get_test_db_path()) as conn:
            conn.execute(
                "INSERT INTO agent_histories"
                " (agent_id, seq, role, status, usage, created_at, updated_at)"
                " VALUES (?, ?, ?, 'SUCCESS', ?, ?, ?)",
                (agent_id, seq, role, usage, created_at, created_at),
            )
            conn.commit()

    async def _get(self, session: aiohttp.ClientSession, query: str) -> tuple[int, dict]:
        async with session.get(f"{self.backend_base_url}/stats/token-usage.json?{query}") as resp:
            return resp.status, await resp.json()

    # ------------------------------------------------------------------ 判据

    async def test_four_dimensions_share_one_total_and_add_up(self):
        """四个维度必须给出同一个 `total`，且各自 `items` 逐项相加等于它（守恒）。"""
        agent_a, team_a, name_a = self._agent_rows()[0]
        agent_b, team_b, name_b = self._agent_rows()[1]

        self._seed_history(agent_a, 9001, f"{_days_ago(110)} 10:00:00.000001",
                           _usage(100, 10, 110, model="precise@svc"))
        self._seed_history(agent_a, 9002, f"{_days_ago(110)} 23:59:59.999999", _usage(200, 20, 220))
        self._seed_history(agent_b, 9003, f"{_days_ago(109)} 00:00:00.000000", _usage(300, 30, 330))

        expected_total_tokens = 110 + 220 + 330
        totals = []
        async with aiohttp.ClientSession() as session:
            for group_by, expected_items in (("day", 2), ("team", None), ("agent", 2), ("model", None)):
                status, body = await self._get(
                    session, f"group_by={group_by}&from={_days_ago(110)}&to={_days_ago(109)}"
                )
                assert status == 200, (group_by, body)
                assert body["success"] is True
                assert body["group_by"] == group_by
                assert body["total"]["total_tokens"] == expected_total_tokens, group_by
                assert body["total"]["count"] == 3, group_by
                for field in ("prompt_tokens", "completion_tokens", "total_tokens", "count"):
                    summed = sum(item[field] for item in body["items"])
                    assert summed == body["total"][field], f"{group_by} 维度 {field} 不守恒：{body}"
                if expected_items is not None:
                    assert len(body["items"]) == expected_items, group_by
                totals.append(body["total"]["total_tokens"])
                if group_by == "day":
                    assert [item["key"] for item in body["items"]] == [_days_ago(110), _days_ago(109)]
                if group_by == "agent":
                    labels = {item["key"]: item["label"] for item in body["items"]}
                    assert labels[agent_a] == name_a, labels
                    assert labels[agent_b] == name_b, labels
        assert len(set(totals)) == 1, f"四个维度给出的总计不一致：{totals}"

    async def test_model_dimension_prefers_usage_model_then_falls_back(self):
        """#480 + #548：`usage.model` 优先；历史行回落 `agents.model`，两类行分别计数。

        #548 起回落值不再原样当模型：`agents.model` 若是槽位（`slot@system`），要么按当前配置
        穿透成 `model@provider`（`inferred`），要么标成 `__unresolved__:`（`unresolved`）——
        两种都不允许把槽位名当模型名放进榜单。测试后端的槽位配置不固定，所以这里只钉
        「不出现裸槽位名 + legacy 记账 + 可区分」这三条，具体落到哪个模型由配置决定。
        """
        agent_a, _team_a, _name = self._agent_rows()[0]
        agent_b = self._agent_rows()[1][0]
        with sqlite3.connect(self._get_test_db_path()) as conn:
            agent_model = conn.execute("SELECT model FROM agents WHERE id = ?", (agent_b,)).fetchone()[0]

        self._seed_history(agent_a, 9101, f"{_days_ago(120)} 09:00:00", _usage(1, 1, 2, model="precise@svc"))
        self._seed_history(agent_b, 9102, f"{_days_ago(120)} 10:00:00", _usage(3, 3, 6))  # 无 model ⇒ 回落

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(
                session, f"group_by=model&from={_days_ago(120)}&to={_days_ago(120)}"
            )
        assert status == 200, body
        by_key = {item["key"]: item for item in body["items"]}
        assert "precise@svc" in by_key, by_key
        assert by_key["precise@svc"]["legacy_count"] == 0, by_key["precise@svc"]
        assert by_key["precise@svc"]["status"] == "exact", by_key["precise@svc"]

        # 回落行所在的格子：必须是「推算」「无法解析」或「不可归属」，绝不允许是裸槽位名
        fallback_items = [item for item in body["items"] if item["key"] != "precise@svc"]
        assert len(fallback_items) == 1, body
        fallback = fallback_items[0]
        assert fallback["legacy_count"] == 1, fallback
        assert fallback["status"] in ("inferred", "unresolved", "unattributable"), fallback
        if fallback["status"] == "unattributable":
            # agent 没配模型（测试库常态）⇒ 无从归属，也不冒充模型
            assert fallback["key"] == "__unattributable__", fallback
            assert fallback["label"].startswith("不可归属"), fallback
        elif fallback["status"] == "unresolved":
            assert fallback["key"].startswith("__unresolved__:"), fallback
            assert fallback["label"].startswith("无法解析"), fallback
        else:
            assert "@" in fallback["key"] and not fallback["key"].endswith("@system"), fallback
        # `agents.model` 是槽位时，槽位名绝不能被当成模型 key 直接出现在榜上
        if isinstance(agent_model, str) and agent_model.endswith("@system"):
            assert agent_model not in by_key, (agent_model, by_key)
        # 回落的行数在总计里也要能看到（前端据此提示「部分数据是按当前配置推算」）
        assert body["total"]["legacy_count"] == 1, body["total"]

    async def test_dirty_rows_do_not_fail_and_are_counted_as_skipped(self):
        """NULL / 坏 JSON / 无 token 字段的历史行：200 + 明确跳过计数，不 500、不静默吞。"""
        agent_id = self._agent_rows()[0][0]
        self._seed_history(agent_id, 9201, f"{_days_ago(125)} 08:00:00", None)               # NULL
        self._seed_history(agent_id, 9202, f"{_days_ago(125)} 08:00:01", "broken{")          # 坏 JSON
        self._seed_history(agent_id, 9203, f"{_days_ago(125)} 08:00:02", '{"compact_stage": "none"}')  # 无 token
        self._seed_history(agent_id, 9204, f"{_days_ago(125)} 08:00:03", _usage(5, 5, 10))   # 正常行

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(
                session, f"group_by=day&from={_days_ago(125)}&to={_days_ago(125)}"
            )
        assert status == 200, body
        assert body["total"]["count"] == 1 and body["total"]["total_tokens"] == 10, body
        assert body["skipped"] == {
            "rows": 3, "null_usage": 1, "invalid_usage": 1, "no_token_fields": 1,
        }, body
        # 三类跳过 + 计入 = 扫到的总行数（可对账，不是「大约」）
        assert body["rows_scanned"] == body["total"]["count"] + body["skipped"]["rows"]

    async def test_date_range_includes_both_endpoints(self):
        """`from` / `to` 含端点：起点当天 00:00 与终点当天 23:59:59.999999 都要算进来。"""
        agent_id = self._agent_rows()[0][0]
        self._seed_history(agent_id, 9301, f"{_days_ago(130)} 00:00:00.000000", _usage(1, 0, 1))
        self._seed_history(agent_id, 9302, f"{_days_ago(128)} 23:59:59.999999", _usage(2, 0, 2))
        # 区间外各一侧：前一天 23:59:59 与后一天 00:00:00
        self._seed_history(agent_id, 9303, f"{_days_ago(131)} 23:59:59.999999", _usage(4, 0, 4))
        self._seed_history(agent_id, 9304, f"{_days_ago(127)} 00:00:00.000000", _usage(8, 0, 8))

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(
                session, f"group_by=day&from={_days_ago(130)}&to={_days_ago(128)}"
            )
        assert status == 200, body
        assert body["total"]["total_tokens"] == 3, body
        assert [item["key"] for item in body["items"]] == [_days_ago(130), _days_ago(128)]

    async def test_filters_narrow_by_team_and_agent(self):
        """`team_id` / `agent_id` 下钻：过滤后总计只含该范围的行。"""
        agent_a, team_a, _ = self._agent_rows()[0]
        agent_b, team_b, _ = self._agent_rows()[1]
        self._seed_history(agent_a, 9401, f"{_days_ago(135)} 10:00:00", _usage(10, 0, 10))
        self._seed_history(agent_b, 9402, f"{_days_ago(135)} 11:00:00", _usage(20, 0, 20))

        async with aiohttp.ClientSession() as session:
            status, all_body = await self._get(
                session, f"group_by=agent&from={_days_ago(135)}&to={_days_ago(135)}"
            )
            assert status == 200
            status, agent_body = await self._get(
                session,
                f"group_by=agent&from={_days_ago(135)}&to={_days_ago(135)}&agent_id={agent_b}",
            )
            assert status == 200, agent_body
            assert agent_body["total"]["total_tokens"] == 20, agent_body
            assert agent_body["filters"] == {"team_id": None, "agent_id": agent_b}, agent_body

            if team_a != team_b:  # 预设团队里两个 agent 通常同队；同队时跳过团队过滤断言
                status, team_body = await self._get(
                    session,
                    f"group_by=team&from={_days_ago(135)}&to={_days_ago(135)}&team_id={team_a}",
                )
                assert status == 200, team_body
                assert team_body["total"]["total_tokens"] == 10, team_body
        assert all_body["total"]["total_tokens"] == 30, all_body

    async def test_default_window_is_last_30_days(self):
        """不给 `from`/`to` 时默认最近 30 天：40 天前的行不进来，今天的不落。

        本用例的 `today-40` 是全文件唯一随日历漂移的造数日期 ⇒ 其它用例的日期带一律 ≥ 100 天前，
        两者永不相交（见模块 docstring；#779 前别处写死日历日期，今天撞上曾让 CI 红）。
        """
        agent_id = self._agent_rows()[0][0]
        old_day = _days_ago(40)
        self._seed_history(agent_id, 9501, f"{old_day} 10:00:00", _usage(1000, 0, 1000))

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(session, "group_by=day")
        assert status == 200, body
        assert body["from"] == _days_ago(29), body
        assert body["to"] == _days_ago(0), body
        assert old_day not in {item["key"] for item in body["items"]}, body

    async def test_special_agent_filter_is_allowed(self):
        """`agent_id` 允许负数：SYSTEM(-2) / OPERATOR(-1) 是真实 agent，也能下钻统计。"""
        self._seed_history(-2, 9701, f"{_days_ago(145)} 10:00:00", _usage(7, 0, 7))

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(
                session, f"group_by=agent&from={_days_ago(145)}&to={_days_ago(145)}&agent_id=-2"
            )
        assert status == 200, body
        assert body["total"]["total_tokens"] == 7, body
        assert body["filters"]["agent_id"] == -2, body

    async def test_invalid_params_return_400_with_error_code(self):
        """参数层错误必须 400 + 明确 error_code，不能 500（前端据此区分「写错了」与「后端挂了」）。"""
        async with aiohttp.ClientSession() as session:
            status, body = await self._get(session, "group_by=room")
            assert status == 400 and body["error_code"] == "invalid_group_by", body

            status, body = await self._get(session, "from=2026-13-01")
            assert status == 400 and body["error_code"] == "invalid_date_range", body

            status, body = await self._get(session, "from=2026-12-05&to=2026-12-01")
            assert status == 400 and body["error_code"] == "invalid_date_range", body

            status, body = await self._get(session, "agent_id=abc")
            assert status == 400 and body["error_code"] == "invalid_agent_id", body

    async def test_deleted_agent_row_keeps_its_precise_model(self):
        """已删除 agent 的行，`usage.model` 仍按精确值归属（#483，走真 SQL 路径）。

        反面即 #480：`if meta is None:` 分支把 model 写死空串 ⇒ 这行落「未设置」桶，
        而 `legacy_count=0` 又声明它精确。两个信号打架，总量却照样守恒 —— 只有钉具体桶能抓到。
        """
        gone_agent = 99999  # 故意指向 agents 表里没有的成员（= 已删除）
        self._seed_history(gone_agent, 9805, f"{_days_ago(140)} 09:00:00", _usage(2, 1, 3, model="gone@svc"))
        self._seed_history(gone_agent, 9806, f"{_days_ago(140)} 10:00:00", _usage(5, 0, 5))  # 无 model

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(
                session, f"group_by=model&from={_days_ago(140)}&to={_days_ago(140)}"
            )
            assert status == 200, body
            status, team_body = await self._get(
                session, f"group_by=team&from={_days_ago(140)}&to={_days_ago(140)}"
            )
            assert status == 200, team_body

        by_key = {item["key"]: item for item in body["items"]}
        # #548：「无行内 model + agent 已删」不再是空串 key + 「未设置」这种像模型的格子
        assert set(by_key) == {"gone@svc", "__unattributable__"}, by_key
        assert by_key["gone@svc"]["count"] == 1
        assert by_key["gone@svc"]["total_tokens"] == 3
        assert by_key["gone@svc"]["legacy_count"] == 0, by_key["gone@svc"]
        assert by_key["gone@svc"]["label"] == "gone@svc"
        assert by_key["gone@svc"]["status"] == "exact"
        assert by_key["__unattributable__"]["count"] == 1
        assert by_key["__unattributable__"]["total_tokens"] == 5
        assert by_key["__unattributable__"]["legacy_count"] == 1
        assert by_key["__unattributable__"]["label"].startswith("不可归属")
        assert by_key["__unattributable__"]["status"] == "unattributable"
        # 团队维度不受这条修复影响：两行仍归「未知团队」，总数一致
        assert [item["key"] for item in team_body["items"]] == [None], team_body
        assert team_body["items"][0]["label"] == "未知团队（成员已删除）"
        assert team_body["total"]["total_tokens"] == body["total"]["total_tokens"] == 8

    async def test_only_to_anchors_window_at_to(self):
        """只给 `to`：窗口以 `to` 为右端往前推 30 天（#483；旧实现 `to` 早于 today−29 会 400）。

        断言同时覆盖「响应里回显的 from/to」与「真的按这个窗口扫了行」——只验 200 挡不住
        「窗口推导对了、但扫描用了别的区间」这种错。
        """
        agent_id = self._agent_rows()[0][0]
        self._seed_history(agent_id, 9801, f"{_days_ago(300)} 00:00:00.000000", _usage(1, 0, 1))   # 窗口首日 00:00
        self._seed_history(agent_id, 9802, f"{_days_ago(271)} 23:59:59.999999", _usage(2, 0, 2))   # 窗口末日亚秒
        self._seed_history(agent_id, 9803, f"{_days_ago(301)} 23:59:59.999999", _usage(4, 0, 4))   # 窗口外（前一天）

        async with aiohttp.ClientSession() as session:
            status, body = await self._get(session, f"group_by=day&to={_days_ago(271)}")
        assert status == 200, body
        assert (body["from"], body["to"]) == (_days_ago(300), _days_ago(271)), body
        assert body["total"]["total_tokens"] == 1 + 2, body
        assert [item["key"] for item in body["items"]] == [_days_ago(300), _days_ago(271)]
