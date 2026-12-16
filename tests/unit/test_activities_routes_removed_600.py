"""#600：全局 `GET /activities.json` 已移除；agent / team 两条 activities 路由仍在。

## 为什么要有这一层用例

`/activities.json` 只按 `json_extract(metadata, '$.room_id')` 过滤，会全表扫 46 万行
`agent_activities`（热缓存单次 ~1.1s），而 Web 前端 / TUI / 脚本 / 测试全都没有调用方
⇒ 按 Operator 口径整条移除（路由 + `ActivitiesHandler` + `list_activities()`）。

删掉一条路由最典型的回归是**删过头**（把同前缀的 agent/team 两条也带走）或**删不干净**
（路由表里还挂着 handler）。所以判据成对：既有「不在了」也有「还在」的正向对照 ——
只看「`/activities.json` 不匹配任何 activities 路由」会在这两条也被删光时空过。

判据都打在**真路由表**上（`route.application.wildcard_router.rules` 的 pattern → target），
不是读源码文本 —— 少一行 / target 写错指向别的 handler 都能被抓到。
"""

from __future__ import annotations

import json
import re
from unittest.mock import AsyncMock, MagicMock, patch

import tornado.web
from tornado.testing import AsyncHTTPTestCase

import route
from controller import activityController
from dal.db import gtAgentActivityManager
from util import configUtil


def _rules() -> list[tuple[str, object]]:
    """(pattern, target) —— 真 Tornado 路由表里的每一条。"""

    return [
        (rule.matcher.regex.pattern, getattr(rule, "target", None))
        for rule in route.application.wildcard_router.rules
    ]


def _matching(path: str) -> list[tuple[str, object]]:
    return [(pattern, target) for pattern, target in _rules() if re.fullmatch(pattern, path)]


# --------------------------------------------------------------------------- #
# 一、被删的那条：路由表里没有、handler 与 manager 方法也没了
# --------------------------------------------------------------------------- #


def test_global_activities_route_is_gone() -> None:
    """`/activities.json` 不再命中任何业务 handler（只剩 SPA 兜底那条）。"""

    matched = _matching("/activities.json")
    assert matched, "路由表连兜底都匹配不上，用例前提不成立"
    assert [target for _, target in matched] == [route._SPAHandler], matched
    assert not any(
        "activities" in pattern for pattern, _ in _matching("/activities.json")
    ), "路由表里仍有一条 activities 路由匹配 /activities.json"


def test_activities_handler_and_manager_method_removed() -> None:
    assert not hasattr(activityController, "ActivitiesHandler")
    assert not hasattr(gtAgentActivityManager, "list_activities")


# --------------------------------------------------------------------------- #
# 二、正向对照：agent / team 两条保留路由行为不变（pattern → 同一个 handler）
# --------------------------------------------------------------------------- #


def test_kept_activities_routes_still_registered() -> None:
    # tornado 的 router 是「第一条匹配生效」：取 [0]（其后永远是 SPA 兜底那条）
    agent_match = _matching("/agents/7/activities.json")
    assert agent_match[0] == (
        r"/agents/(\d+)/activities.json$",
        activityController.AgentActivitiesHandler,
    ), agent_match
    team_match = _matching("/teams/3/activities.json")
    assert team_match[0] == (
        r"/teams/(\d+)/activities.json$",
        activityController.TeamActivitiesHandler,
    ), team_match

    # handler 依赖的两个 manager 函数没被动过
    assert callable(getattr(gtAgentActivityManager, "list_agent_activities_page", None))
    assert callable(getattr(gtAgentActivityManager, "list_team_activities", None))


# --------------------------------------------------------------------------- #
# 三、请求实证：保留的两条路由仍然真实可服务（200 + 回显形状不变）
# --------------------------------------------------------------------------- #


class _KeptActivitiesRoutesHTTPTest(AsyncHTTPTestCase):
    """用真 Tornado Application + 真 HTTP 请求打保留的两条路由（manager 打桩，不碰库）。"""

    def get_app(self) -> tornado.web.Application:
        return tornado.web.Application([
            (r"/agents/(\d+)/activities.json", activityController.AgentActivitiesHandler),
            (r"/teams/(\d+)/activities.json", activityController.TeamActivitiesHandler),
        ])

    def setUp(self) -> None:
        super().setUp()
        # `BaseHandler.prepare()` 会读 AppConfig 判鉴权 / 演示模式；单测环境没加载配置 ⇒
        # 打桩成「鉴权关闭、非演示模式」。只在本用例期间生效（patcher 在 tearDown 停掉）。
        fake_config = MagicMock()
        fake_config.setting.auth.enabled = False
        fake_config.setting.development_mode = False
        fake_config.setting.demo_mode.read_only = False
        self._config_patcher = patch.object(configUtil, "get_app_config", return_value=fake_config)
        self._config_patcher.start()
        self.addCleanup(self._config_patcher.stop)

    def test_agent_activities_endpoint_still_serves(self) -> None:
        with patch.object(
            gtAgentActivityManager,
            "list_agent_activities_page",
            new_callable=AsyncMock,
            return_value=([], False),
        ) as page:
            response = self.fetch("/agents/7/activities.json")

        self.assertEqual(response.code, 200)
        self.assertEqual(
            json.loads(response.body),
            {
                "activities": [],
                "pagination": {"has_more": False, "before_id": None, "limit": 100},
            },
        )
        page.assert_awaited_once_with(7, limit=100, before_id=None, exclude_types=None)

    def test_team_activities_endpoint_still_serves(self) -> None:
        with patch.object(
            gtAgentActivityManager,
            "list_team_activities",
            new_callable=AsyncMock,
            return_value=[],
        ) as list_team:
            response = self.fetch("/teams/3/activities.json")

        self.assertEqual(response.code, 200)
        self.assertEqual(json.loads(response.body), {"activities": []})
        list_team.assert_awaited_once_with(3)
