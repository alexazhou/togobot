# Agent 调度逻辑说明

本文档基于当前仓库实现梳理房间与任务调度链路，主要对应：

- `src/service/roomService/roomScheduler.py`
- `src/service/roomService/chatRoom.py`
- `src/service/roomService/core.py`
- `src/service/schedulerService.py`
- `src/service/scheduleJobService.py`
- `src/service/teamService.py`
- `src/service/agentService/agent.py`
- `src/service/agentService/agentTurnRunner.py`
- `src/service/funcToolService/tools.py`
- `src/backend_main.py`

## 1. 核心角色

- `ChatRoom` / `RoomScheduler`：房间级外观与精简状态机，基于「他人未读消息游标」推进发言位并维护 `INIT / SCHEDULING / IDLE` 状态。
- `schedulerService`：管理全局调度闸门（`STOPPED / BLOCKED / RUNNING`），订阅 `ROOM_TURN_SCHEDULED` 与 `TASK_EVENT_APPENDED`，维护 `_agent_workers` 协程池，负责 Job 认领、失效校验、失败/人工取消收尾以及启动/重载对账（`reconcile`）。
- `scheduleJobService`：零业务依赖的持久化工作队列状态机，负责 `schedule_jobs` 表的加锁去重入队与单条/批量 CAS 状态迁移。
- `Agent`：装配根、运行时状态机（`IDLE / ACTIVE / FAILED / CLOSED`）与单 Job 执行器，对外暴露 `process_job(job)` 与 `abort_execution(...)`。
- `AgentTurnRunner`：执行单轮 Turn（新单装载/续跑、安全边界通知与插话、推理与工具循环），并实现 `AgentDriverHost` 协议。
- `funcToolService`：提供 `send_chat_msg`、`finish_job` 等工具，驱动 Job 完成与房间交棒。

## 2. 关键状态

### 2.1 `RoomScheduler`（精简 3 字段状态机）

`RoomScheduler`（`src/service/roomService/roomScheduler.py`）仅维护 3 个状态字段：

- `_state`：`RoomState`（`INIT / SCHEDULING / IDLE`）
- `_current_speaker_index`：`int | None`，当前发言位在 `gt_room.agent_ids` 中的索引；激活后满足不变量：`_current_speaker_index is not None` ⇔ `SCHEDULING`，`None` ⇔ `IDLE`
- `_round_count`：`int`，群聊顺时针绕回起点（`idx == 0`）的轮次计数

**核心不变量**：`has_unread_messages_from_other(agent_id)`（他人未读消息）是调度的唯一真值，不再维护 `_round_skipped_set` 或 `current_turn_has_content`。

回合发言门禁由 `ChatRoom` 通过序号比较维护：

- `_last_spoken_seq[agent_id]`：该 Agent 在本房间最后一次落库消息的 `seq`
- `_turn_baseline_seq[agent_id]` / `_default_turn_baseline_seq`：当前回合起点基准 `seq`
- `has_spoken_in_turn(agent_id)`：`last_seq >= baseline`，用于 `finish_job` 校验本轮是否已发言（安全边界插话只推读游标，不改基准线）

### 2.2 `Agent` 与调度协程池

- `Agent._status`：`IDLE / ACTIVE / FAILED / CLOSED`（对外通过只读 `status` property 暴露）
- `Agent._job_task`：当前正在执行的单个 `AgentTurnRunner.process_job(job)` 子任务句柄
- `schedulerService._agent_workers: dict[int, asyncio.Task]`：每个 Agent 的调度循环协程池（`_run_agent_worker`），由 `schedulerService` 统一启停
- `schedulerService._cancel_requested: set[int]`：记录人工 Stop 请求，用于区分人工取消与停团队/关闭引起的 `CancelledError`

### 2.3 消息总线事件

| Topic | 触发方 | 投递方式 | 用途与主要 Payload |
|-------|--------|----------|--------------------|
| `ROOM_TURN_SCHEDULED` | `RoomScheduler` / `ChatRoom` | `publish_sync` | 纯调度事件，由 `schedulerService._on_room_turn_scheduled` 同步入队并拉起 Worker；payload：`agent_id`、`room_id` |
| `TASK_EVENT_APPENDED` | `taskService` | `publish` | 协作任务事件追加，由 `schedulerService._on_task_event_appended` 经 `taskService.resolve_schedule_decision` 裁定调度；payload：`team_id`、`task`、`task_event` |
| `ROOM_STATUS_CHANGED` | `RoomScheduler.publish_status` | `publish` | 房间状态/发言人/读游标变更（供前端 UI 同步）；payload：`gt_room`、`state`、`current_turn_agent_id`、`need_scheduling`、`agent_read_index` |
| `ROOM_MSG_ADDED` / `CHANGED` / `REMOVED` | `RoomMessageStore` / `ChatRoom` | `publish` | 房间消息新增、升级为 immediate、撤回 |
| `AGENT_STATUS_CHANGED` | `Agent._set_status` | `publish` | Agent 状态变更；payload：`gt_agent`、`status` |
| `SCHEDULE_STATE_CHANGED` | `schedulerService._set_schedule_state` | `publish` | 调度闸门状态变更；payload：`schedule_state`、`not_running_reason` |

## 3. 启动顺序与热更新

### 3.1 进程启动顺序（`src/backend_main.py`）

1. **阶段 1**：基础服务 `startup()`（含 `agentService.startup()`、`roomService.startup()`、`schedulerService.startup()` 订阅事件，此时闸门为 `STOPPED`）
2. **阶段 2**：非演示只读模式下导入 presets
3. **阶段 4**：遍历所有 `enabled=True` 的 Team，依次调用 `teamService.restore_team(team.id, ...)`：
   - `_sync_team_agent_status_with_dept_tree(team.id)`
   - `agentService.load_team_agents(team.id, ...)`
   - `roomService.load_team_rooms(team.id)`（一步完成建壳与运行态恢复，房间仍处于 `INIT`）
   - `agentService.restore_team_agents_runtime_state(team.id, running_task_error_message="task interrupted by process restart")`
   - `schedulerService.start_scheduling(team.name)`（此时闸门尚未开启，自动跳过）
4. **调度闸门统一开启**：
   - 演示只读模式：`schedulerService.stop_schedule("演示模式已冻结数据")`
   - 正常模式：`await schedulerService.start_schedule()` → 检查演示模式与 `configUtil.is_initialized()`，满足条件切 `RUNNING` → 调用 `start_scheduling(team_name=None)`：
     - `await roomService.activate_rooms(None)`：所有房间退出 `INIT`，按持久化 `speaker_index` 还原为 `IDLE` 或 `SCHEDULING`（空房间先写初始系统消息）
     - `await schedulerService.reconcile(None)`：补齐所有 `SCHEDULING` 房间的 `ROOM_MESSAGE` job、补齐活跃协作任务的 `TODO_TASK` job，并批量以 `allow_failed=True` 拉起有未完成 job 的 Agent Worker

### 3.2 Team 热更新（`teamService.hot_reload_team`）

```text
teamService.hot_reload_team(name)
  ├── teamService.restart_team_runtime(team.id)
  │     ├── stop_team_runtime(team.id)
  │     │     ├── schedulerService.stop_scheduler_team(team.id)  # 停掉该 Team 全部 _agent_workers
  │     │     ├── agentService.unload_team(team.id)              # 关闭并卸载 Agent 与 MCP session
  │     │     └── roomService.close_team_rooms(team.id)          # 移除内存房间
  │     └── restore_team(team.id)
  │           ├── _sync_team_agent_status_with_dept_tree(team.id)
  │           ├── agentService.load_team_agents(team.id)
  │           ├── roomService.load_team_rooms(team.id)
  │           ├── agentService.restore_team_agents_runtime_state(team.id)
  │           └── schedulerService.start_scheduling(team.name)   # 运行期闸门为 RUNNING，立即激活并对账
  └── messageBus.publish(MessageBusTopic.TEAM_RELOADED, team_id=team.id)
```

## 4. 单个 Turn 的完整生命周期

### 4.1 房间发布轮次

当 `IDLE` 房间收到新消息（`on_message`），或当前发言人结束行动（`handle_finish_request`）时：

1. 调用 `_find_next_dispatchable(start_offset=0 | 1)` 顺时针扫描一圈 `agent_ids`
2. 跳过非正整数 ID（`OPERATOR` / `SYSTEM`）、`OFF_BOARD` 成员以及无他人未读消息的成员
3. 找到首位可调度 AI 后更新 `_current_speaker_index` 与 `_state = RoomState.SCHEDULING`
4. 调用 `await persist_state()` 持久化，广播 `ROOM_STATUS_CHANGED`
5. 调用 `await messageBus.publish_sync(MessageBusTopic.ROOM_TURN_SCHEDULED, agent_id=next_id, room_id=room_id)` 同步通知调度器

### 4.2 Scheduler 入队与拉起 Worker

`schedulerService._on_room_turn_scheduled()` 收到事件后（非只读模式下）：

1. 断言 `agent_id` 非 `SpecialAgent` 且已加载
2. 调用 `ensure_job(agent_id, ScheduleJobType.ROOM_MESSAGE, ScheduleJobData(room_id=room_id))`
3. `ensure_job` 委托 `scheduleJobService.enqueue_room_job(agent_id, room_id)` 在事件循环级锁内按 `(agent_id, job_type, ref_id)` 对未完成 job（`PENDING / NOTIFIED / RUNNING / FAILED`）去重，不存在则创建 `PENDING` 记录
4. 当新建/返回 `PENDING` job 且 `_schedule_state == ScheduleState.RUNNING` 时，调用 `start_agent_worker(agent_id, allow_failed=False)` 幂等拉起 `_agent_workers[agent_id]`

### 4.3 `_run_agent_worker` 调度循环

1. 检查 `agent.is_closed` 与 `gtScheduleJobManager.has_unfinished_job(agent_id)`，无未完成任务时退出循环
2. 选择并认领下一条 Job：
   - 若 `agent.has_interrupted_turn()`（上次被异常或重启打断）：直接取队头 `get_next_claimable_job(agent_id)` 并 `scheduleJobService.claim_job(target)` 续跑
   - 否则调用 `_claim_next_valid_job_for_agent(agent_id)`：校验 `TODO_TASK` 是否仍需处理、`ROOM_MESSAGE` 房间是否仍有他人未读（失效单直接 `cancel_job` 跳过，且若该 Agent 正持棒则顺带 `room.handle_finish_request(agent_id)`），通过后原子 CAS 认领为 `RUNNING`
3. 调用 `await agent.process_job(job_to_run)` 执行一轮 Turn
4. 捕获异常：非人工取消的 `CancelledError` 调 `agent.abort_execution(is_user_cancel=False)` 后上抛；人工取消走 `_handle_user_cancel_in_scheduler`；普通异常调 `scheduleJobService.fail_job(current_job.id, reason=...)` 并退出循环
5. `finally` 中摘除 `_agent_workers[agent_id]`，若队列正常排空且 Agent 非 `FAILED / CLOSED`，再次检查 `has_unfinished_job(agent_id)`，有新入队任务则自动 `start_agent_worker(agent_id)`（lock-free drain-then-recheck）

### 4.4 `AgentTurnRunner.process_job` 与 `finish_job`

`AgentTurnRunner.process_job(job)`（1 job = 1 turn）：

1. 等待手动 compact 空闲（`wait_compact_idle()`）
2. 若 `has_active_turn()` 为 `False`（新单），调用 `_inject_claimed_job(job)`：
   - 将该 Agent 其余 `PENDING` job 批量迁为 `NOTIFIED`（`scheduleJobService.mark_remaining_notified`）
   - 装载当前 Job 业务载荷：房间消息 job 调用 `room.get_unread_messages(agent_id)` + `room.mark_turn_baseline(agent_id)` + `room.publish_read_status()`；协作任务 job 认领置位并加载阶段上下文与最近事件
   - 渲染 `job_queue.j2`（当前 job 正文 + 其余待处理 job 紧凑预览）写入 History（带 `ROOM_TURN_BEGIN`）
3. `host_managed_turn_loop=True` 时执行 `_run_turn_loop()`：
   - 安全边界（`is_safe_for_immediate_insert()`）：先调 `_notify_pending_jobs()` 告知运行中新增的 `PENDING` job（并迁 `NOTIFIED`），再扫描该 Agent 所在已激活 `PRIVATE` 房间（Operator 控制房优先），有他人未读 `insert_immediately` 消息时一次性收取该房间全部未读（`_inject_immediate_messages`）
   - 调用 `_advance_step(tools, tool_choice)` 逐 step 推进，按 `TurnStepResult`（6 态）决定继续、重试或结束
4. `finish_job`（`src/service/funcToolService/tools.py`）：
   - 协作任务 job：若 `taskService.needs_task_attention(task, agent_id)` 仍为 True（接力棒仍在手上），拒绝结束
   - 房间消息 job：校验 `room.has_spoken_in_turn(agent_id)` 与 `confirm_no_need_talk` 组合（未发言且未传 `confirm_no_need_talk=True`、或已发言却传 `confirm_no_need_talk=True` 均拒绝）
   - 原子调用 `scheduleJobService.complete_job(job.id)` 将 `RUNNING → COMPLETED`
   - 若为 `ROOM_MESSAGE` job，调用 `await room.handle_finish_request(agent_id)` 推进发言位并通知下一位
   - `AgentTurnRunner._run_tool_to_item()` 在 `finish_job` 成功且本批已无待执行 tool_call 时，为该 TOOL 历史条目补打 `ROOM_TURN_FINISH` 并返回 `TurnStepResult.TURN_DONE`

## 5. 房间推进、停止条件与特殊成员策略

### 5.1 可调度成员判定（`_is_dispatchable`）

一个成员可被调度的充要条件：

1. `agent_id > 0`（正整数 AI，`OPERATOR=-1` 与 `SYSTEM=-2` 均不可调度）
2. 数据库中非离职状态（`employ_status != EmployStatus.OFF_BOARD`）
3. `await has_unread_messages_from_other(agent_id) == True`

因此无论是 `GROUP` 还是 `PRIVATE` 房间，`OPERATOR` 都会在扫描时自然跳过，不需要单独的自动跳过分支；私聊中 AI 回复完后若全员均无他人未读，房间自动进入 `IDLE` 等待人类输入。

### 5.2 轮次上限与停止条件（`_exceeds_max_rounds`）

- 有效最大轮次 `_effective_max_rounds()`：优先取 `gt_room.max_rounds`，为 `None` 时取 `setting.default_room_max_rounds`（默认 `100`）；`<= 0` 表示不限轮次。
- `_exceeds_max_rounds()`：**仅对 `RoomType.GROUP` 且有效 `max_rounds > 0` 生效**；`PRIVATE` 房间与控制房不受轮次上限截断。
- 在 `_find_next_dispatchable(start_offset)` 顺时针扫描一圈时：
  - 当 `(base + start_offset + step) >= n and idx == 0`（绕回成员列表首位）时，`_round_count += 1`
  - 若 `_exceeds_max_rounds()` 命中，或整圈扫描无任何可调度成员，调用 `_enter_idle()`：置 `_current_speaker_index = None`、`_state = RoomState.IDLE`，并广播 `ROOM_STATUS_CHANGED(current_turn_agent_id=None)`。

### 5.3 `add_message` 与 IDLE 唤醒

`ChatRoom._append_message()` 写入消息后（无论是否 `insert_immediately`）：

- 若房间当前为 `IDLE`（非 `SCHEDULING`），`on_message(sender_id, baseline_seq=message.seq)` 重置 `_round_count = 0`、`_current_speaker_index = None`、回合基准线为 `message.seq`，然后调用 `_find_next_dispatchable(start_offset=0)` 从首位顺时针选出首个有他人未读的 AI
- 若房间已在 `SCHEDULING`，不改变当前持棒人、不额外发 `ROOM_TURN_SCHEDULED`（私聊的 `insert_immediately` 消息由 Agent 在安全边界主动收取）

## 6. 关键方法索引

| 模块 | 关键方法 |
|------|----------|
| `src/service/roomService/roomScheduler.py` | `handle_finish_request`、`on_message`、`activate`、`cancel_current_turn`、`_find_next_dispatchable`、`_is_dispatchable`、`_exceeds_max_rounds`、`_enter_idle`、`persist_state`、`publish_status` |
| `src/service/roomService/chatRoom.py` | `activate_scheduling`、`add_message`、`get_unread_messages`、`has_unread_messages_from_other`、`has_unread_immediate_messages_from_other`、`mark_turn_baseline`、`has_spoken_in_turn`、`recall_message` |
| `src/service/schedulerService.py` | `startup`、`shutdown`、`start_schedule`、`stop_schedule`、`start_agent_worker`、`stop_agent_worker`、`stop_scheduler_team`、`cancel_agent_turn`、`_run_agent_worker`、`_claim_next_valid_job_for_agent`、`ensure_job`、`reconcile`、`start_scheduling` |
| `src/service/scheduleJobService.py` | `enqueue_room_job`、`enqueue_task_job`、`claim_job`、`complete_job`、`fail_job`、`cancel_running_job`、`cancel_job`、`mark_remaining_notified`、`consume_pending_notifications`、`cancel_for_task`、`cancel_room_jobs` |
| `src/service/agentService/agent.py` | `startup`、`close`、`process_job`、`abort_execution`、`has_interrupted_turn`、`compact_context` |
| `src/service/agentService/agentTurnRunner.py` | `process_job`、`abort_execution`、`_inject_claimed_job`、`_notify_pending_jobs`、`_inject_immediate_messages`、`_run_turn_loop`、`_advance_step`、`_run_tool_to_item`、`execute_pending_tools` |
| `src/service/funcToolService/tools.py` | `send_chat_msg`、`finish_job`、`list_jobs` |
