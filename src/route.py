import datetime
import os

import tornado.web

import appPaths
from controller import roleTemplateController, agentController, roomController, wsController, teamController, deptController, configController, activityController, settingController, systemController, initController, superviseController, thirdPartyController, taskController, taskFolderController, mcpController, resourceController, statsController
from util.deviceRouting import (
    COOKIE_MAX_AGE,
    COOKIE_NAME,
    QUERY_KEY,
    DeviceTarget,
    ViewOverride,
    parse_view_override,
    resolve_device_target,
    strip_view_query,
)

_FRONTEND_DIST = os.path.join(appPaths.ASSETS_DIR, "frontend")


class _SPAHandler(tornado.web.StaticFileHandler):
    """Vue SPA 壳文件服务 + PC/手机同 URL 分流（#543）。

    规格见 `docs/tech/11_refactor/frontend_single_entry_device_routing.md`：
    `/` 与 404 兜底都走同一套判定（§3.2），返回哪个壳文件由 `resolve_device_target`
    决定；`?view=` 只当一次性切换触发器，写完 Cookie 立刻 302 洗掉参数（§3.3）。
    地址栏始终保持用户请求的路径，不做客户端跳转，因此没有首屏闪烁。
    """

    # 「入口壳」文件：文件名固定、内容每次构建都变，必须强 no-store —— 否则浏览器会继续
    # 用缓存里的旧入口，去引用已经换名的 chunk（表现为白屏 / 旧样式）。
    # #493：mobile.html 之前漏在这份名单外，走的是 StaticFileHandler 默认缓存
    # （Etag + Last-Modified、没有 Cache-Control），重建后普通刷新会吃到旧入口。
    # #494：manifest.webmanifest 同理 —— 它同样是「文件名固定、内容会变」的壳文件，
    # 灰度更新 start_url / 图标 / theme_color 时不能被缓存挡住（PWA 启动时才读它）。
    # 只列没有内容哈希的壳文件；`/assets/<hash>.js`、`/pwa/icon-*.png` 这类固定资源仍按默认缓存。
    _SHELL_FILES = frozenset({"index.html", "mobile.html", "manifest.webmanifest"})

    _PC_SHELL = "index.html"
    _MOBILE_SHELL = "mobile.html"
    # 显式入口路径 → 它本身就是哪一端（用于 X-Device-Target）
    _SHELL_OWNER: dict[str, DeviceTarget] = {"index.html": "pc", "mobile.html": "mobile"}

    @staticmethod
    def _is_shell_path(path: str) -> bool:
        return path in ("", "/") or path in _SPAHandler._SHELL_FILES

    # ---------------------------------------------------------------- 设备判定

    def _device_target(self) -> DeviceTarget:
        """本请求的目标端（每个请求只算一次）。

        `set_extra_headers`（写 `X-Device-Target`）与壳文件选择必须用**同一个**
        判定结果，否则响应头会和实际返回的页面互相矛盾。
        """
        cached = getattr(self, "_device_target_cache", None)
        if cached is None:
            cached = resolve_device_target(
                self.request.headers.get("User-Agent", ""),
                self.request.headers.get("Sec-CH-UA-Mobile"),
                self.get_cookie(COOKIE_NAME),
            )
            self._device_target_cache = cached
        return cached

    def _shell_for_target(self) -> str:
        return self._MOBILE_SHELL if self._device_target() == "mobile" else self._PC_SHELL

    def _header_target(self, path: str) -> DeviceTarget:
        """`X-Device-Target` 写**实际发出的那一端**，而不是「判定结果」。

        显式入口 `/index.html`、`/mobile.html` 按文档 §3.2 绕过判定直达：这时若仍写判定
        结果，排障会看到「响应头说 mobile、返回的却是 PC 壳」的自相矛盾。
        """
        return self._SHELL_OWNER.get(path, self._device_target())

    def _view_override(self) -> ViewOverride | None:
        # 用 get_query_arguments 而非 get_query_argument：后者遇到重复参数会抛 400，
        # 而重复 `?view=a&view=b` 只是脏链接，不该把整个页面打成错误页。
        raw = self.get_query_arguments(QUERY_KEY)
        return parse_view_override(raw[0] if raw else None)

    def _apply_view_override(self, override: ViewOverride) -> None:
        if override == "auto":
            # 删除覆盖：值清空 + 过期时间在过去 + `Max-Age=0`。
            # 这里不走 `set_cookie(..., max_age=0)`：Tornado 6.5 的实现是 `if max_age:`，
            # 0 是 falsy ⇒ `Max-Age=0` 会被**静默丢掉**，只剩下 expires（文档 §3.3 要求
            # 两者都有）。所以直接写响应头，语义与文档一致且不依赖框架的 falsy 判断。
            self.add_header(
                "Set-Cookie",
                f'{COOKIE_NAME}=""; expires=Thu, 01 Jan 1970 00:00:00 GMT; '
                f"Max-Age=0; Path=/; SameSite=Lax",
            )
            return
        self.set_cookie(
            COOKIE_NAME,
            override,
            path="/",
            max_age=COOKIE_MAX_AGE,
            samesite="Lax",
        )

    # ------------------------------------------------------------------ 请求

    async def get(self, path: str, include_body: bool = True) -> None:
        override = self._view_override()
        if override is not None:
            self._apply_view_override(override)
            # 切换用的 302 不能被缓存：代理若记住这次跳转，用户之后点「切回」会失效
            self.set_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.set_header("Vary", "User-Agent, Sec-CH-UA-Mobile")
            # 保留其它 query 参数、洗掉 view 本身；浏览器会自己保住 hash
            self.redirect(strip_view_query(self.request.uri), permanent=False)
            return

        if path in ("", "/"):
            await super().get(self._shell_for_target(), include_body)
            return

        try:
            await super().get(path, include_body)
        except tornado.web.HTTPError as e:
            if e.status_code != 404:
                raise
            # 404 兜底与根路径同一判定：手机访问不存在的子路径仍进手机端
            await super().get(self._shell_for_target(), include_body)

    def get_cache_time(self, path: str, modified: datetime.datetime | None, mime_type: str) -> int:
        # SPA 壳文件不缓存，保证每次都拿到最新页面（避免浏览器继续引用旧 bundle）
        if self._is_shell_path(path):
            return 0
        return super().get_cache_time(path, modified, mime_type)

    def set_extra_headers(self, path: str) -> None:
        if self._is_shell_path(path):
            # 对 SPA 壳文件使用强 no-store，避免浏览器继续复用旧页面。
            self.set_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.set_header("Pragma", "no-cache")
            self.set_header("Expires", "0")
            self.clear_header("Etag")
            self.clear_header("Last-Modified")
            # 同 URL 返回不同页面 ⇒ 必须 Vary，否则前置代理/网关会把 PC 页面发给手机。
            self.set_header("Vary", "User-Agent, Sec-CH-UA-Mobile")
            # 排障用：直接看响应头就知道命中/返回了哪一端
            self.set_header("X-Device-Target", self._header_target(path))


tornado_settings = {
    'debug': False,
    'compress_response': True,
    # WebSocket 心跳配置（Tornado 内置）
    'websocket_ping_interval': 30,   # 每 30 秒发送一次 ping
    'websocket_ping_timeout': 30,     # 30 秒未收到 pong 则关闭连接（不能超过 ping_interval）
}

application = tornado.web.Application([
    # Global config
    (r"/config/frontend.json",                       configController.ConfigHandler),
    (r"/config/directories.json",                    configController.DirectoriesHandler),

    # LLM Config
    (r"/config/llm.json",                            settingController.LlmConfigHandler),
    (r"/config/provider_types.json",                 settingController.ProviderTypesHandler),
    (r"/config/llm_test.json",                       settingController.LlmTestHandler),
    (r"/config/language.json",                       settingController.LanguageHandler),
    (r"/config/skills/list.json",                   settingController.SkillListHandler),
    (r"/config/tools/list.json",                    settingController.ToolListHandler),
    (r"/config/third_party_services.json",           thirdPartyController.ThirdPartyServicesConfigHandler),
    (r"/config/third_party_services/deepseek/test.json", thirdPartyController.DeepSeekSearchTestHandler),
    (r"/config/third_party_services/xiaomi_mimo/test.json", thirdPartyController.XiaomiMiMoSearchTestHandler),

    # MCP 服务管理（#277）：GET 列表 / save 新增覆盖 / delete 删除 / enable 启停。
    # 业务校验全在 mcpRegistryService（Controller 不复制规则）。
    (r"/mcp/servers.json",                           mcpController.McpServerListHandler),
    (r"/mcp/servers/save.json",                      mcpController.McpServerSaveHandler),
    (r"/mcp/servers/delete.json",                    mcpController.McpServerDeleteHandler),
    (r"/mcp/servers/enable.json",                    mcpController.McpServerEnableHandler),

    # System Status & Quick Init
    (r"/system/status.json",                         systemController.SystemStatusHandler),
    (r"/system/auth.json",                           systemController.AuthSettingHandler),
    (r"/system/auth/generate_token.json",            systemController.GenerateAuthTokenHandler),
    (r"/system/check_update.json",                   systemController.CheckUpdateHandler),
    (r"/system/update_config.json",                  systemController.UpdateConfigHandler),
    (r"/system/schedule/resume.json",                systemController.SystemScheduleResumeHandler),
    (r"/system/database/backup.json",                systemController.SystemDatabaseBackupHandler),
    (r"/config/quick_init.json",                     initController.QuickInitHandler),

    # Role templates
    (r"/role_templates/list.json",                   roleTemplateController.RoleTemplateListHandler),
    (r"/role_templates/create.json",                 roleTemplateController.RoleTemplateCreateHandler),
    (r"/role_templates/([^/]+).json",               roleTemplateController.RoleTemplateDetailHandler),
    (r"/role_templates/([^/]+)/modify.json",         roleTemplateController.RoleTemplateModifyHandler),
    (r"/role_templates/([^/]+)/delete.json",         roleTemplateController.RoleTemplateDeleteHandler),

    # Agents (运行时成员)
    (r"/agents/list.json",                          agentController.AgentListHandler),
    (r"/agents/(\d+).json",                         agentController.AgentDetailByIdHandler),
    (r"/agents/(\d+)/tasks.json",                   agentController.AgentTasksHandler),
    (r"/agents/(\d+)/containers.json",              agentController.AgentContainersHandler),
    (r"/agents/(\d+)/memories.json",                agentController.AgentMemoriesHandler),
    (r"/agents/(\d+)/error_message.json",           agentController.AgentErrorMessageHandler),
    (r"/tasks/(\d+).json",                          taskController.TaskDetailHandler),
    (r"/tasks/(\d+)/events.json",                   taskController.TaskEventsHandler),
    (r"/tasks/(\d+)/comment.json",                  taskController.TaskCommentHandler),
    (r"/tasks/(\d+)/action.json",                   taskController.TaskActionHandler),
    (r"/tasks/(\d+)/folder.json",                   taskController.TaskFolderMoveHandler),
    # Task Folders（任务目录树，#557）
    (r"/teams/(\d+)/task_folders.json",             taskFolderController.TaskFolderListHandler),
    (r"/teams/(\d+)/task_folders/counts.json",      taskFolderController.TaskFolderCountsHandler),
    (r"/teams/(\d+)/task_folders/create.json",      taskFolderController.TaskFolderCreateHandler),
    (r"/teams/(\d+)/task_folders/(\d+)/modify.json", taskFolderController.TaskFolderModifyHandler),
    (r"/teams/(\d+)/task_folders/(\d+)/delete.json", taskFolderController.TaskFolderDeleteHandler),
    (r"/agents/(\d+)/resume.json",                  agentController.AgentResumeHandler),
    (r"/agents/(\d+)/stop.json",                    agentController.AgentStopHandler),
    (r"/agents/(\d+)/compact.json",                 agentController.AgentCompactHandler),
    (r"/agents/(\d+)/clear_data.json",              agentController.AgentClearDataHandler),
    (r"/agents/(\d+)/modify_properties.json",       agentController.AgentModifyPropertiesHandler),
    (r"/agents/(\d+)/control_room.json",            agentController.AgentControlRoomHandler),
    (r"/agents/(\d+)/supervise.json",               superviseController.AgentSuperviseHandler),
    (r"/teams/(\d+)/agents/save.json",              agentController.TeamAgentsSaveHandler),
    (r"/teams/(\d+)/agents/([^/]+).json",           agentController.AgentDetailHandler),

    # Room (运行时)
    (r"/rooms/list.json",                           roomController.RoomListHandler),
    (r"/rooms/last_messages.json",                  roomController.RoomLastMessagesHandler),
    (r"/rooms/(\d+)/messages/list.json",            roomController.RoomMessagesHandler),
    (r"/rooms/(\d+)/messages/send.json",            roomController.RoomMessagesHandler),
    (r"/rooms/(\d+)/read.json",                      roomController.RoomReadHandler),
    (r"/rooms/(\d+)/messages/(\d+)/escalate_to_immediate.json", roomController.EscalateMessageToImmediateHandler),
    (r"/rooms/(\d+)/messages/(\d+)/recall.json", roomController.RecallMessageHandler),

    # WebSocket
    (r"/ws/events.json",                            wsController.EventsWsHandler),

    # Team (配置管理)
    (r"/teams/list.json",                           teamController.TeamListHandler),
    (r"/teams/create.json",                         teamController.TeamCreateHandler),
    (r"/teams/(\d+).json",                          teamController.TeamDetailHandler),
    (r"/teams/(\d+)/tasks.json",                    agentController.TeamTasksHandler),
    (r"/teams/(\d+)/tasks/create.json",             taskController.TaskCreateHandler),
    (r"/teams/(\d+)/export_preset.json",            teamController.TeamPresetExportHandler),
    (r"/teams/(\d+)/modify.json",                   teamController.TeamModifyHandler),
    (r"/teams/(\d+)/delete.json",                   teamController.TeamDeleteHandler),
    (r"/teams/(\d+)/set_enabled.json",              teamController.TeamSetEnabledHandler),
    (r"/teams/(\d+)/clear_data.json",               teamController.TeamClearDataHandler),

    # Team Rooms (配置管理)
    (r"/teams/(\d+)/rooms/list.json",               roomController.TeamRoomsHandler),
    (r"/teams/(\d+)/rooms/create.json",             roomController.TeamRoomCreateHandler),
    (r"/teams/(\d+)/rooms/(\d+).json",              roomController.TeamRoomDetailHandler),
    (r"/teams/(\d+)/rooms/(\d+)/wait_idle.json",     roomController.TeamRoomWaitIdleHandler),
    (r"/teams/(\d+)/rooms/(\d+)/modify.json",       roomController.TeamRoomModifyHandler),
    (r"/teams/(\d+)/rooms/(\d+)/pin.json",          roomController.TeamRoomPinHandler),
    (r"/teams/(\d+)/rooms/(\d+)/pin/move.json",     roomController.TeamRoomMovePinHandler),
    (r"/teams/(\d+)/rooms/(\d+)/hide.json",          roomController.TeamRoomHideHandler),
    (r"/teams/(\d+)/rooms/(\d+)/delete.json",       roomController.TeamRoomDeleteHandler),
    (r"/teams/(\d+)/rooms/(\d+)/agents/list.json",  roomController.TeamRoomAgentsHandler),
    (r"/teams/(\d+)/rooms/(\d+)/agents/modify.json",roomController.TeamRoomAgentsModifyHandler),

    # Team Resources（资源管理，#434）
    (r"/teams/(\d+)/resources/list.json",           resourceController.TeamResourceListHandler),
    (r"/teams/(\d+)/resources/upload.json",         resourceController.TeamResourceUploadHandler),
    (r"/teams/(\d+)/resources/(\d+).json",          resourceController.TeamResourceDetailHandler),
    (r"/teams/(\d+)/resources/(\d+)/content",       resourceController.TeamResourceContentHandler),
    (r"/teams/(\d+)/resources/(\d+)/delete.json",   resourceController.TeamResourceDeleteHandler),

    # Dept Tree
    (r"/teams/(\d+)/dept_tree.json",                deptController.DeptTreeDetailHandler),
    (r"/teams/(\d+)/dept_tree/update.json",         deptController.DeptTreeUpdateHandler),

    # Stats（只读统计，#480）
    (r"/stats/token-usage.json",                     statsController.TokenUsageStatsHandler),

    # Activities
    (r"/agents/(\d+)/activities.json",               activityController.AgentActivitiesHandler),
    (r"/teams/(\d+)/activities.json",                activityController.TeamActivitiesHandler),

    # 前端静态文件（必须放最后，SPA fallback）
    (r"/(.*)", _SPAHandler, {"path": _FRONTEND_DIST, "default_filename": "index.html"}),

], **tornado_settings)  # type: ignore [arg-type]
