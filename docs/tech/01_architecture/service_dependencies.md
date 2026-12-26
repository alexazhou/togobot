# Service 依赖关系图

```mermaid
graph TD
    main --> messageBus
    main --> llmService
    main --> funcToolService
    main --> ormService
    main --> persistenceService
    main --> agentService
    main --> roomService
    main --> schedulerService
    main --> presetService
    main --> resourceService
    main --> skillService
    main --> teamService

    schedulerService --> agentService
    schedulerService --> roomService
    schedulerService --> scheduleJobService
    schedulerService --> taskService
    schedulerService --> agentActivityService
    schedulerService --> messageBus

    agentService --> llmService
    agentService --> roomService
    agentService --> scheduleJobService
    agentService --> funcToolService
    agentService --> persistenceService
    agentService --> messageBus
    agentService --> deptService
    agentService --> agentActivityService
    agentService --> containerService
    agentService --> mcpSessionService
    agentService --> memoryService
    agentService --> skillService
    agentService --> taskService

    agentActivityService --> messageBus
    memoryService --> messageBus
    taskFolderService --> messageBus

    taskService --> deptService
    taskService --> messageBus

    roomService --> messageBus
    roomService --> scheduleJobService

    teamService --> deptService
    teamService --> agentService
    teamService --> roomService
    teamService --> schedulerService
    teamService --> containerService
    teamService --> resourceService
    teamService --> messageBus

    deptService --> roomService
    exportService --> deptService

    presetService --> agentService
    presetService --> deptService
    presetService --> roleTemplateService
    presetService --> roomService
    presetService --> teamService

    resourceService --> agentService
    resourceService --> containerService

    mcpSessionService --> mcpRegistryService
    configService --> llmService
    tokenUsageService --> llmService
    tokenUsageService --> ormService
```

> 注：`funcToolService` 在工具执行时按工具需要调用多个业务服务（`agentService`、`roomService`、`taskService`、`taskFolderService`、`deptService`、`teamService`、`roleTemplateService`、`memoryService`、`resourceService`、`containerService`、`mcpRegistryService`、`mcpSessionService`、`configService`、`llmService`、`scheduleJobService`、`schedulerService`、`skillService`、`thirdPartyService`），为保持依赖图清晰未展开全部工具边。`serviceUtil` 为生命周期装饰器基础设施，供有状态服务共用。

## 核心原则

1. **自治性**：Service 层负责维护各自领域的内存状态与业务逻辑。
2. **持久化编排**：Service 层负责将业务领域对象转换为数据库对象（`GtXxx`），并调用 DAL 层进行持久化。DAL 层保持纯粹，不感知业务 DTO 或配置类。
3. **单向依赖**：严格遵守 `Controller -> Service -> DAL -> Model -> Util` 的调用链，禁止反向依赖。

| 模块 | 角色 | 依赖 |
|------|------|------|
| `main` (`backend_main.py`) | 程序入口，执行迁移、按序启动所有核心服务、恢复团队运行态并启动 Tornado 与全局调度器 | `messageBus` / `llmService` / `funcToolService` / `ormService` / `persistenceService` / `agentService` / `roomService` / `schedulerService` / `presetService` / `resourceService` / `skillService` / `teamService` |
| `schedulerService` | 调度闸门与事件编排，监听轮次/任务事件并通过 `scheduleJobService` 落库、拉起 Agent 消费循环 | `agentService` / `roomService` / `scheduleJobService` / `taskService` / `agentActivityService` / `messageBus` |
| `scheduleJobService` | 纯持久化工作队列状态机（`schedule_jobs` 入队去重、单条/批量状态迁移、只读查询） | 无 |
| `agentService` | **[自治核心]** 维护 Agent 运行时实例、对话历史、上下文压缩、Driver 驱动与 Turn 执行编排 | `llmService` / `roomService` / `scheduleJobService` / `funcToolService` / `persistenceService` / `messageBus` / `deptService` / `agentActivityService` / `containerService` / `mcpSessionService` / `memoryService` / `skillService` / `taskService` |
| `agentActivityService` | Agent 运行时详细活动轨迹（推理、思考、工具调用、状态变更等）的追踪与事件发布 | `messageBus` |
| `roomService` | 管理聊天室实例、消息存储、读游标、置顶/隐藏与轮次推进逻辑 | `messageBus` / `scheduleJobService` |
| `teamService` | Team 配置管理、运行时恢复与跨服务热重载（协调 Agent、Room、容器、资源与调度） | `deptService` / `agentService` / `roomService` / `schedulerService` / `containerService` / `resourceService` / `messageBus` |
| `deptService` | 部门树与成员归属管理，同步创建/更新部门公共房间并维护成员列表 | `roomService` |
| `presetService` | 预置配置导入服务，负责初始化 `RoleTemplate` 与 `Team`（含部门/房间）默认数据 | `agentService` / `deptService` / `roleTemplateService` / `roomService` / `teamService` |
| `roleTemplateService` | 角色模板基础服务 | 无 |
| `taskService` | Agent 协作任务、工作流节点与事件时间线生命周期管理 | `deptService` / `messageBus` |
| `taskFolderService` | 任务目录树管理与级联删除编排 | `messageBus` |
| `memoryService` | Agent 长期记忆增删改查、星标配额管理与多关键词检索 | `messageBus` |
| `resourceService` | 团队文件资源与聊天附件的磁盘/库一致管理（含 `.staging/` 清理与容器传输） | `agentService` / `containerService` |
| `containerService` | Docker 容器化 Agent 沙箱生命周期管理与 CLI 封装 | 无 |
| `mcpRegistryService` | 已注册 MCP 服务配置 CRUD 与校验 | 无 |
| `mcpSessionService` | 按 `(team_id, agent_id)` 维护 MCP 原生长连接会话与协议调用 | `mcpRegistryService` |
| `skillService` | Skill 扫描、加载与元信息索引 | 无 |
| `configService` | 运行配置（LLM、三方服务、鉴权、语言等）读写与变更联动 | `llmService` |
| `exportService` | 将数据库中的 Team 及其部门/房间配置导出为预设格式 | `deptService` |
| `tokenUsageService` | Token 用量聚合与多维度统计查询 | `llmService` / `ormService` |
| `thirdPartyService` | 三方搜索服务封装（DeepSeek / Xiaomi MiMo） | 无 |
| `updateService` | 版本更新检查（GitHub Release / 开发覆盖） | 无 |
| `persistenceService` | 纯 DAL 门面，封装消息历史与房间运行时状态的读写 | 无 |
| `llmService` | 封装大模型 API 调用（LiteLLM、错误分类、请求护栏规则） | 无 |
| `funcToolService` | 提供 Function Calling 工具与 Console 子命令的注册、校验与执行环境 | 工具执行时调用各业务 Service |
| `messageBus` | 轻量级异步事件总线，负责组件间解耦通信；`publish` 在事件循环中异步调度回调 | 无 |
| `ormService` | SQLite 异步 ORM 连接管理、WAL 模式切换、事务日志与数据库备份 | 无 |
| `serviceUtil` | 统一维护服务生命周期状态机与 `@service_start_wrapper` / `@service_stop_wrapper` 装饰器 | 无 |
