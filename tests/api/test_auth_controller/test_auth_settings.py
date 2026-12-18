"""API 测试：访问认证设置的读写接口与随机口令生成（#635）。

要钉的是 Operator 的真实操作路径（改 `setting.json` 之外的新入口）：

1. `GET /system/auth.json` → `{"enabled": bool, "token": str}`；**需鉴权**（auth 开启时无 token
   401 `auth_required`、错 token 401 `auth_invalid`），豁免清单仍只有 `/system/status.json`；
2. `POST /system/auth.json`：`{"enabled": bool, "token": str}` → 校验 → 持久化 → 回显保存值；
   - `enabled=true` 且 token 去空白后为空 / 空白串 / 缺失 ⇒ **400 `auth_token_required`**；
   - `enabled=false` 且 token 留空 ⇒ **不偷偷清空已存口令**（回显仍是原口令）；
   - **保存后立即生效**（同一后端进程，下一次请求就按新开关 / 新口令判）：关闭后无 token 放行、
     开启后无 token 401、旧口令 401、新口令 200；
   - 持久化到 `setting.json` 的 `auth` 字段（读隔离配置目录里的真文件核对）；
3. `POST /system/auth/generate_token.json` → `{"token": "..."}`：每次不同、**不落库**
   （生成后 `GET /system/auth.json` 的 token 还是原值）。

状态隔离：同一测试类共用一个后端与一份配置，所以每个会改状态的用例都在 `finally` 里用
`_restore_default()` 还原成「开启 + 测试默认口令」，不把开关/口令留给同类后续用例。
"""

import os
import sys

import aiohttp

from ...base import ServiceTestCase

if os.name == "posix" and sys.platform == "darwin":
    os.environ.setdefault("OBJC_DISABLE_INITIALIZE_FORK_SAFETY", "YES")

#: `tests/api/test_auth_controller/config/setting.json` 里的初始口令（auth 初始开启）
_TOKEN = "test_access_token"
_BEARER = {"Authorization": f"Bearer {_TOKEN}"}


class TestAuthSettingsApi(ServiceTestCase):
    """`/system/auth.json` 与 `/system/auth/generate_token.json` 的端到端行为。"""

    requires_backend = True
    use_custom_config = True

    # ------------------------------------------------------------------ 辅助

    async def _get_auth(self, headers: dict | None = None) -> tuple[int, dict]:
        async with aiohttp.ClientSession() as client:
            async with client.get(
                f"{self.backend_base_url}/system/auth.json", headers=headers or {}
            ) as resp:
                return resp.status, await resp.json()

    async def _post_auth(self, payload: dict, headers: dict | None = None) -> tuple[int, dict]:
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/system/auth.json",
                json=payload,
                headers=headers or {},
            ) as resp:
                return resp.status, await resp.json()

    async def _generate_token(self, headers: dict | None = None) -> tuple[int, dict]:
        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/system/auth/generate_token.json",
                headers=headers or {},
            ) as resp:
                return resp.status, await resp.json()

    async def _get(self, path: str, headers: dict | None = None) -> tuple[int, dict]:
        async with aiohttp.ClientSession() as client:
            async with client.get(
                f"{self.backend_base_url}{path}", headers=headers or {}
            ) as resp:
                return resp.status, await resp.json()

    def _setting_json(self) -> dict:
        path = os.path.join(self._backend_config_dir, "setting.json")
        import json

        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)

    async def _restore_default(self, *, enabled: bool, token: str | None) -> None:
        """还原成「开启 + 测试默认口令」（enabled/token 是调用方知道的当前状态）。"""
        headers = {"Authorization": f"Bearer {token}"} if enabled and token else {}
        status, data = await self._post_auth({"enabled": True, "token": _TOKEN}, headers=headers)
        assert status == 200, f"还原默认鉴权失败: {status} {data}"

    # ------------------------------------------------------------------ 读

    async def test_get_auth_requires_token_when_enabled(self):
        """auth 开启时 `GET /system/auth.json` 也要 token（它不在豁免清单里）。"""
        status, data = await self._get_auth()
        assert status == 401, data
        assert data["error_code"] == "auth_required", data

        status, data = await self._get_auth({"Authorization": "Bearer wrong_token"})
        assert status == 401, data
        assert data["error_code"] == "auth_invalid", data

    async def test_get_auth_returns_current_values(self):
        """带正确 token：整包返回 `{"enabled": true, "token": "test_access_token"}`。"""
        status, data = await self._get_auth(_BEARER)
        assert status == 200, data
        assert data == {"enabled": True, "token": _TOKEN}, data

    async def test_post_auth_requires_token_when_enabled(self):
        """auth 开启时改设置同样要 token：无 token 的 POST 直接 401，配置不变。"""
        status, data = await self._post_auth({"enabled": False, "token": ""})
        assert status == 401, data
        assert data["error_code"] == "auth_required", data

        status, data = await self._get_auth(_BEARER)
        assert status == 200 and data == {"enabled": True, "token": _TOKEN}, data

    # ------------------------------------------------------------------ 写 + 立即生效

    async def test_post_disable_and_reenable_take_effect_immediately(self):
        """关掉 ⇒ 下一次请求无 token 就放行；重开 ⇒ 无 token 401 / 旧口令 401 / 新口令 200。"""
        enabled, token = True, _TOKEN
        new_token = "new_token_after_disable"
        try:
            status, data = await self._post_auth({"enabled": False, "token": _TOKEN}, headers=_BEARER)
            assert status == 200, data
            assert data == {"enabled": False, "token": _TOKEN}, data
            enabled = False

            # 立即生效（未重启进程）：无 token 也能读业务接口
            status, teams = await self._get("/teams/list.json")
            assert status == 200, teams
            assert "teams" in teams

            # status.json 的 auth_enabled 跟着变 false（既有字段语义未改，只是读内存 config）
            status, status_body = await self._get("/system/status.json")
            assert status == 200 and status_body["auth_enabled"] is False, status_body

            # 关闭状态下读 auth 无需 token
            status, data = await self._get_auth()
            assert status == 200 and data == {"enabled": False, "token": _TOKEN}, data

            # 关闭状态下重开 + 换新口令（无需鉴权）
            status, data = await self._post_auth({"enabled": True, "token": new_token})
            assert status == 200, data
            assert data == {"enabled": True, "token": new_token}, data
            enabled, token = True, new_token

            # 新口令立即生效：无 token 401
            status, err = await self._get("/teams/list.json")
            assert status == 401 and err["error_code"] == "auth_required", err
            # 旧口令不再有效
            status, err = await self._get("/teams/list.json", headers=_BEARER)
            assert status == 401 and err["error_code"] == "auth_invalid", err
            # 新口令通过
            status, teams = await self._get(
                "/teams/list.json", headers={"Authorization": f"Bearer {new_token}"}
            )
            assert status == 200 and "teams" in teams, teams

            # status.json 回到 auth_enabled=true
            status, status_body = await self._get("/system/status.json")
            assert status == 200 and status_body["auth_enabled"] is True, status_body
        finally:
            await self._restore_default(enabled=enabled, token=token)

    # ------------------------------------------------------------------ 校验口径

    async def test_post_enabled_requires_nonblank_token(self):
        """`enabled=true` + 空串 / 纯空白 / 缺失 token ⇒ 400 `auth_token_required`，状态不变。"""
        for payload in (
            {"enabled": True, "token": ""},
            {"enabled": True, "token": "   "},
            {"enabled": True},
            {"enabled": True, "token": None},
        ):
            status, data = await self._post_auth(payload, headers=_BEARER)
            assert status == 400, (payload, status, data)
            assert data["error_code"] == "auth_token_required", (payload, data)

        # 被拒的请求不落库：当前值仍是原样
        status, data = await self._get_auth(_BEARER)
        assert status == 200 and data == {"enabled": True, "token": _TOKEN}, data

    async def test_post_disable_with_blank_token_keeps_existing_token(self):
        """`enabled=false` + 空 token ⇒ 口令保留原值（不偷偷清空）；省略 token 也一样。"""
        enabled, token = True, _TOKEN
        try:
            status, data = await self._post_auth({"enabled": False, "token": ""}, headers=_BEARER)
            assert status == 200, data
            assert data == {"enabled": False, "token": _TOKEN}, data
            enabled = False

            # 已关闭：再发一次不带 token 字段的禁用请求，也保留原口令
            status, data = await self._post_auth({"enabled": False})
            assert status == 200, data
            assert data == {"enabled": False, "token": _TOKEN}, data

            status, data = await self._get_auth()
            assert status == 200 and data == {"enabled": False, "token": _TOKEN}, data

            # 落盘的 auth 里 token 仍在（没有因为关闭被抹掉）
            assert self._setting_json().get("auth", {}).get("token") == _TOKEN
        finally:
            await self._restore_default(enabled=enabled, token=token)

    async def test_post_token_is_stripped_and_persisted_to_setting_json(self):
        """传 `"  padded  "` ⇒ 保存/回显去空白后的值，且真的写进 setting.json 的 `auth` 字段。"""
        enabled, token = True, _TOKEN
        try:
            status, data = await self._post_auth(
                {"enabled": True, "token": "  padded_token  "}, headers=_BEARER
            )
            assert status == 200, data
            assert data == {"enabled": True, "token": "padded_token"}, data
            token = "padded_token"

            persisted = self._setting_json()
            assert persisted["auth"] == {"enabled": True, "token": "padded_token"}, persisted["auth"]

            # 去空白后的值就是生效口令
            status, _ = await self._get("/teams/list.json", headers=_BEARER)
            assert status == 401
            status, _teams = await self._get(
                "/teams/list.json", headers={"Authorization": "Bearer padded_token"}
            )
            assert status == 200
        finally:
            await self._restore_default(enabled=enabled, token=token)

    async def test_post_auth_rejects_malformed_body(self):
        """坏请求体（缺 enabled / 非 JSON）⇒ 400 `validation_error`，不是 500。"""
        status, data = await self._post_auth({}, headers=_BEARER)
        assert status == 400 and data["error_code"] == "validation_error", (status, data)

        async with aiohttp.ClientSession() as client:
            async with client.post(
                f"{self.backend_base_url}/system/auth.json",
                data=b"not-json",
                headers={**_BEARER, "Content-Type": "application/json"},
            ) as resp:
                status = resp.status
                body = await resp.json()
        assert status == 400 and body["error_code"] == "validation_error", (status, body)

        status, data = await self._get_auth(_BEARER)
        assert status == 200 and data == {"enabled": True, "token": _TOKEN}, data

    # ------------------------------------------------------------------ 随机口令

    async def test_generate_token_is_random_and_not_persisted(self):
        """生成口令：每次不同（32 位 URL-safe），只返回不落库，配置里的 token 原样。"""
        status, data = await self._generate_token()
        assert status == 401 and data["error_code"] == "auth_required", (status, data)

        status, first = await self._generate_token(_BEARER)
        assert status == 200, first
        assert set(first) == {"token"}, first
        status, second = await self._generate_token(_BEARER)
        assert status == 200, second

        token_value = first["token"]
        assert isinstance(token_value, str) and len(token_value) == 32, token_value
        allowed = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        assert set(token_value) <= allowed, token_value
        assert token_value != second["token"], "两次生成的口令相同（不是随机）"

        # 只返回不落库：配置值 / setting.json 都还是原口令
        status, data = await self._get_auth(_BEARER)
        assert status == 200 and data == {"enabled": True, "token": _TOKEN}, data
        assert self._setting_json().get("auth", {}).get("token") == _TOKEN
