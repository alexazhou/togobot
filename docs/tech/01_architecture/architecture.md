# 工程架构文档

---

## 1. 项目概览

本项目（TogoSpace）是一个基于大语言模型（LLM）的**多 Agent 协作平台**，支持多个 AI Agent 在聊天室与任务看板中自主协作完成任务。系统提供 Web 前端、Tauri 桌面端、RESTful + WebSocket 后端与 TUI 终端界面。

### 目录结构（顶层）

```text
TogoSpace/
├── src/                # 后端 Python 源码
├── frontend/           # Web 前端（Vue 3 + TypeScript + Vite）
├── tui/                # 终端 UI（Textual）
├── tauri/              # 桌面外壳（Tauri v2 + PyInstaller sidecar）
├── assets/             # 静态资源（preset 预置模板/团队、图标、构建产物）
├── scripts/            # 启停脚本、测试脚本、构建脚本
├── docs/               # 工程文档与设计文档
├── tests/              # 测试代码（unit / integration / lifecycle / api）
└── dev_storage_root/   # 开发模式运行时数据目录（自动生成，不入库）
```

所有运行时可写目录统一由 `STORAGE_ROOT`（见 `src/appPaths.py`）管理：打包/桌面模式位于 `~/.togospace/`，开发模式位于 `dev_storage_root/`，其下包含 `setting.json`、`data/data.db`、`logs/`、`workspace/`、`resources/`、`.run/` 等。

---

## 2. 技术栈

| 层次 | 技术 |
|---|---|
| 后端框架 | Python 3.11+ + Tornado（asyncio 驱动） |
| LLM 调用 | LiteLLM 统一封装（支持 OpenAI / Anthropic 协议及多家主流提供商） |
| ORM / 数据库 | Peewee + peewee-async + SQLite（`STORAGE_ROOT/data/data.db`，WAL 模式） |
| Web 前端 | Vue 3 + TypeScript + Vite（含 PC 与移动端视图） |
| 桌面端 | Tauri v2 + PyInstaller 后端 sidecar |
| TUI | Textual |
| 配置校验 | Pydantic v2（`AppConfig / SettingConfig / LlmProviderConfig / LlmModelConfig` 等） |

---

## 3. 后端源码结构（`src/`）

```text
src/
├── backend_main.py         # 后端启动入口（数据库迁移 + 4 阶段启动）
├── desktopEntry.py         # Tauri 桌面 sidecar 入口
├── appPaths.py             # 运行时路径与 STORAGE_ROOT 配置
├── route.py                # Tornado HTTP/WS 路由与 SPA 静态托管
├── constants.py            # 全局枚举与常量定义
├── db.py                   # SQLite Schema 迁移与连接工具
├── exception.py            # 自定义异常（TogoException 等）
├── toolResult.py           # 工具返回结果模型
├── version.py              # 版本号
│
├── controller/             # HTTP / WebSocket 接口层（19 个模块）
│   ├── baseController.py         # BaseHandler（鉴权、只读闸门、CORS、序列化）
│   ├── activityController.py     # Agent / Team 活动轨迹
│   ├── agentController.py        # Agent 管理、任务/记忆/容器查询、启停与压缩
│   ├── configController.py       # 前端配置、目录浏览
│   ├── deptController.py         # 部门树查询与更新
│   ├── initController.py         # 快速初始化
│   ├── mcpController.py          # MCP 服务注册管理
│   ├── resourceController.py     # 团队资源上传/下载/删除
│   ├── roleTemplateController.py # 角色模板 CRUD
│   ├── roomController.py         # 房间与消息、已读、插队、撤回、置顶/隐藏
│   ├── settingController.py      # LLM 配置、连通性测试、语言、技能/工具列表
│   ├── statsController.py        # Token 用量统计
│   ├── superviseController.py    # 督导操作
│   ├── systemController.py       # 系统状态、鉴权配置、更新检查、调度恢复、备份
│   ├── taskController.py         # 协作任务 CRUD、事件流、流转动作、目录移动
│   ├── taskFolderController.py   # 任务目录树管理
│   ├── teamController.py         # 团队 CRUD、启停、导出、清数据
│   ├── thirdPartyController.py   # 三方搜索服务配置与测试
│   └── wsController.py           # WebSocket 实时事件推送
│
├── service/                # 业务逻辑层
│   ├── serviceUtil.py            # 服务生命周期注解（startup / shutdown）
│   ├── messageBus.py             # 发布/订阅事件总线
│   ├── ormService.py             # 异步 ORM 初始化、WAL 模式与事务日志
│   ├── persistenceService.py     # 房间/消息持久化门面
│   ├── scheduleJobService.py     # 调度任务持久化队列状态机
│   ├── schedulerService.py       # 调度闸门与事件编排
│   ├── teamService.py            # 团队配置管理与运行时恢复/重载
│   ├── deptService.py            # 部门树与部门房间管理
│   ├── presetService.py          # 预置模板/团队导入
│   ├── roleTemplateService.py    # 角色模板管理
│   ├── configService.py          # 运行配置读写与热更新
│   ├── agentActivityService.py   # Agent 活动轨迹记录与推送
│   ├── taskService.py            # 协作任务与工作流状态机
│   ├── taskFolderService.py      # 任务目录树管理
│   ├── memoryService.py          # Agent 长期记忆管理与检索
│   ├── resourceService.py        # 团队文件资源与聊天附件管理
│   ├── skillService.py           # Skill 加载与索引
│   ├── mcpRegistryService.py     # MCP 服务注册表管理
│   ├── mcpSessionService.py      # MCP 原生长连接会话管理
│   ├── exportService.py          # 团队预置导出
│   ├── tokenUsageService.py      # Token 用量聚合统计
│   ├── updateService.py          # 版本更新检查
│   │
│   ├── agentService/             # Agent 核心模块
│   │   ├── core.py                 # Agent 生命周期、团队加载与配置覆盖
│   │   ├── agent.py                # Agent 运行时实例（内置 job 消费循环）
│   │   ├── agentTurnRunner.py      # Turn 内部逻辑（推理 + 工具调用编排）
│   │   ├── agentInferEngine.py     # 推理引擎封装与重试
│   │   ├── agentHistoryStore.py    # 对话历史管理
│   │   ├── compact.py              # Token 预算 & 上下文压缩
│   │   ├── promptBuilder.py        # Prompt 构建（结合 templates/）
│   │   ├── toolRegistry.py         # 工具注册与执行
│   │   ├── templates/              # Jinja2 提示词模板
│   │   └── driver/                 # LLM 驱动层（策略模式）
│   │       ├── base.py               # 驱动接口协议（AgentDriverHost）
│   │       ├── factory.py            # 驱动工厂
│   │       ├── nativeDriver.py       # 原生 API 驱动
│   │       ├── tspDriver.py          # TSP 协议驱动
│   │       └── claudeSdkDriver.py    # Claude Agent SDK 驱动
│   │
│   ├── roomService/              # 聊天室管理包
│   │   ├── core.py                 # 房间注册表、生命周期与置顶/隐藏
│   │   ├── chatRoom.py             # ChatRoom 运行时实例
│   │   ├── messageStore.py         # 房间消息存储、读游标与撤回
│   │   └── roomScheduler.py        # 房间轮次推进逻辑
│   │
│   ├── llmService/               # LLM 调用包
│   │   ├── core.py                 # LiteLLM 推理调用与流式/重试管理
│   │   ├── llmErrorClassifier.py   # LLM 错误分类
│   │   └── llmRequestRules.py      # 请求参数护栏规则
│   │
│   ├── funcToolService/          # Function Calling 工具与 Console 子命令系统
│   ├── containerService/         # Docker 容器化 Agent 沙箱管理
│   └── thirdPartyService/        # 三方搜索服务（DeepSeek / Xiaomi MiMo）
│
├── model/
│   ├── dbModel/                  # Peewee ORM 模型（18 张表 + 基类/值对象）
│   └── coreModel/                # 运行时数据模型（agentModel / containerModel / jobModel / memoryModel / serviceStatus 等）
│
├── dal/db/                       # 数据访问层（各 GtXxxManager 模块）
│
└── util/                         # 通用工具（configUtil/、llmApiUtil/、jsonUtil、logUtil、assertUtil、workspaceUtil 等）
```

---

## 4. 启动流程（`backend_main.py`）

启动前先完成单实例 PID 检查、配置加载（`configUtil.load`）与数据库 Schema 迁移（`_run_database_migrations`），随后执行 4 阶段启动流程：

```text
前置 / 数据库迁移
  _run_database_migrations(db_path, workspace_root, callbacks)

阶段 1 / 基础 Service 启动
  messageBus → llmService → funcToolService → ormService
  → persistenceService → agentService → roomService
  → schedulerService → presetService → resourceService → skillService

阶段 2 / 导入预置配置
  presetService.import_from_app_config()（演示只读模式跳过）
  （导入 RoleTemplate / Team / Dept / Room 预设）

阶段 3 / 准备团队运行时恢复
  准备团队运行时环境

阶段 4 / 恢复持久化状态与开启调度
  遍历已启用 Team 执行 teamService.restore_team(...)
  演示只读模式执行 schedulerService.stop_schedule(...)，否则执行 schedulerService.start_schedule()
```

启动完成后，Tornado HTTP Server 监听 `bind_host:bind_port`（默认 `0.0.0.0:8180`；桌面端强制 `127.0.0.1` 并开启 Token 鉴权）。退出时在 `finally` 块中按逆序关闭各 Service。

---

## 5. 核心模块说明

### 5.1 事件总线（`messageBus`）

采用**发布/订阅**模式，所有跨模块通信通过 `MessageBusTopic` 枚举主题解耦，回调在 asyncio 事件循环中异步调度。主要主题包括：

| 分类 | 主题 | 说明 |
|---|---|---|
| 房间与消息 | `ROOM_MSG_ADDED` / `ROOM_MSG_CHANGED` / `ROOM_MSG_REMOVED` | 房间消息新增、状态变化（插队/消费）、控制房撤回 |
| 房间状态 | `ROOM_ADDED` / `ROOM_STATUS_CHANGED` / `ROOM_TURN_SCHEDULED` | 新建房间、房间状态/发言人变更、轮次调度推进 |
| Agent 运行态 | `AGENT_STATUS_CHANGED` / `AGENT_CONTAINER_STATE_CHANGED` / `AGENT_ACTIVITY_CHANGED` / `AGENT_MEMORY_CHANGED` / `AGENT_CONTEXT_USAGE_CHANGED` | 忙闲状态、容器环境、活动轨迹、长期记忆、上下文用量变化 |
| 协作任务 | `TASK_CREATED` / `TASK_CHANGED` / `TASK_EVENT_APPENDED` / `TASK_FOLDER_CHANGED` | 任务创建、状态变更、事件追加、任务目录树变动 |
| 调度与团队 | `SCHEDULE_STATE_CHANGED` / `TEAM_RELOADED` | 调度闸门状态变更、团队热更新完成 |

### 5.2 聊天室（`roomService/`）

- 拆分为 `core.py`、`chatRoom.py`、`messageStore.py`、`roomScheduler.py`
- 维护消息历史、参与者列表、各 Agent 与 Operator 的消息读游标（`agent_read_index`）
- 支持 `PRIVATE`（1v1 Human+Agent）和 `GROUP`（多 Agent 群聊）两种房间类型，以及 `DEPT` / `CONTROL` 等 `RoomTag`
- 房间状态：`INIT → SCHEDULING → IDLE`

### 5.3 Agent Turn 执行（`agentService/`）

每个 `Agent` 实例内置任务消费循环，每次执行 Turn 由 `AgentTurnRunner` 联合 `AgentInferEngine` 驱动：

```text
1. 同步房间新消息 / 任务通知到 Agent 历史
2. 构建 Prompt（system prompt + 星标记忆 + 对话历史）
3. 调用 LLM Driver 推理（支持上下文超限自动压缩与错误分类重试）
4. 解析工具调用 → funcToolService 执行 → 将结果追加历史
5. 重复 3-4（host loop）直至 finish 工具完成或达到上限
6. 将最终回复发送到房间并更新调度状态
```

### 5.4 LLM 驱动层（`agentService/driver/`）

采用**策略模式**，由 `factory.py` 根据 `DriverType` 创建，支持三种驱动：

| 驱动类型 | 说明 |
|---|---|
| `TSP` | TSP 协议驱动（默认，支持宿主机与 Docker 容器沙箱执行） |
| `NATIVE` | 原生 API 驱动 |
| `CLAUDE_SDK` | Claude Agent SDK 驱动 |

### 5.5 上下文压缩（`compact.py`）

当对话历史估算 Token 数接近上下文窗口阈值时自动触发：

- 由 `LlmContextConfig`（`context_window_tokens` / `reserve_output_tokens` / `compact_trigger_ratio` 默认 `0.85` / `compact_summary_max_tokens`）控制，支持模型级覆盖全局配置
- 调用 LLM 对历史生成摘要压缩，保留关键上下文

### 5.6 配置系统（`src/util/configUtil/configTypes.py`）

使用 Pydantic v2 进行配置校验与多版本迁移（当前 `version="v3"`），主要模型层次：

```text
AppConfig
├── setting: SettingConfig
│   ├── llm_providers: List[LlmProviderConfig]  # 服务商列表
│   │   └── models: List[LlmModelConfig]        # 模型列表（protocol / input / context_config 等）
│   ├── default_models: DefaultModelSlots       # primary / lite / vision / advanced 槽位
│   ├── context_config: LlmContextConfig        # 全局上下文与压缩配置
│   ├── availability_config: LlmAvailabilityConfig  # 重试次数配置
│   ├── demo_mode: DemoModeConfig               # 演示只读与脱敏配置
│   ├── auth: AuthConfig                        # Token 鉴权配置
│   ├── third_party_services: ThirdPartyServicesConfig  # 三方搜索服务配置
│   ├── db_path / workspace_root / bind_host / bind_port / max_resource_size_mb ...
├── role_templates_preset: List[RoleTemplatePreset]  # 预置角色模板
└── teams_preset: List[TeamPreset]                   # 预置团队配置
    ├── agents: List[AgentPreset]
    ├── dept_tree: DeptNodePreset                    # 部门树（递归）
    └── preset_rooms: List[TeamRoomPreset]
```

---

## 6. API 路由概览（`src/route.py`）

所有业务接口以 `.json` 结尾（资源内容下载 `/content` 与前端 SPA 静态托管除外），由 `BaseHandler` 统一处理 CORS、演示只读闸门、Token 鉴权与 JSON 序列化：

| 模块 | 代表路径 | 说明 |
|---|---|---|
| 全局与 LLM 配置 | `/config/frontend.json`, `/config/directories.json`, `/config/llm.json`, `/config/provider_types.json`, `/config/llm_test.json`, `/config/language.json`, `/config/skills/list.json`, `/config/tools/list.json`, `/config/third_party_services*.json` | 前端配置、LLM 提供商/模型管理与测试、语言/工具/技能、三方搜索服务 |
| MCP 服务管理 | `/mcp/servers.json`, `/mcp/servers/{save,delete,enable}.json` | MCP 服务列表、新增/覆盖、删除与启停 |
| 系统状态与初始化 | `/system/{status,auth,auth/generate_token,check_update,update_config,schedule/resume,database/backup}.json`, `/config/quick_init.json` | 系统状态、鉴权配置、更新检查、调度恢复、DB 备份、快速初始化 |
| 角色模板 | `/role_templates/{list,create}.json`, `/role_templates/{name}[/modify|/delete].json` | 角色模板 CRUD |
| Agent 与督导 | `/agents/list.json`, `/agents/{id}.json`, `/agents/{id}/{tasks,containers,memories,error_message,resume,stop,compact,clear_data,modify_properties,control_room,supervise}.json`, `/teams/{id}/agents/{save,{name}}.json` | Agent 详情/状态查询、启停/压缩/清理、控制房、督导与批量保存 |
| 协作任务与目录 | `/teams/{id}/tasks.json`, `/teams/{id}/tasks/create.json`, `/tasks/{id}[/events|/comment|/action|/folder].json`, `/teams/{id}/task_folders*.json` | 协作任务 CRUD、事件流、工作流流转动作与任务目录树 |
| 房间与消息 | `/rooms/{list,last_messages}.json`, `/rooms/{id}/messages/{list,send}.json`, `/rooms/{id}/read.json`, `/rooms/{id}/messages/{msg_id}/{escalate_to_immediate,recall}.json` | 房间列表、消息收发、已读游标、消息插队与撤回 |
| 团队与团队房间 | `/teams/{list,create}.json`, `/teams/{id}[/modify|/delete|/set_enabled|/clear_data|/export_preset].json`, `/teams/{id}/rooms/*` | 团队管理与热更新、团队房间 CRUD、置顶/排序/隐藏与成员调整 |
| 团队资源 | `/teams/{id}/resources/{list,upload}.json`, `/teams/{id}/resources/{rid}[.json|/content|/delete.json]` | 团队文件资源上传、列表、详情、内容下载与删除 |
| 部门树 | `/teams/{id}/dept_tree.json`, `/teams/{id}/dept_tree/update.json` | 部门树查询与覆盖更新 |
| 统计与活动 | `/stats/token-usage.json`, `/agents/{id}/activities.json`, `/teams/{id}/activities.json` | Token 用量统计、Agent/Team 活动轨迹查询 |
| WebSocket & SPA | `/ws/events.json`, `/(.*)` (`_SPAHandler`) | 实时事件推送；PC/移动端 SPA 壳文件分发与静态资源托管 |

---

## 7. 前端（`frontend/`）

基于 **Vue 3 + TypeScript + Vite** 构建的单页应用（SPA），支持 PC 端（`index.html`）与移动端（`mobile.html`）双入口同 URL 设备分流。

### 主要页面

| 页面 | 文件 | 说明 |
|---|---|---|
| 控制台 | `src/pages/ConsolePage.vue` | 主聊天界面、任务看板、资源/记忆/活动侧栏 |
| 设置 | `src/pages/SettingsPage.vue` | 团队配置、LLM 配置、MCP、系统设置等 |
| 移动端视图 | `src/mobile/` | 移动端适配页面与交互组件 |

### 关键模块

- `api/`：按领域拆分的后端 API 封装
- `teamStore.ts` / `authStore.ts` / `appUiState.ts`：状态管理
- `realtime/`：WebSocket 实时事件订阅与增量同步
- `composables/`：Vue Composable 复用逻辑
- `components/`：业务组件与通用 UI 组件（含 `ui/MarkdownContent.vue` 等）
- `theme/` / `responsive/` / `locales/`：主题预设、响应式适配与国际化
- `router.ts`：Vue Router 路由配置

---

## 8. 数据模型（`src/model/dbModel/`）

所有持久化模型继承自 `DbModelBase`（Peewee + `peewee-async` + `AutoTimestampMixin`），数据库为 SQLite（`STORAGE_ROOT/data/data.db`），表名均为复数形式且无 `gt_` 前缀：

| 模型 | 数据表名 | 说明 |
|---|---|---|
| `GtTeam` | `teams` | 团队配置与启停状态 |
| `GtDept` | `depts` | 部门树节点 |
| `GtRoleTemplate` | `role_templates` | 角色模板 |
| `GtAgent` | `agents` | Agent 配置、工号、在职状态与头像 |
| `GtRoom` | `rooms` | 聊天室配置、成员、读游标与置顶/隐藏状态 |
| `GtRoomMessage` | `room_messages` | 聊天消息记录（含附件） |
| `GtAgentHistory` | `agent_histories` | Agent 对话历史（LLM 上下文与用量快照） |
| `GtScheduleJob` | `schedule_jobs` | 调度任务队列 |
| `GtAgentActivity` | `agent_activities` | Agent 活动记录（推理/工具调用/思考/状态） |
| `GtSystemConfig` | `system_configs` | 系统配置 KV 存储 |
| `GtAgentTask` | `agent_tasks` | 协作任务主表 |
| `GtAgentTaskEvent` | `agent_task_events` | 协作任务事件时间线 |
| `GtAgentTaskStage` | `agent_task_stages` | 协作任务工作流节点（单棒接力） |
| `GtTaskFolder` | `task_folders` | 任务目录树 |
| `GtAgentContainer` | `agent_containers` | Agent 关联的 Docker 容器记录 |
| `GtAgentMemory` | `agent_memories` | Agent 长期记忆 |
| `GtMcpServer` | `mcp_servers` | 已注册的 MCP 服务配置 |
| `GtResource` | `resources` | 团队共享文件资源元数据 |

> 注：`historyUsage.py` 中的 `HistoryUsage` 是纯 Python `@dataclass`（序列化为 JSON 存在 `agent_histories` 中），`agentMessage.py` 中的 `AgentMessage` / `MessageAttachment` 为 Pydantic 模型，均不对应独立数据库表。

---

## 9. 枚举常量（`src/constants.py`）

主要核心枚举（均继承自 `EnhanceEnum`）：

| 枚举 | 说明 |
|---|---|
| `OpenaiApiRole` | OpenAI 消息角色（`system` / `user` / `assistant` / `tool`） |
| `LlmProtocol` / `LlmProviderType` / `ModelInput` | LLM 协议（`openai` / `anthropic`）、提供商类型与多模态输入能力 |
| `DriverType` | Agent 驱动类型（`tsp` / `native` / `claude_sdk`） |
| `RoomType` / `RoomTag` / `RoomState` | 房间类型（`PRIVATE` / `GROUP`）、标签（`DEPT` / `CONTROL`）与状态（`INIT` / `SCHEDULING` / `IDLE`） |
| `AgentStatus` / `EmployStatus` | Agent 运行状态（`ACTIVE` / `IDLE` / `FAILED` / `CLOSED`）与在职状态（`ON_BOARD` / `OFF_BOARD`） |
| `ScheduleState` / `ScheduleJobType` / `ScheduleJobStatus` | 调度闸门状态与调度任务类型/状态 |
| `TaskStatus` / `TaskPriority` / `StageNodeType` / `StageStatus` / `TaskEventAction` | 协作任务与工作流状态枚举 |
| `MemoryStarLevel` / `MemoryStatus` | Agent 长期记忆星标与状态 |
| `ExecEnv` / `ContainerArch` / `ContainerState` | 执行环境（`host` / `container`）与 Docker 容器状态 |
| `MessageBusTopic` | 事件总线主题 |
| `AgentActivityType` / `AgentHistoryTag` / `TurnStepResult` | 活动类型、历史标签与 Turn 单步结果 |

---

## 10. 关键数据流

```text
Operator / 前端
    │  HTTP POST /rooms/{id}/messages/send.json
    ▼
roomController → roomService（ChatRoom.add_message）
    │  messageBus.publish(ROOM_MSG_ADDED / ROOM_TURN_SCHEDULED)
    ▼
schedulerService（监听事件，经 scheduleJobService 入队并唤醒 Agent）
    │  分发调度任务给目标 Agent
    ▼
agentService（Agent 内部 job 消费循环 → AgentTurnRunner.run()）
    │  1. 构建 Prompt（promptBuilder + memoryService）
    │  2. 调用 LLM Driver（tspDriver / nativeDriver / claudeSdkDriver → llmService）
    │  3. 解析工具调用 → funcToolService 执行（含 MCP / 容器 / 任务等工具）
    │  4. 追加历史（agentHistoryStore）→ 继续 host loop
    │  5. 发送回复到房间
    ▼
roomService（ChatRoom.add_message，Agent 回复）
    │  messageBus.publish(ROOM_MSG_ADDED)
    ▼
wsController → WebSocket 推送给前端
```
