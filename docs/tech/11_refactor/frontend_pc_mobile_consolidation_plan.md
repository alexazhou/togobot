# 前端 PC 端与手机端去重合并及组件化重构方案

> [!NOTE]
> **状态：已基本落地 / 历史归档**
> - **已落地核心内容**：Phase 0–3（双端高优 Bug 止血与死代码清理、`<GlobalToastOverlay />` 与基础 UI 原语收口、聊天/房间/任务/设置全分区跨端无头 Composable 抽取、大部分同构业务组件合并）均已完成。
> - **尚未实施 / 残余项**：仅余 Phase 4 部分大文件进一步拆分，以及 2 个 Mobile 面板（`MobileAgentMemoryPanel.vue`、`MobileAgentActivityPanel.vue`）尚未完成最终合并。以下正文保留作历史记录。

> 记录日期：2026-12-13
> 范围：`frontend/src/`（PC 端 `index.html` + 手机端 `mobile.html` 双入口，共约 74,800 行非测试源码）
> 关联文档：
> - [frontend_ui_duplication.md](./frontend_ui_duplication.md)
> - [frontend_architecture_optimization.md](./frontend_architecture_optimization.md)
> - [frontend_refactor_plan.md](./frontend_refactor_plan.md)
>
> 目标：在不破坏双端独立构建入口（`index.html` / `mobile.html`）与各自交互体验（桌面工作台 vs 移动触屏）的前提下，消除跨端重复组件与平行复制的业务逻辑，修复因双份代码漂移导致的现存 Bug，并将两端页面与千行级巨石容器中的内联复杂逻辑拆分为边界清晰的独立 Vue 组件。

---

## 一、背景与架构约束

### 1.1 当前双端架构现状
前端在 `vite.config.ts` 中采用同仓多入口构建：
- **PC / 桌面端入口**：`index.html` → `src/main.ts` → `src/App.vue`
- **手机端入口**：`mobile.html` → `src/mobile/main.ts` → `src/mobile/MobileApp.vue`

目前已实现良好共享的底层与局部组件包括：
- **纯 TS 基础层**：`src/api/*`、`src/realtime/{wsClient,runtimeStore,runtimeActions,selectors}.ts`、`src/authStore.ts`、`src/teamStore.ts`、`src/i18n.ts`、`src/avatar.ts`、`src/theme/{tokens.css,presets.ts}`。
- **部分跨端 UI / Composable**：`RoomAvatarCollage.vue`、`MarkdownContent.vue`、`AgentActivityItem.vue`（及 `activity/*`）、`TokenUsageTrendChart.vue`、`ChatImageGrid.vue`、`ChatImagePreviewStrip.vue`、`PendingMessageDock.vue`、`useChatImageAttachments.ts`、`useTeamOrgTree.ts`、`useStickToBottom.ts`、`resourcePreview.ts`、`resourceUploadRules.ts`。

### 1.2 核心痛点
1. **业务状态机与同构面板大量双写**：手机端补齐 12 个设置分区、聊天页、任务页与 Agent 卡片页时，将 PC 端大量 `<script>` 状态机（脏检查、分页筛选、上传队列、Blob 预览、统计聚合、表单校验）复制重写了一份，累计产生 **3,000+ 行高重复度业务代码**。
2. **双份实现漂移已引发 10+ 处线上功能 Bug**：一端修复或升级后另一端未同步，甚至在抄写时改错了字段名（详见第二节）。
3. **页面与面板内部堆积内联子视图（巨石 SFC）**：全仓超过 500 行的非测试文件达 **48 个**，其中 4 个超过或接近 1,000 行（`RoomListSection.vue` 1,071 行、`ModelsPanel.vue` 1,061 行、`ResourcesPanel.vue` 1,059 行、`TokenUsageSettingsSection.vue` 933 行 / `AgentActivityDialog.vue` 931 行），大量弹窗、底部抽屉、多级子页面、复杂输入器直接内联在父页面中。

### 1.3 合并重构的架构红线（实施铁律）
- **保持入口样式与依赖隔离**：共享组件/Composable 统一放在 `src/components/`、`src/composables/`、`src/utils/`；**严禁**在跨端共享模块中静态导入 `src/style.css`（PC 全局样式）、`src/theme/legacy-aliases.css` 或仅桌面端可用的 Tauri 窗口装饰组件（`WindowControls` / `WindowResizeHandles`），避免污染 `mobile.html` 首屏样式与体积。
- **区分「同构组件合并」与「无头逻辑合并」**：
  - 展示与交互结构一致的模块 → **直接合并为单一 Vue 组件**（通过 CSS Token、`@container` 或轻量 `compact` prop 适配双端）。
  - 桌面端为「表格 + 居中 Modal」、手机端为「通栏列表 + 页内推栈 / BottomSheet」的模块 → **保留双端薄 UI 壳子，将状态与业务逻辑下沉为共享无头 Composable**，禁止硬塞成一套充斥 `v-if="isMobile"` 的畸形模板。

---

## 二、现存问题清单（一）：因双端重复与漂移引发的 Bug 及死代码

在推进合并前或第一阶段收口时，需优先修复以下已核实的缺陷：

### 2.1 功能与交互 Bug

| 编号 | 端 | 位置 | 问题描述与根因 | 修复方式 |
|---|---|---|---|---|
| **B-01** | 手机 | `src/mobile/components/MobileRoomRow.vue:101`<br>`src/mobile/pages/MobileRoomListPage.vue:90`<br>`src/mobile/pages/MobileChatPage.vue:57` | **房间国际化名称与搜索失效**：后端 `gtRoom.py` / `gtDept.py` 将房间多语言名存放在 `room.i18n.display_name`（PC 端传 `'display_name'`），手机端 3 处全部误传 `'room_name'`，导致多语言房间名无法命中且搜索不到翻译名。 | 抽取统一纯函数 `roomDisplayName(room)`（内部固定读 `'display_name'`），双端共用；搜索同时匹配译名与 `room.room_name`。 |
| **B-02** | 手机 | `src/mobile/components/chat/messageRows.ts:31-43` | **iOS Safari / WebView 消息分组永久粘连**：直接对后端 `"%Y-%m-%d %H:%M:%S.%f"` 调用 `Date.parse()`，Safari 返回 `NaN` → `parseTime()` 返回 `null` → 命中第 43 行 `if (before === null \|\| after === null) return true`，导致同一发送者跨小时/跨天的消息永远被合并为同一组。 | 改用 `src/utils/index.ts` 的 `parseBackendDateTime()`，且解析失败时返回 `false`（不合并）而非 `true`。 |
| **B-03** | 手机 | `src/mobile/components/settings/panels/TokenUsagePanel.vue:287-295, 405, 229-238` | **Token 用量排行榜显示 `#1/#2` 而非团队/Agent 名称**：`itemLabel()` 忽略了后端返回的 `item.label`，对数字 key 硬编码返回 `` `#${item.key}` ``；第 405 行漏算 `skippedRows` 把 `scannedRows` 传了两次；切换维度时清空了下钻筛选条件（与 PC 不一致）。 | 抽取跨端 `useTokenUsageStats.ts`，直接复用后端 `item.label`、`skippedRows` 与维度切换保留筛选逻辑。 |
| **B-04** | 手机 | `src/mobile/components/settings/panels/teams/TeamOrgTree.vue:463-653`<br>`src/mobile/components/settings/panels/TeamsPanel.vue:270-278` | **组织树模式下无法移除成员、无法给普通成员添加下属、清理个人数据永远显示 0 条**：`hasDepartmentTree` 主分支漏掉了移除成员按钮（仅在无部门树兜底分支存在）与普通成员的 `addSubordinate` 操作；`TeamsPanel` 调用 `clearAgentData` 丢弃了返回值，硬编码提示 `histories: 0`。 | 补齐部门树成员操作与头像编辑；复用泛化后的 `useSettingsTeamMutations.ts` 读取真实 `result.deleted.histories`。 |
| **B-05** | 手机 | `src/mobile/MobileApp.vue`<br>`src/composables/useTeamOrgTree.ts:420,536,552,630`<br>`src/api/client.ts:148-165` | **全局 API 错误 Toast 与共享模块成功 Toast 在手机端完全静默丢失**：`client.ts` 将接口报错推入 `appUiState.globalRequestErrors`，`useTeamOrgTree` 调用 `showGlobalSuccessToast`，但该浮层仅在 PC `App.vue` 渲染，`MobileApp.vue` 未挂载。 | 抽离跨端 `<GlobalToastOverlay />` 同时挂载到 `App.vue` 与 `MobileApp.vue`，并提供统一的 `useAppNotify()`。 |
| **B-06** | 手机 | `src/components/chat/ChatImagePreviewStrip.vue:85` | **手机端点击待发送图片缩略图弹出 PC 版灯箱**：共享组件 `ChatImagePreviewStrip` 硬编码挂载了桌面端 `ImageLightbox`（28px 小关闭按钮、桌面左右翻页箭头、Tauri 顶栏 40px 偏移、无手势下滑关闭）。 | 将 `ImageLightbox.vue` 与 `MobileImagePreview.vue` 合并为响应式单组件后自动解决。 |
| **B-07** | 手机 | `src/mobile/pages/MobileChatPage.vue:388-401`<br>`src/mobile/composables/useMobileRuntime.ts`<br>`src/mobile/composables/useMobileAuth.ts:79` | **观察模式/停用团队未禁言、WS 断线重连后不重拉状态、前端调试日志桥未激活**：`MobileChatPage` 未向 `MobileChatComposer` 传 `:notice`（纯 Agent 房间仍可发消息）；手机端未监听 `connectionState` 重连刷新；`useMobileAuth` 调 `getSystemStatus()` 丢弃了 `frontend_debug` 与主题预设字段。 | 接入共享 `useRoomChatController` 与 `useSystemStatusBootstrap`。 |
| **B-08** | 手机 | `src/mobile/pages/MobileSettingsPage.vue:155-175`<br>`src/mobile/components/settings/panels/ModelsPanel.vue:425-441, 636`<br>`src/mobile/components/settings/panels/SkillsPanel.vue:96-98` | **设置子面板返回栈与展示缺陷**：`ModelForm` / `ProviderForm` 的内部 `subView` 及 `ResourcesPanel` / `MaintenancePanel` 未接入顶栏 `handleBack()`，点左上角返回会直接退出整页并丢失草稿；`ModelsPanel:636` 直接渲染对象 `{{ testResult.detail }}` 输出裸 JSON；`SkillsPanel:96` 出现上下双返回按钮。 | 统一设置子面板 `handleBack()` 协议，移除 `SkillsPanel` 内部多余 `MobileBackButton`，修复 `detail.duration_ms` 展示。 |
| **B-09** | 手机 | `src/mobile/components/MobileNewRoomSheet.vue:36-37`<br>`src/mobile/pages/MobileRoomListPage.vue:122` | **新建群聊候选人过滤与校验不一致**：手机端把操作者（`id = -1`）过滤掉了，却**未过滤已离职成员（`employ_status === 'OFF_BOARD'`）**，且允许仅选 1 人创建（PC 端要求至少 2 名成员并排除 `OFF_BOARD`）。 | 抽离跨端 `useCreateRoomForm` 统一候选人过滤与校验规则。 |
| **B-10** | PC | `src/components/console/CreateRoomDialog.vue:220`<br>`src/components/console/RoomSettingsDialog.vue:108`<br>`src/components/settings/ResourceUploadDialog.vue:46`<br>`src/components/agent/AgentActivityDialogShell.vue:106` | **PC 端模板语法残留与参数错位**：`CreateRoomDialog` 与 `RoomSettingsDialog` 存在笔误 `@close="() => requestClose()"> requestClose()">`，在弹窗内渲染出裸文本 `requestClose()">`；`ResourceUploadDialog` 超大文件提示将文件大小 `issue.detail` 误传给文件名 `name`；`AgentActivityDialogShell` 在属性/容器 Tab 下误显示任务计数角标。 | 清理残留裸文本，修正 i18n 插值参数与 Tab 条件分支。 |
| **B-11** | PC | `src/App.vue:359-363` | **未鉴权时抢先启动 WS 与团队请求触发 401 风暴**：`checkSystemStatus()` 发现需弹 `TokenDialog` 时，仍无条件执行 `startRealtimeClient()` 与 `loadTeams()`（手机端 `useMobileAuth` 已做前置闸门拦截）。 | 统一复用 `useAuthSession` 的前置鉴权闸门逻辑。 |

### 2.2 已确认的无引用死代码 / 冗余分支

1. `src/components/settings/GeneralSettingsSection.vue`（216 行）与 `src/components/settings/RuntimeSettingsSection.vue`（95 行）：全仓零引用。
2. `src/pages/SettingsPage.vue:32, 93-101`：`agents` ref 与 `onMounted` 中的 `getAgents()` 请求结果从未被模板或任何子组件消费。
3. `src/composables/useConsoleMessageScroll.ts`（64 行）：仅做无状态透传包装，可随贴底滚动收敛一并移除。
4. `src/components/settings/RolesSettingsSection.vue:35-43`（未调用的 `buildSoulPreview`）、`RoleTemplateEditorDialog.vue:37, 431-480`（废弃的 `advancedOpen` 与 50 行死样式）。
5. `src/mobile/components/settings/panels/McpServersPanel.vue:150-182, 584-612`（未调用的 `maskValue` / `maskedCredentials` / `fullCredentials` 与死样式）、`MaintenancePanel.vue:125-128, 208-214`（未调用的 `onTeamChange`）、`TeamsPanel.vue:135`（恒为 `false` 的 `listFailed` 死赋值）。
6. `src/mobile/components/chat/MobileChatComposer.vue:282-330, 514-622`：全仓所有业务调用点（`MobileChatPage`、`MobileAgentActivityPanel`）均固定传 `chrome="wechat"`，旧版 `plain` 皮肤分支（约 160 行模板+样式）仅在旧单测默认参数下命中。

---

## 三、现存问题清单（二）：PC 端与手机端重复 / 冗余 / 可合并项

### 3.1 可直接合并为**同一共享 Vue 组件**（共 8 组）

| 序号 | 目标共享组件 | 待合并的 PC 组件 | 待合并的手机组件 | 合并要点 |
|---|---|---|---|---|
| **M-01** | `src/components/chat/ImageLightbox.vue` | `ImageLightbox.vue` (232行) | `mobile/components/chat/MobileImagePreview.vue` (290行) | 统一 Props (`images`, `startIndex`) 与 `@close`；同时支持键盘左右键/Esc、桌面翻页按钮（`@media (hover: none)` 隐藏）、触屏左右滑动切图与下拉关闭、44px 触控热区及安全区内边距。 |
| **M-02** | `src/components/agent/AgentMemoryPanel.vue` | `AgentMemoryPanel.vue` (503行) | `mobile/components/agent/MobileAgentMemoryPanel.vue` (298行) | 两端 DOM 结构与交互完全一致（筛选胶囊 + 星标额度 + 可展开记忆卡片 + WS 实时刷新），通过 `compact?: boolean` 或容器宽度微调内边距即可删除手机端副本。 |
| **M-03** | `src/components/agent/AgentContainerPanel.vue` | `AgentContainerPanel.vue` (190行) | `mobile/components/agent/MobileAgentContainerPanel.vue` (113行) | 只读执行环境与容器列表；宽容器渲染表格、窄容器（`@container` 或 `compact`）渲染卡片列表。 |
| **M-04** | `src/components/agent/AgentActivityPanel.vue` | `AgentActivityPanel.vue` (461行) | `mobile/components/agent/MobileAgentActivityPanel.vue` (344行) | 活动流分页合并、`AgentActivityItem` 列表、新活动吸底提示、`PendingMessageDock` 完全同构；督导输入区改为具名插槽 `#composer`，PC 与手机各自塞入对应输入器。 |
| **M-05** | `src/components/agent/AgentContextCapacityMeter.vue` | `AgentContextCapacityMeter.vue` (250行) | `MobileAgentCardPage.vue` 内联实现 (约170行) | 为现有 `AgentContextCapacityMeter` 增加 `variant?: 'default' \| 'mobile'`（移动端展示内联数值标签、不依赖鼠标 Hover Tooltip），移除 `MobileAgentCardPage` 重复的阈值算法与样式。 |
| **M-06** | `src/components/chat/ChatWorkingIndicator.vue` | `MessageStream.vue:495-519` 内联块 | `MobileChatPage.vue:368-386` 内联块 | 抽离头像 + `{name} 正在处理` + 三点脉冲动画 + 点击打开 Agent 详情事件，支持底部停靠与普通流式两种修饰符。 |
| **M-07** | `src/components/agent/AgentTaskEventTimeline.vue` | `AgentTaskEventTimeline.vue` (498行) | `MobileTaskDetailPanel.vue` 内联时间线 + `taskView.ts` | 共享任务事件归一化展示与 Markdown 内容渲染，仅在外层区分 PC 详情 Modal 与手机详情面板。 |
| **M-08** | `src/components/layout/GlobalToastOverlay.vue` | `App.vue:431-488, 632-852` 内联层 | `MobileApp.vue`（缺失）+ `SettingsToast.vue` (63行) | 统一渲染 `globalRequestErrors`（含倒计时关闭）与 `globalSuccessToasts`，窄屏自动改为顶部/底部居中避让安全区。 |

### 3.2 保留双端外壳、合并为**跨端无头 Composable / 工具模块**（共 14 组）

| 序号 | 拟抽取模块（`src/composables/` 或 `src/utils/`） | 覆盖的 PC 侧文件 | 覆盖的手机侧文件 | 收拢的核心职责 |
|---|---|---|---|---|
| **C-01** | `useAuthSession.ts` + `useSystemStatusBootstrap.ts` | `App.vue`, `TokenDialog.vue` | `MobileApp.vue`, `useMobileAuth.ts`, `MobileSettingsPage.vue` | `/system/status.json` 权威字段一次性同步（`auth_enabled`、`initialized`、`frontend_debug`、`schedule_state`、`version`、主题预设）、401 与断网区分、WS 启动前置鉴权闸门。 |
| **C-02** | `useThemeManager.ts` | `App.vue`, `AppearanceSettingsSection.vue` | `useMobileTheme.ts`, `MobileSettingsPage.vue`, `themeColor.ts` | 统一三态模式（`light` / `dark` / `system`）+ 浅/深色预设（`data-theme-preset`）+ `<meta name="theme-color">` + 桌面端 Windows 标题栏同步 + 后端预设持久化。 |
| **C-03** | `useRoomListFilter.ts` + `utils/roomDisplay.ts` | `ConsoleSidebarPanel.vue`, `ConsoleRoomListPanel.vue`, `RoomListSection.vue` | `MobileRoomListPage.vue`, `MobileRoomRow.vue`, `roomPreviewSanitizer.ts` | `roomDisplayName()`、`cleanRoomPreview()`（PC 同步受益）、`console-show-agent-chats` 开关过滤、关键词双字段搜索、私聊目标 Agent 与在线/异常状态灯派生、置顶排序操作。 |
| **C-04** | `useCreateRoomForm.ts` | `CreateRoomDialog.vue` | `MobileNewRoomSheet.vue`, `MobileRoomListPage.vue` | 候选成员过滤（含操作者、排除 `system` 与 `OFF_BOARD`）、群名长度与最少人数校验、创建后刷新列表并跳转。 |
| **C-05** | `useRoomChatController.ts` | `ConsoleChatPanel.vue`, `ChatPanel.vue` | `MobileChatPage.vue` | 成员档案与稳定头像名解析、`workingAgent` 三条件判定、`canOperatorCompose`（观察模式/团队停用禁言提示）、读游标待处理队列与 `escalateMessageToImmediate`、图片上传与保留草稿重发、WS 重连消息补拉。 |
| **C-06** | `useAgentDetailController.ts` + `useAgentPropertiesForm.ts` | `AgentActivityDialog.vue`, `AgentPropertiesPanel.vue` | `MobileAgentCardPage.vue`, `MobileAgentPropertiesPanel.vue` | Agent 详情拉取、停止/恢复控制、督导消息提交；属性面板的模型/头像/工具/技能 `auto \| manual` 脏对比与保存回滚。 |
| **C-07** | `useTaskListState.ts` | `ConsoleTaskTreePanel.vue`, `AgentTaskPanel.vue` | `MobileTasksPage.vue` | 任务加载、在办/已结束分组与时间排序、WS `task_event_appended` 实时增量更新与接力易主重拉、直接从 `useTeamAgents` 解析负责人显示名（消除 `AgentTaskPanel` 重复 HTTP 拉成员）。 |
| **C-08** | `useTokenUsageStats.ts` | `TokenUsageSettingsSection.vue` | `TokenUsagePanel.vue` | 时间范围预设与自定义区间校验、请求竞态锁、`fillMissingDays`、一致性校验、峰值/谷值计算、维度下钻筛选（预计净减 ~430 行）。 |
| **C-09** | `useResourcesList.ts` + `useResourceUpload.ts` + `useResourcePreview.ts` | `ResourcesSettingsSection.vue`, `ResourceUploadDialog.vue`, `ResourcePreviewModal.vue` | `ResourcesPanel.vue` | 四维筛选与分页、删除与复制 ID；文件去重校验与顺序上传进度；鉴权 Blob 拉取、`ObjectURL` 释放、512KB 文本切片与 WebKit 安全下载。 |
| **C-10** | `useLlmConfigState.ts` + `useModelFormState.ts` + `useProviderFormState.ts` | `ModelsSettingsSection.vue`, `ModelEditorDialog.vue`, `ProviderEditorDialog.vue`, `ModelTestDialog.vue`, `ContextConfigSection.vue` | `ModelsPanel.vue`, `ModelForm.vue`, `ProviderForm.vue` | LLM 配置快照脏检查、服务商/模型增删改（保留未暴露字段）、孤儿默认槽位检测、`extraParamsConfig` 模板双向映射、URL 协议唯一下拉校验、连通性测试。 |
| **C-11** | 泛化 `useSettingsTeamDetailState.ts` & `useSettingsTeamMutations.ts` | `TeamsSettingsSection.vue`, `TeamCreateSection.vue` | `TeamsPanel.vue` | 解耦硬编码的 `router` 与 PC Toast（改为注入 `notify` 与可选导航钩子），让手机端 `TeamsPanel` 直接复用团队信息草稿、创建、启停、删除与数据清理逻辑。 |
| **C-12** | `useThirdPartyServicesAdmin.ts` + `useMcpServersAdmin.ts` + `utils/mcpMask.ts` | `ThirdPartyServicesSection.vue`, `McpServersSection.vue`, `McpServerEditorDialog.vue`, `McpCredentialSection.vue` | `ThirdPartyPanel.vue`, `McpServersPanel.vue` | 三方搜索服务表单快照、开关前置 Key 校验与搜索测试；MCP 服务类型/协议联动（切非 `stdio` 自动清空 `env`）与统一凭证脱敏 `maskValue()`。 |
| **C-13** | `useRoleTemplatesAdmin.ts` + `useSkillsCatalog.ts` | `RolesSettingsSection.vue`, `RoleTemplateEditorDialog.vue`, `SkillsSettingsSection.vue` | `RolesPanel.vue`, `SkillsPanel.vue` | 系统角色只读守卫、角色详情加载与增删改脏检查；技能列表加载、失败重试与详情 Tab 状态。 |
| **C-14** | `useSystemMaintenance.ts` + `useUpdateSettings.ts` | `SystemMaintenanceSection.vue`, `AdvancedSettingsSection.vue` | `MaintenancePanel.vue`, `AdvancedPanel.vue` | 数据库备份、团队预设 JSON 导出文件命名与下载；自动检查更新开关与手动检查更新状态同步。 |

### 3.3 双端各自内部的同质化基础 UI 组件收口

1. **PC 端 `HeadersConfigSection.vue` (300行) + `McpCredentialSection.vue` (293行)** → 合并为 **`src/components/settings/KeyValueMapEditorModal.vue`**（支持可选敏感 Key 掩码策略，立省 ~430 行）。
2. **PC 端 `ToggleSwitch.vue` (196行) + `LabeledSwitch.vue` (122行)** → 统一收敛至 **`ToggleSwitch.vue`**（补齐标准 `role="switch"` 与 `v-model` 支持）。
3. **手机端 `SettingsCheckPicker.vue` (130行) + `SettingsOptionGroup.vue` (118行) + 6 处面板内手写 `.mx-picker-row` 单选列表** → 统一收敛至 **`SettingsCheckPicker.vue`**（支持平铺/分组、描述副标题、`role="radiogroup"`），并新增多选姊妹组件 **`SettingsMultiCheckPicker.vue`**（供 Agent 工具/技能多选等复用）。
4. **手机端 7 个设置面板中 12+ 处手写 `<div class="mx-confirm">`** → 抽为 **`src/mobile/components/settings/MobileInlineConfirm.vue`**。

---

## 四、现存问题清单（三）：页面与巨石容器中未组件化的复杂逻辑

### 4.1 PC 端页面与大型容器拆分清单

| 宿主文件（当前行数） | 未组件化的内联复杂模块（行号区间） | 建议抽离的目标 Vue 组件及职责边界 |
|---|---|---|
| **`src/App.vue`** (853行) | 双 Teleport 全局错误倒计时 Toast + 成功 Toast 浮层（Script `133-153`, Template `431-488`, Style `632-852`） | **`components/layout/GlobalToastOverlay.vue`**（跨端复用，Props: `errorToasts`, `successToasts`；Emits: `dismissError`） |
| **`src/pages/ConsolePage.vue`** (785行) | 窄屏顶部切换条 + Teleport 底部 Rooms/Agents 双 Tab 抽屉及 ~250 行响应式样式（Script `108-146`, Template `307-345, 377-435`, Style `545-784`） | **`components/console/ConsoleMobileBar.vue`** + **`components/console/ConsoleMobileSheet.vue`** + `useMediaQuery.ts` |
| **`src/components/console/RoomListSection.vue`** (1,071行) | ① 自绘悬浮可拖拽滚动条引擎（`53-146, 462-476, 495-547`）<br>② 单行房间卡片与 Hover 展开式三联图钉簇（`258-456, 549-1025`） | ① **`components/ui/OverlayScrollArea.vue`**（通用悬浮滚动容器）<br>② **`components/console/RoomListItem.vue`** + **`components/console/RoomPinCluster.vue`** |
| **`src/components/agent/AgentActivityDialog.vue`** (931行) | ① `#supervise` 插槽内 300+ 行富文本+图片粘贴/拖放/重试输入器（`224-351, 519-587, 773-925`）<br>② `#left` 插槽内档案状态控制与错误栈截断复制栏（`71-109, 173-218, 417-481, 592-771`） | ① **`components/agent/AgentSuperviseComposer.vue`**<br>② **`components/agent/AgentProfileControlSidebar.vue`** |
| **`src/components/chat/MessageStream.vue`** (853行) | 单条消息气泡行（系统消息/左右气泡/15色名字哈希/读游标三态标签/图片网格，`82-158, 427-493, 577-754`）+ 底部处理中指示条 | **`components/chat/ChatMessageItem.vue`**（对标手机端已拆出的单条消息粒度）+ 共享 **`ChatWorkingIndicator.vue`** |
| **`src/components/settings/tokenUsage/TokenUsageSettingsSection.vue`** (933行) | 时间范围预设与日期校验工具栏（`314-352`）、四格汇总指标卡（`354-385`）、多维排行进度列表（`406-508`） | **`TokenUsageFilterToolbar.vue`** + **`TokenUsageSummaryCards.vue`** + **`TokenUsageRankingList.vue`** |
| **`src/components/settings/ThirdPartyServicesSection.vue`** (899行) | 服务列表、详情配置表单、搜索连通性测试遮罩弹窗（`365-423` + ~180 行 CSS）三合一 | **`ThirdPartyServiceDetailForm.vue`** + **`ThirdPartyServiceTestDialog.vue`**（内部改用标准 `ModalDialog.vue`） |
| **`src/components/team/MemberEditorDialog.vue`** (812行) | ① 底部角色模板横向搜索与卡片选择器（`272-313, 667-792`）<br>② 独立拉取并即时热保存的头像编辑区（`77-134, 222-235`） | ① **`components/team/RoleTemplatePickerPanel.vue`**<br>② **`components/agent/AgentImmediateAvatarSection.vue`** |
| **`src/components/layout/QuickInitModal.vue`** (628行) | 密码显隐输入框（`248-264`）、可折叠高级卡片（`304-323`，与 `ModelEditorDialog` 等重复 3 处）、LLM 测试结果条（`326-344`） | **`components/ui/PasswordInput.vue`** + **`components/ui/CollapsibleCard.vue`** + **`components/settings/LlmTestResultBar.vue`** |
| **`src/components/layout/TopBarUtilityGroup.vue`** (548行) & **`TopBarStatusGroup.vue`** (494行) | 多根 Fragment 内混合了语言下拉菜单（含全局点击关闭）、日夜滑块开关、调度状态恢复气泡、连接重连 SVG 进度与活跃 Agent 名单气泡 | **`LanguageSwitcherDropdown.vue`** + **`ThemeSwitchPill.vue`** + **`ScheduleStatusPill.vue`** + **`ConnectionMetricPill.vue`** |
| **`src/components/settings/ClearDataChoiceDialog.vue`** (538行) & **`CreateRoomDialog.vue`** (534行) | `ClearDataChoiceDialog` 内联 4 步向导子视图；`CreateRoomDialog` 内联多选成员网格（`239-276, 384-519`） | **`TeamMemberSelectList.vue`** + **`DangerConfirmStep.vue`**；**`RoomMemberPickerGrid.vue`** |
| **`src/components/settings/TeamsSettingsSection.vue`** (672行) & **`AppearanceSettingsSection.vue`** (370行) | `TeamsSettingsSection` 内「启用团队」与「停用团队」逐字复制了两次 45 行团队卡片模板（`276-364`）；`AppearanceSettingsSection` 浅色/深色复制了两次 50 行色卡模板（`112-222`） | **`components/settings/TeamSummaryCard.vue`**；**`components/settings/ThemePresetSwatchGrid.vue`** |

### 4.2 手机端页面与巨石面板拆分清单

| 宿主文件（当前行数） | 未组件化的内联复杂模块（行号区间） | 建议抽离的目标 Vue 组件及职责边界 |
|---|---|---|
| **`src/mobile/pages/MobileSettingsPage.vue`** (786行) | 15 态面板栈 + 6 个具名 ref 返回拦截链（`78-175`），内联了主题+配色预设面板（`234-334, 506-535`）、语言面板（`203-233`）、团队切换面板（`335-360`）、账号脱敏面板（`396-434`）及 153 行首页菜单（`616-768`） | **`panels/AppearancePanel.vue`** + **`panels/LanguagePanel.vue`** + **`panels/AccountPanel.vue`** + **`SettingsRootMenu.vue`**，顶层改用单一动态 `:is` + 统一 `expose({ handleBack })` 协议 |
| **`src/mobile/components/settings/panels/ModelsPanel.vue`** (1,061行) | 8 态 `View` 状态机中 6 个子页面全部内联：默认槽位选择（`531-574`）、上下文配置（`577-596`）、连通性测试（`599-641`）、类型选择（`644-669`）、服务商详情（`672-796`）、主概览（`799-889`） | **`models/MobileSlotPickerView.vue`** + **`models/MobileContextConfigView.vue`** + **`models/MobileProviderDetailView.vue`** + **`models/MobileProviderTestView.vue`**（类型选择直接复用 `SettingsCheckPicker`） |
| **`src/mobile/components/settings/panels/ResourcesPanel.vue`** (1,059行) | 四维筛选与选择器子视图（`520-660`）、多文件上传队列与失败明细（`735-833`）、手写资源预览底抽屉（`836-902`）全部塞在单文件 | **`resources/MobileResourceFilters.vue`** + **`resources/MobileResourceUploadSection.vue`** + **`resources/MobileResourcePreviewSheet.vue`**（复用 `MobileBottomSheet`） |
| **`src/mobile/components/settings/panels/teams/TeamOrgTree.vue`** (859行) | 单文件内联部门编辑、成员编辑、角色选择、上级选择、部门下钻、根组织列表 6 套视图 | **`MobileMemberEditorView.vue`** + **`MobileDepartmentDetailView.vue`** + **`MobileOrgRootListView.vue`** |
| **`src/mobile/pages/MobileChatPage.vue`** (589行) | 顶栏发言人头像推断与标题栏（`90-115, 316-349`）、处理中状态条（`368-386, 439-518`）、房间成员列表 `MobileBottomSheet`（`403-421`） | **`chat/MobileChatHeader.vue`** + 共享 **`ChatWorkingIndicator.vue`** + **`chat/MobileRoomMembersSheet.vue`** |
| **`src/mobile/pages/MobileTasksPage.vue`** (518行) | 顶部横向筛选胶囊栏（`293-310, 421-460`）+「在办分组」与「已结束分组」两套完全重复的分批列表模板（`331-385`） | **`tasks/MobileTaskFilterBar.vue`** + **`tasks/MobileTaskGroupSection.vue`** |
| **`src/mobile/pages/MobileAgentCardPage.vue`** (425行) | 页面头部内联了 Agent 状态卡与整套上下文容量水位条计算及 116 行样式（`57-115, 164-211, 260-375`） | **`agent/MobileAgentCardHeader.vue`**（内部直接复用共享 `AgentContextCapacityMeter.vue`） |
| **`src/mobile/components/agent/MobileAgentPropertiesPanel.vue`** (534行) | 7 态 `subview` 中重复手写两套多选打勾列表（工具 `295-317`、技能 `320-344`）及内联头像网格选择器（`347-376`） | **`settings/SettingsMultiCheckPicker.vue`** + **`settings/MobileAvatarPicker.vue`** |
| **`src/mobile/components/MobileTopBar.vue`** (500行) & **`MobileChatComposer.vue`** (622行) | `MobileTopBar` 内联搜索展开栏、团队下拉菜单、活跃 Agent 名单气泡；`MobileChatComposer` 内联 `@提及` 候选芯片条与冗余 `plain` 皮肤分支 | **`MobileTeamPickerMenu.vue`** + **`MobileActiveAgentsPopover.vue`**；**`MobileMentionChipStrip.vue`**（并清理无业务引用的 `plain` 分支） |

---

## 五、分阶段实施步骤（Roadmap & Execution Steps）

为控制单次改动半径、保证每一步测试与构建全绿，按 **「先止血修 Bug 与搭底座 → 再合并基础组件与同构面板 → 接着抽跨端业务 Composable → 最后拆解千行巨石页面」** 分为 5 个阶段推进。

> **每个阶段完成后的统一门禁验证**：
> 1. `cd frontend && npm run test:run`（Vitest 全量单测通过，新增/合并模块同步补齐或迁移测试）
> 2. `cd frontend && npm run build`（`vue-tsc --noEmit && vite build` 类型零报错，且确认 `dist/mobile.html` 未被引入 PC 专属 `style.css` chunk）

---

### Phase 0：高优 Bug 止血、死代码清理与跨端通知底座（预计 1～2 个 PR）

1. **Step 0.1 — 清理死代码与模板语法笔误**：
   - 修复 `CreateRoomDialog.vue:220` 与 `RoomSettingsDialog.vue:108` 的 `requestClose()">` 残留文本；修复 `ResourceUploadDialog.vue:46` 文件名插值错位与重试未清零 `failures`；修复 `AgentActivityDialogShell.vue:106` Tab 角标条件。
   - 删除零引用的 `GeneralSettingsSection.vue`、`RuntimeSettingsSection.vue`、`useConsoleMessageScroll.ts`、`SettingsPage.vue` 中无用的 `getAgents()` 调用及各面板未调用的死函数。
2. **Step 0.2 — 修复手机端高感知线上 Bug**：
   - 新增 `src/utils/roomDisplay.ts`（`roomDisplayName` + `cleanRoomPreview`），修复手机端 3 处 `room.i18n` 误读 `'room_name'`（**B-01**），同时让 PC `RoomListSection` 接入 `cleanRoomPreview`。
   - 修复 `messageRows.ts` 改用 `parseBackendDateTime`（**B-02**）。
   - 修复 `TokenUsagePanel.vue` 的 `#ID` 标签、`skippedRows` 与维度筛选重置问题（**B-03**）。
   - 修复 `TeamOrgTree.vue` 部门树模式下缺失移除成员与添加下属操作，以及 `TeamsPanel.vue` 个人数据清理计数为 0 的问题（**B-04**）。
   - 修复 `ModelsPanel` 测试结果 `detail` 渲染、`SkillsPanel` 双返回键，以及 `ModelForm` / `ProviderForm` / `ResourcesPanel` / `MaintenancePanel` 的 `handleBack()` 返回栈接入（**B-08**）。
3. **Step 0.3 — 抽离跨端全局通知层 `<GlobalToastOverlay />` 与 `useAppNotify()`**：
   - 从 `App.vue` 抽离 `GlobalToastOverlay.vue` 并同时挂载到 `App.vue` 与 `MobileApp.vue`（**B-05**、**M-08**），让 `api/client.ts` 错误提示与共享 Composable 成功提示在双端一致可见。

---

### Phase 1：基础 UI 原语收口与跨端同构组件合并（预计 2 个 PR）

1. **Step 1.1 — 双端内部基础 UI 去重**：
   - PC 端合并 `HeadersConfigSection.vue` 与 `McpCredentialSection.vue` 为 `KeyValueMapEditorModal.vue`；合并 `LabeledSwitch.vue` 入 `ToggleSwitch.vue`；抽离 `PasswordInput.vue` 与 `CollapsibleCard.vue`。
   - 手机端合并 `SettingsOptionGroup.vue` 及各面板手写 `.mx-picker-row` 入 `SettingsCheckPicker.vue`；新建 `SettingsMultiCheckPicker.vue`、`MobileAvatarPicker.vue`、`MobileInlineConfirm.vue`。
2. **Step 1.2 — 合并跨端同构业务组件（M-01 ～ M-07）**：
   - 合并 `ImageLightbox.vue` + `MobileImagePreview.vue`（同时修复 **B-06** `ChatImagePreviewStrip` 移动端预览问题）。
   - 合并 `AgentMemoryPanel.vue`、`AgentContainerPanel.vue`、`AgentActivityPanel.vue`（`#composer` 插槽化），删除 `src/mobile/components/agent/` 下对应的重复面板文件。
   - 升级 `AgentContextCapacityMeter.vue` 支持移动端紧凑态并在 `MobileAgentCardPage.vue` 中复用；抽离共享 `ChatWorkingIndicator.vue`；统一任务时间线渲染逻辑。

---

### Phase 2：启动/聊天/房间/任务领域跨端 Composable 抽取（预计 2 个 PR）

1. **Step 2.1 — 应用启动、鉴权与主题同源化（C-01, C-02）**：
   - 抽取 `useSystemStatusBootstrap.ts`、`useAuthSession.ts`（修复 PC **B-11** 未登录 401 风暴与手机端 `frontend_debug` 丢失）、`useThemeManager.ts`（打通三态跟随系统 + 双端配色预设同步）。
2. **Step 2.2 — 房间列表、创建房间与聊天会话控制器（C-03, C-04, C-05）**：
   - 抽取 `useRoomListFilter.ts`、`useCreateRoomForm.ts`（修复手机端 **B-09** 漏过滤离职成员问题）。
   - 抽取 `useRoomChatController.ts` 接入 `ConsoleChatPanel` / `ChatPanel` 与 `MobileChatPage`（自动补齐手机端观察模式/停用团队禁言提示、WS 重连自动补拉消息，并可在手机端聊天输入栏上方挂载 `PendingMessageDock` 支持排队消息「立即引导」）。
   - 收敛 `MessageStream.vue` 与 `MobileMessageList.vue` 的贴底滚动逻辑至 `useStickToBottom.ts`。
3. **Step 2.3 — Agent 详情/属性与任务状态机（C-06, C-07）**：
   - 抽取 `useAgentDetailController.ts`、`useAgentPropertiesForm.ts`、`useTaskListState.ts`。

---

### Phase 3：设置全分区跨端无头 Composable 抽取（预计 2～3 个 PR）

按重复代码体积从大到小依次下沉到 `src/composables/settings/`：
1. **Step 3.1 — Token 用量与资源管理（C-08, C-09）**：
   - 落地 `useTokenUsageStats.ts`，双端 `TokenUsageSettingsSection` 与 `TokenUsagePanel` 仅保留各自视图模板。
   - 落地 `useResourcesList.ts`、`useResourceUpload.ts`、`useResourcePreview.ts`（统一团队选择作用域，避免在资源页筛选团队意外篡改全局 `preferredTeamId`）。
2. **Step 3.2 — 大模型服务管理（C-10）**：
   - 落地 `useLlmConfigState.ts`、`useModelFormState.ts`、`useProviderFormState.ts`；将纯 TS 的 `extraParamsConfig/templates` 接入手机端 `ModelForm.vue`，并统一上下文配置重置为 `null`（自动）的语义与 URL 协议防重校验。
3. **Step 3.3 — 团队、三方服务、MCP、角色、技能、维护与高级设置（C-11 ～ C-14）**：
   - 泛化 `useSettingsTeamDetailState.ts`、`useSettingsTeamMutations.ts` 并改造 `useTeamOrgTree.ts` 通过 `useAppNotify()` 发通知。
   - 落地 `useThirdPartyServicesAdmin.ts`、`useMcpServersAdmin.ts`（含 `mcpMask.ts`，修复切非 `stdio` 残留 `env` 问题）、`useRoleTemplatesAdmin.ts`、`useSkillsCatalog.ts`、`useSystemMaintenance.ts`、`useUpdateSettings.ts`。

---

### Phase 4：PC 端与手机端巨石页面/容器组件化拆分（预计 2～3 个 PR）

在 Phase 2 / Phase 3 已大幅剥离 `<script>` 业务逻辑的基础上，对剩余超长模板与内联样式做干净的子组件拆分（目标：**单个 SFC 原则上不超过 450 行**）：

1. **Step 4.1 — 手机端巨石拆分**：
   - `MobileSettingsPage.vue` (786行) → 拆出 `AppearancePanel` / `LanguagePanel` / `AccountPanel` / `SettingsRootMenu` + 动态面板栈。
   - `ModelsPanel.vue` (1,061行) → 拆出 `MobileSlotPickerView` / `MobileContextConfigView` / `MobileProviderDetailView` / `MobileProviderTestView`。
   - `ResourcesPanel.vue` (1,059行) → 拆出 `MobileResourceFilters` / `MobileResourceUploadSection` / `MobileResourcePreviewSheet`。
   - `TeamOrgTree.vue` (859行) → 拆出 `MobileMemberEditorView` / `MobileDepartmentDetailView` / `MobileOrgRootListView`。
   - `MobileChatPage.vue` / `MobileTasksPage.vue` / `MobileTopBar.vue` / `MobileChatComposer.vue` 按 4.2 节清单拆出头部、成员抽屉、任务分组区块与顶栏浮层。
2. **Step 4.2 — PC 端巨石拆分**：
   - `RoomListSection.vue` (1,071行) → 拆出 `OverlayScrollArea.vue`、`RoomListItem.vue`、`RoomPinCluster.vue`。
   - `AgentActivityDialog.vue` (931行) → 拆出 `AgentSuperviseComposer.vue`、`AgentProfileControlSidebar.vue`。
   - `MessageStream.vue` (853行) → 拆出 PC 版 `ChatMessageItem.vue`。
   - `TokenUsageSettingsSection.vue` (933行) & `ThirdPartyServicesSection.vue` (899行) → 拆出筛选栏、指标卡、排行榜与测试弹窗。
   - `ConsolePage.vue` (785行)、`MemberEditorDialog.vue` (812行)、`TopBarUtilityGroup.vue` / `TopBarStatusGroup.vue`、`ClearDataChoiceDialog.vue`、`CreateRoomDialog.vue`、`TeamsSettingsSection.vue` 按 4.1 节清单完成子组件化。
