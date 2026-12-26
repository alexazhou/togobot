# Agent Driver 可插拔设计

本文档描述当前仓库中 `Agent`、`AgentTurnRunner`、`AgentInferEngine` 与 `AgentDriver` 的分层架构与接口契约。

## 目标

把不同 Agent 的「执行方式」从核心逻辑中抽离为可插拔 `driver`，当前支持：

- `tsp`（默认，`DriverType.TSP`）：通过 stdio 连接 `gtsp` 工具进程，支持文件/终端/进程工具与 Docker 容器沙箱
- `native`（`DriverType.NATIVE`）：OpenAI-compatible 推理 + 标准本地工具
- `claude_sdk`（`DriverType.CLAUDE_SDK`）：Claude Agent SDK 持久会话驱动

同时保持以下边界稳定：

- `schedulerService` 不感知具体 driver，只面向 `Agent.process_job(job)` 与 `abort_execution(...)`
- `roomService` / `messageBus` 不感知具体 driver
- Agent 历史、持久化、状态机、上下文压缩与事件发布逻辑保持统一

## 核心思路

变化的是 Agent 的「执行策略」，而不是 Agent 的「身份」：

- `Agent`：装配根（Composition Root）、运行时状态机（`IDLE / ACTIVE / FAILED / CLOSED`）与单 Job 执行器
- `AgentTurnRunner`：Turn 级编排与 `AgentDriverHost` 宿主实现
- `AgentInferEngine`：单次 LLM 流式推理、上下文压缩（compact）、视觉兜底与用量统计
- `AgentDriver`：可替换执行策略（工具注册、外部会话/进程管理、容器执行环境切换）

## 组件关系

```text
schedulerService (_agent_workers 协程池)
 └── Agent (装配根 / 状态机 / 单 Job 执行器)
      ├── gt_agent, system_prompt, is_root_leader, _status, _job_task
      └── _turn_runner: AgentTurnRunner (实现 AgentDriverHost)
           ├── gt_agent, agent_workdir, _current_task_room_id
           ├── tool_registry: AgentToolRegistry
           ├── _infer_engine: AgentInferEngine
           │    ├── system_prompt, _prompt_refresh_fn
           │    └── _history: AgentHistoryStore
           ├── driver: AgentDriver (host=self)
           └── execute_pending_tools()   # Driver 回调入口
```

依赖方向严格单向：`schedulerService -> Agent -> AgentTurnRunner -> AgentInferEngine -> AgentHistoryStore`，Driver 仅通过 `AgentDriverHost` 协议回调 `AgentTurnRunner`。

## 运行流程

一次完整调度的执行链路：

1. `schedulerService` 订阅 `ROOM_TURN_SCHEDULED` / `TASK_EVENT_APPENDED`，通过 `scheduleJobService` 去重入队 `GtScheduleJob`，在调度闸门 `RUNNING` 时拉起 `_agent_workers[agent_id]` 协程
2. `_run_agent_worker(agent_id)` 挑选、校验并原子认领下一条有效 Job（`RUNNING`），调用 `await agent.process_job(job)`
3. `Agent.process_job(job)` 等待手动 compact 空闲、切换状态为 `ACTIVE`，在 `_job_task` 中调用 `await self._turn_runner.process_job(job)`
4. `AgentTurnRunner.process_job(job)`：
   - 若为新单（`not has_active_turn()`）：将剩余 `PENDING` job 批量迁为 `NOTIFIED`，装载房间未读消息或协作任务详情，渲染 `job_queue.j2` 写入 History（带 `ROOM_TURN_BEGIN`）
   - 若为续跑（`has_active_turn()`）：复用现有 History 继续推进
5. 按 `driver.host_managed_turn_loop` 分流：
   - `True`（`TspAgentDriver`、`NativeAgentDriver`）：由 `AgentTurnRunner._run_turn_loop()` 统一驱动，经 `_advance_step()` 交替调用 `AgentInferEngine.infer_to_item()` 与 `_run_tool_to_item()`
   - `False`（`ClaudeSdkAgentDriver`）：调用 `await self.driver.run_queue_turn(turn_prompt)`，由 driver 自行维护 SDK 对话循环并通过 `host.execute_pending_tools()` 回调工具执行
6. Agent 调用 `finish_job` 完成当前 Job，Turn 结束，状态切回 `IDLE`

## 代码位置

- `src/service/schedulerService.py`
- `src/service/agentService/agent.py`
- `src/service/agentService/agentTurnRunner.py`
- `src/service/agentService/agentInferEngine.py`
- `src/service/agentService/core.py`
- `src/service/agentService/driver/base.py`
- `src/service/agentService/driver/factory.py`
- `src/service/agentService/driver/tspDriver.py`
- `src/service/agentService/driver/nativeDriver.py`
- `src/service/agentService/driver/claudeSdkDriver.py`
- `src/constants.py`

## 核心接口

### `AgentDriverConfig` 与 `AgentTurnSetup`

定义在 `src/service/agentService/driver/base.py`：

```python
@dataclass
class AgentDriverConfig:
    driver_type: DriverType = DriverType.TSP
    options: dict[str, Any] = field(default_factory=dict)


@dataclass
class AgentTurnSetup:
    max_retries: int = 1
    hint_prompt: str = ""
    hint_prompt_error_action: str = ""
```

- `AgentDriverConfig` 保存 driver 类型（默认 `DriverType.TSP`）与运行时选项（如 `tool_allow_specs`、`is_root_leader` 等）。
- `AgentTurnSetup` 描述单个 Turn 的失败行动重试策略与引导提示词。

### `AgentDriverHost`

定义在 `src/service/agentService/driver/base.py`，当前唯一宿主实现是 `AgentTurnRunner`：

```python
class AgentDriverHost(Protocol):
    gt_agent: GtAgent
    system_prompt: str
    agent_workdir: str
    _history: AgentHistoryStore
    tool_registry: AgentToolRegistry

    async def execute_pending_tools(self) -> None: ...
```

各 Driver 对 host 的实际依赖：

| 访问项 | `NativeAgentDriver` | `TspAgentDriver` | `ClaudeSdkAgentDriver` |
|--------|:---:|:---:|:---:|
| `host.gt_agent` | — | ✓ | ✓ |
| `host.system_prompt` | — | — | ✓ |
| `host.agent_workdir` | — | ✓（`--workdir`） | ✓（`cwd` / `add_dirs`） |
| `host._history` | — | — | ✓ |
| `host.tool_registry` | ✓ | ✓ | ✓ |
| `host.execute_pending_tools()` | — | — | ✓ |

### `AgentDriver`

定义在 `src/service/agentService/driver/base.py`：

```python
class AgentDriver:
    def __init__(self, host: AgentDriverHost, config: AgentDriverConfig): ...

    @property
    def driver_type(self) -> DriverType: ...
    @property
    def started(self) -> bool: ...
    @property
    def host_managed_turn_loop(self) -> bool: return False
    @property
    def turn_setup(self) -> AgentTurnSetup: ...

    async def startup(self) -> None: ...
    async def shutdown(self) -> None: ...
    async def run_queue_turn(self, turn_prompt: str) -> None: ...
    async def cancel_turn(self) -> None: ...

    # 容器执行环境接口（不支持容器的驱动默认回宿主 / 显式拒绝进入）
    def get_exec_env(self) -> ExecEnvState: ...
    async def enter_container(self, container_id: str) -> tuple[ContainerTarget, ContainerState]: ...
    async def exit_to_host(self, keep_alive: bool = False) -> bool: ...
```

要点：

- `startup()` / `shutdown()` 记录并校验事件循环一致性（防止跨 loop 关闭 asyncio IO 对象）。
- `host_managed_turn_loop` 决定主循环归属：`True` 由 `AgentTurnRunner._run_turn_loop()` 统一驱动；`False` 由驱动在 `run_queue_turn(turn_prompt)` 中自管循环。
- `cancel_turn()` 在人工停止（`is_user_cancel=True`）时调用，供子类清理会话状态。
- 容器环境方法在基类中默认返回宿主状态并在 `enter_container()` 时抛出 `ERROR_DRIVER_NOT_SUPPORT_CONTAINER`，由 `TspAgentDriver` 覆写实现完整容器切换与保活挂起。

## 分层职责详解

### `Agent`（装配根、状态机与单 Job 执行器）

定义在 `src/service/agentService/agent.py`，对外暴露高层接口：

- **生命周期**：`startup()` / `close()`（`close()` 先同步置 `CLOSED`，取消并等待 `_job_task` 彻底退出，再关闭 driver 并清空工具表）
- **状态机**：只读 `status`（`IDLE / ACTIVE / FAILED / CLOSED`）、`is_active`、`is_closed`、`has_interrupted_turn()`、包内恢复入口 `_restore_initial_status(status)`
- **单 Job 执行与中断**：`process_job(job)`（等待手动 compact 空闲 → 置 `ACTIVE` → 执行 `_turn_runner.process_job(job)` → 正常切 `IDLE` / 异常切 `FAILED`）、`abort_execution(is_user_cancel=...)`
- **历史与上下文压缩**：`inject_history_messages(items)`、`snapshot_context_usage()`、`is_compacting`、`compact_context()`
- **执行环境转发**：`get_exec_env_state()`、`enter_container(container_id)`、`exit_to_host(keep_alive=False)`

### `AgentTurnRunner`（Turn 编排与 DriverHost）

定义在 `src/service/agentService/agentTurnRunner.py`，负责：

- 自建 `AgentHistoryStore`、`AgentToolRegistry`、`AgentInferEngine` 与 `AgentDriver`
- 单次 Job 装载（`_inject_claimed_job`：剩余 `PENDING` 迁 `NOTIFIED`、收取房间未读消息或协作任务详情、记录观测活动）
- host-managed 主循环 `_run_turn_loop()`：
  - 安全边界检查：通知运行中新增的 `PENDING` job（`_notify_pending_jobs`）及私聊房间 `insert_immediately` 消息（`_inject_immediate_messages`）
  - 单步推进 `_advance_step(tools, tool_choice)` 与失败行动重试控制
- 工具执行编排 `_run_tool_to_item()`：含自中断工具标记（`SELF_INTERRUPT`）、`finish_job` 后的 `_current_task_room_id` 刷新与 `ROOM_TURN_FINISH` 落标
- 实现 `AgentDriverHost.execute_pending_tools()` 供自管循环驱动回调

`TurnStepResult`（定义在 `src/constants.py`）描述单步推进后的 6 种结果：

| 枚举值 | 含义 | 主循环处理 |
|--------|------|------------|
| `TURN_DONE` | `finish_job` 执行成功且本批无剩余 tool_call，已补 `ROOM_TURN_FINISH` | 正常结束本轮 Turn |
| `TOOL_EXECUTE_SUCCESS` | 普通工具执行成功（或 `finish_job` 成功但本批尚有待执行 tool_call） | 清零 `failed_action_count`，继续推进 |
| `TOOL_EXECUTE_FAILED_FINISH` | `finish_job` 执行失败或调用了未注册工具 | 递增 `failed_action_count`，下一轮 `tool_choice="required"`，超限抛错 |
| `LLM_OUTPUT_TOOL_CALLS` | 模型生成了 `tool_calls`，待执行 | 不清零计数器，继续推进执行工具 |
| `LLM_OUTPUT_NO_ACTION` | 模型输出纯文本，无工具调用 | 递增 `failed_action_count`，注入 `turn_setup.hint_prompt` 重试，超限抛错 |
| `LLM_OUTPUT_ERROR` | 模型将工具调用以 JSON 形式写入 `content` 字段 | 递增 `failed_action_count`，注入 `hint_prompt_error_action` 且设 `tool_choice="required"`，超限抛错 |

### `AgentInferEngine`（推理与压缩引擎）

定义在 `src/service/agentService/agentInferEngine.py`，单向依赖 `AgentHistoryStore` 与 `AgentToolRegistry`，负责：

- 单次流式推理 `infer_to_item(...)`（`llmService.infer_stream`、流式进度节流打点、状态重试事件上报）
- pre-check / post-check / overflow-retry / 手动 `compact_context()`（通过 `_compact_idle_event` 与正常 Turn 互斥）
- 主模型不支持视觉时的自动视觉兜底 `_vision_fallback_recognize()`
- 上下文用量计算与 `AGENT_CONTEXT_USAGE_CHANGED` 广播

## Factory 设计

定义在 `src/service/agentService/driver/factory.py`：

- `normalize_driver_config(role_template_cfg)`：解析 `driver` 字段，默认回落 `DriverType.TSP`，返回 `AgentDriverConfig`
- `build_agent_driver(host, driver_config)`：根据 `DriverType` 构造 `TspAgentDriver`、`NativeAgentDriver` 或 `ClaudeSdkAgentDriver`

## 现有 Driver 实现

### TSP Driver（默认）

文件：`src/service/agentService/driver/tspDriver.py`

- `host_managed_turn_loop = True`，由 `AgentTurnRunner._run_turn_loop()` 统一驱动；`run_queue_turn()` 抛 `RuntimeError`。
- `startup()` 使用 `host.agent_workdir` 构造 `gtsp --mode stdio --workdir <workdir> --log-path <logs/gtsp>` 命令，建立 stdio 连接并拉取远端工具，与本地工具（含容器工具）一起注册到 `host.tool_registry`。
- 唯一支持 Docker 容器沙箱的驱动：支持 `enter_container` / `exit_to_host(keep_alive=...)`、挂起保活会话池 `_suspended_clients`、断线自动重连当前环境（绝不悄悄回落宿主）与 `AGENT_CONTAINER_STATE_CHANGED` 广播。
- `turn_setup` 配置 `max_retries=3`，同时提供 `hint_prompt` 与 `hint_prompt_error_action`。

### Native Driver

文件：`src/service/agentService/driver/nativeDriver.py`

- `host_managed_turn_loop = True`，完全由 `AgentTurnRunner._run_turn_loop()` 统一驱动；`run_queue_turn()` 抛 `RuntimeError`。
- `startup()` 清空并注册标准本地工具（不含容器工具），按 `tool_allow_specs` 应用运行时工具策略（`allow_local_tool_names=False`）。
- `turn_setup` 配置 `max_retries=3` 与 `hint_prompt`。
- 适合仅需标准本地工具、无需 `gtsp` 远端工具进程与容器沙箱的 OpenAI-compatible 模型。

### Claude SDK Driver

文件：`src/service/agentService/driver/claudeSdkDriver.py`

- `host_managed_turn_loop = False`，在 `run_queue_turn(turn_prompt)` 中自管循环。
- `startup()` 注册标准本地工具后，将 `host.tool_registry.list_exposed_tool_names()` 包装为 SDK MCP server（`chat-tools`），并以 `host.system_prompt`、`cwd=host.agent_workdir`、`add_dirs=[host.agent_workdir]` 创建持久 `ClaudeSDKClient` 会话。
- 每次 MCP 工具被 SDK 调用时，写入 `ASSISTANT(tool_calls)` 到 `host._history` 并调用 `await self.host.execute_pending_tools()` 执行本地工具、写回结果；当 `finish_job` 执行成功时置 `_turn_done = True` 并在消费响应流时调用 `await client.interrupt()` 结束本轮。

## 统一动作设计

无论底层使用哪种 Driver，系统核心行动闭环统一收敛到 `src/service/funcToolService/tools.py`：

- `send_chat_msg` → `ChatRoom.add_message(...)`（只写消息，不交棒）
- `finish_job` → `scheduleJobService.complete_job(job.id)`；若为 `ROOM_MESSAGE` job，进一步调用 `ChatRoom.handle_finish_request(agent_id)` 交棒给下一位可调度成员
