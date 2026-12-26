# Agent 任务生命周期

> 本文档描述调度任务（`GtScheduleJob`）从入队到终态的完整生命周期，包括状态定义、流转路径、Worker 循环、失败语义与恢复机制。
>
> **命名区分**：调度侧执行单元为 `GtScheduleJob` / `schedule_jobs` / `gtScheduleJobManager` / `scheduleJobService` / `ScheduleJobType` / `ScheduleJobStatus`；协作任务侧为 `GtAgentTask` / `gtAgentTaskManager` / `taskService` / `TaskStatus`（详见 `docs/tech/04_agent/schedule_job_rename.md`）。

## 1. 整体架构与职责分工

任务生命周期由 5 个组件协作完成：

```text
schedulerService (_agent_workers) ──> scheduleJobService ──> gtScheduleJobManager (DB)
        │
        └──> Agent.process_job(job) ──> AgentTurnRunner.process_job(job)
                                              └── finish_job ──> scheduleJobService.complete_job()
```

| 组件 | 文件 | 职责 |
|------|------|------|
| `schedulerService` | `src/service/schedulerService.py` | 管理全局调度闸门、订阅房间/任务事件、维护 `_agent_workers` 协程池、挑选/校验/认领有效 Job、处理失败与人工停止收尾、执行启动/重载 `reconcile()` |
| `scheduleJobService` | `src/service/scheduleJobService.py` | 零业务依赖的持久化工作队列状态机：加锁去重入队、单条与批量 CAS 状态迁移 |
| `gtScheduleJobManager` | `src/dal/db/gtScheduleJobManager.py` | DAL 层：`schedule_jobs` 表的全部数据库查询与原子更新 |
| `Agent` | `src/service/agentService/agent.py` | 维护运行时状态机（`IDLE / ACTIVE / FAILED / CLOSED`），串行执行单次 `process_job(job)` 与 `abort_execution(...)` |
| `AgentTurnRunner` | `src/service/agentService/agentTurnRunner.py` | 单轮 Turn 装载（新单注入 / 续跑）、推理与工具循环；Job 完成由工具 `finish_job` 显式触发 |

## 2. 状态定义

### 2.1 调度任务状态（`ScheduleJobStatus`，`src/constants.py`）

持久化在 `schedule_jobs` 表中：

| 状态 | 含义 |
|------|------|
| `PENDING` | 已创建，尚未通知 Agent |
| `NOTIFIED` | 已通过队列概览或运行中通知告知 Agent，待认领 |
| `RUNNING` | 已被 Worker 认领，正在执行 |
| `COMPLETED` | Agent 调用 `finish_job` 确认完成（终态） |
| `FAILED` | 执行异常或被重启/重载打断，待续跑 |
| `CANCELLED` | 被人工停止、失效校验跳过、任务进终态或消息撤回取消（终态） |

DAL 层统一定义了三个状态集合常量（`src/dal/db/gtScheduleJobManager.py`）：

- `UNFINISHED_JOB_STATUSES = (PENDING, NOTIFIED, RUNNING, FAILED)`：未完成口径，用于去重、拉起、收尾续起与启动对账
- `UNCLAIMED_JOB_STATUSES = (PENDING, NOTIFIED)`：未认领口径，用于协作任务进入终态时批量取消未认领 job
- `CLAIMABLE_JOB_STATUSES = (PENDING, NOTIFIED, FAILED)`：可认领口径，用于挑单认领与控制房消息撤回取消

### 2.2 Agent 运行时状态（`AgentStatus`，`src/constants.py`）

| 状态 | 含义 |
|------|------|
| `IDLE` | 空闲，无正在执行的 Job |
| `ACTIVE` | 正在执行单次 `process_job(job)` |
| `FAILED` | 最近一次 Job 执行失败，运行期拦截自动拉起 |
| `CLOSED` | Agent 实例已关闭/卸载，拒绝一切执行与拉起 |

`Agent._set_status()` 在状态变化时发布 `AGENT_STATUS_CHANGED` 事件并写入 `AGENT_STATE` 活动记录。

## 3. 任务状态流转

```text
                       enqueue_room_job / enqueue_task_job
                                        │
                                        ▼
                               ┌─────────────────┐
                               │     PENDING     │──────────────────────┐
                               └────┬───────┬────┘                      │
        mark_remaining_notified /   │       │ claim_job (CAS)           │ cancel_job /
        consume_pending_notifications│       │                           │ cancel_for_task /
                                    ▼       │                           │ cancel_room_jobs
                               ┌─────────────────┐                      │
                               │    NOTIFIED     │──────────────────────┤
                               └────────┬────────┘                      │
                                        │ claim_job (CAS)               ▼
                                        ▼                      ┌─────────────────┐
                               ┌─────────────────┐             │    CANCELLED    │
                  ┌───────────>│     RUNNING     │────────────>│     (终态)      │
                  │            └────┬───────┬────┘  人工 Stop  └─────────────────┘
     claim_job    │                 │       │      cancel_running_job   ▲
     (启动/重载   │    finish_job   │       │ 异常 / 重启打断           │
      或人工      │   complete_job  │       │ fail_job /                │ cancel_room_jobs
      Resume CAS) │                 ▼       ▼ fail_running_tasks        │
                  │       ┌─────────────────┐ ┌─────────────────┐       │
                  │       │    COMPLETED    │ │     FAILED      │───────┘
                  └───────│     (终态)      │ │ (可续跑，运行期  │
                          └─────────────────┘ │  不自动拉起)     │
                                              └─────────────────┘
```

### 合法流转路径汇总

| 流转 | 触发方 | 方法 |
|------|--------|------|
| `→ PENDING` | `schedulerService.ensure_job` | `scheduleJobService.enqueue_room_job / enqueue_task_job` |
| `PENDING → NOTIFIED` | `AgentTurnRunner` 新单注入 / 安全边界通知 | `scheduleJobService.mark_remaining_notified` / `consume_pending_notifications` |
| `PENDING / NOTIFIED / FAILED → RUNNING` | `_run_agent_worker` 认领 | `scheduleJobService.claim_job`（原子 CAS） |
| `RUNNING → COMPLETED` | Agent 调用 `finish_job` | `scheduleJobService.complete_job`（原子 CAS） |
| `RUNNING → FAILED` | Worker 异常捕获 / 重启与重载恢复 | `scheduleJobService.fail_job` / `persistenceService.fail_running_tasks` |
| `RUNNING → CANCELLED` | 人工 Stop | `scheduleJobService.cancel_running_job`（原子 CAS） |
| `PENDING / NOTIFIED / FAILED → CANCELLED` | 失效校验跳过 / 任务终态 / 控制房消息撤回 | `scheduleJobService.cancel_job` / `cancel_for_task` / `cancel_room_jobs` |

## 4. 调度顺序、认领与执行流程

### 4.1 排序规则：纯 `id ASC`

`gtScheduleJobManager` 中所有队列读取（`get_first_unfinished_job`、`get_first_unclaimed_job`、`get_next_claimable_job`、`get_jobs_by_status`）均按**纯 `id ASC`**（到达先后）排序，不再按 `job_type` 区分优先级。

`get_next_claimable_job(agent_id)` 的挑选规则：

1. 优先返回已处于 `RUNNING` 的最早一条（`id ASC`）
2. 否则返回 `CLAIMABLE_JOB_STATUSES`（`PENDING / NOTIFIED / FAILED`）中最早的一条（`id ASC`）

### 4.2 认领与失效校验（`_claim_next_valid_job_for_agent`）

`_run_agent_worker(agent_id)` 区分两种情形：

- **存在未完成 Turn（`agent.has_interrupted_turn() == True`）**：说明上次在 Turn 中途被异常或重启打断，直接 `get_next_claimable_job` + `scheduleJobService.claim_job` 认领队头并续跑，不做失效跳过。
- **正常新单（`has_interrupted_turn() == False`）**：循环调用 `_claim_next_valid_job_for_agent(agent_id)`：
  1. 取 `target = await gtScheduleJobManager.get_next_claimable_job(agent_id)`；为空返回 `None`
  2. 若为 `TODO_TASK`：
     - 任务不存在 → `cancel_job(target, reason="task not found ...")` 并跳过
     - 既不需要当前 Agent 处理（`needs_task_attention`）也不需要创建人终态通知（`needs_creator_terminal_notice`）→ `cancel_job(target, ...)` 并跳过
  3. 若为 `ROOM_MESSAGE`：
     - 房间不存在 → `cancel_job(target, reason="room not found ...")` 并跳过
     - 无他人未读消息（`not await room.has_unread_messages_from_other(agent_id)`）→ `cancel_job(target, reason="no unread messages from other")`；若该 Agent 正是房间当前发言人，顺带调用 `await room.handle_finish_request(agent_id)` 交棒，然后跳过
  4. 通过校验后调用 `scheduleJobService.claim_job(target)` 原子 CAS 迁入 `RUNNING`，冲突则继续循环重试

### 4.3 执行与收尾

- **正常完成**：Worker 调用 `await agent.process_job(job_to_run)`；Turn 内由 Agent 显式调用 `finish_job` 完成 `RUNNING → COMPLETED`（及房间交棒）。Worker 不在 `process_job` 返回后自动写 `COMPLETED`。
- **异常失败**：`Agent.process_job` 捕获异常后将 `AgentStatus` 置为 `FAILED` 并继续上抛；`_run_agent_worker` 捕获后调用 `scheduleJobService.fail_job(current_job.id, reason=str(exc))` 并退出循环（失败即停）。
- **人工停止（Stop）**：`POST /agents/<agent_id>/stop.json` 校验 `agent.status == ACTIVE` 后调用 `schedulerService.cancel_agent_turn(agent_id)`（加入 `_cancel_requested` 并 cancel worker task）。`_run_agent_worker` 在 `except asyncio.CancelledError` 中走 `_handle_user_cancel_in_scheduler`：
  1. `await agent.abort_execution(is_user_cancel=True)`（停止 driver、收尾 history、失败进行中活动、将状态切回 `IDLE`）
  2. 遍历 `gtScheduleJobManager.list_unfinished_room_ids(agent_id)`，取消对应房间的当前 turn 并持久化
  3. 若 `current_job` 非空，调用 `scheduleJobService.cancel_running_job(current_job.id, reason="cancelled by user")`
  4. 写入 `AGENT_STATE / CANCELLED` 活动记录
- **非人工停止（停团队 / 卸载 / 关闭）**：`stop_agent_worker` 取消 worker task 且不加入 `_cancel_requested`；worker 调用 `agent.abort_execution(is_user_cancel=False)`（不碰 `driver.cancel_turn()`）并重新抛出 `CancelledError`。

## 5. `FAILED` 状态的拦截与重跑语义

`FAILED` job 在**运行期**与**启动/重载/人工恢复期**有严格区分的语义：

| 场景 | 入口 | `allow_failed` | 行为 |
|------|------|----------------|------|
| **运行期新事件到达** | `ensure_job` → `start_agent_worker` | `False`（默认） | 新 job 正常去重入库，但 `agent.status == AgentStatus.FAILED` 时**拦截不拉起 Worker**，避免失败任务在运行期静默死循环重跑 |
| **进程启动 / Team 热重载** | `reconcile()` → `start_agent_worker` | `True` | 闸门 `RUNNING` 时，批量查询 `get_agent_ids_with_unfinished_jobs(agent_ids)`（含 `FAILED`），自动拉起 Worker 续跑被重启/重载打断的任务 |
| **单体 Agent 热重载** | `AgentModifyPropertiesHandler` → `start_agent_worker` | `True` | 闸门 `RUNNING` 且存在未完成 job 时自动拉起续跑 |
| **人工恢复（Resume）** | `POST /agents/<agent_id>/resume.json`（`AgentResumeHandler`） | `True` | 见下节 |

### 5.1 人工恢复（`AgentResumeHandler`）

定义在 `src/controller/agentController.py`：

1. 校验运行时 Agent 存在，且 `agent.status == AgentStatus.FAILED`
2. 查询 `await gtScheduleJobManager.has_unfinished_job(agent.gt_agent.id)`：
   - 若无未完成 job，直接返回 `{"status": "no_job", "agent_id": agent_id}`，不空转拉起 Worker
3. 否则调用 `schedulerService.start_agent_worker(agent.gt_agent.id, allow_failed=True)`，返回 `{"status": "resumed", "agent_id": agent_id}`

### 5.2 进程重启与 Team 重载恢复

`agentService._restore_agent_runtime_state()` 会：

1. 加载裁剪后的 History（`persistenceService.load_agent_history_message`）并注回 Agent
2. 非演示只读模式下，调用 `persistenceService.fail_running_tasks()` 将遗留 `RUNNING` job 标为 `FAILED`，并同步将 `STARTED` 活动标为 `FAILED`
3. 按 `get_first_unfinished_job(agent_id)` 是否为 `FAILED`，通过 `agent._restore_initial_status(...)` 设为 `FAILED` 或 `IDLE`
4. 随后由 `schedulerService.start_schedule()` / `start_scheduling()` 触发 `reconcile()`：若调度闸门为 `RUNNING`，`reconcile()` 会以 `allow_failed=True` 自动拉起这些存在未完成任务（含 `FAILED`）的 Agent 继续执行

## 6. 并发安全与自动续起

- **入队去重串行化**：`scheduleJobService._enqueue_job` 使用按事件循环隔离的 `WeakKeyDictionary[AbstractEventLoop, asyncio.Lock]` 串行化「查未完成 → 新建/刷新 `job_data`」。
- **状态迁移原子性**：`transition_job_status`、`transition_status_bulk`、`transition_agent_jobs_status` 均在 SQL `WHERE` 子句中校验源状态（CAS），防止并发重复认领或覆盖已变更状态。
- **Worker 幂等拉起**：`start_agent_worker` 通过 `_is_worker_running(agent_id)` 检查 `_agent_workers` 中是否已有未结束的协程，存在则直接跳过；`AgentStatus.CLOSED` 也会直接忽略。
- **Lock-free drain-then-recheck**：`_run_agent_worker` 在 `finally` 中先从 `_agent_workers` 摘除自身，再于 `queue_drained and agent.status not in (FAILED, CLOSED)` 时复查 `has_unfinished_job(agent_id)`，若有退出窗口内新入队的 job 则自动 `start_agent_worker(agent_id)` 续起。

## 7. 方法速查

### `gtScheduleJobManager`（`src/dal/db/gtScheduleJobManager.py`）

| 方法 | 说明 |
|------|------|
| `create_job(agent_id, job_type, job_data, ref_id?)` | 创建 `PENDING` 调度任务（自动推导 `ref_id`） |
| `get_job(job_id)` | 按主键查询单条 job |
| `get_first_unfinished_job(agent_id)` | 按 `id ASC` 取最早一条未完成 job（`PENDING/NOTIFIED/RUNNING/FAILED`） |
| `has_unfinished_job(agent_id)` | 判断 Agent 是否存在未完成 job |
| `has_unfinished_room_job(room_id)` | 按房间维度判断是否存在 `PENDING/NOTIFIED/RUNNING` 的 `ROOM_MESSAGE` job |
| `get_jobs_by_status(agent_id, statuses, job_type?)` | 按状态集合与可选类型取 job 列表（`id ASC`） |
| `get_first_unclaimed_job(agent_id)` | 按 `id ASC` 取最早一条可认领 job（`PENDING/NOTIFIED/FAILED`） |
| `find_unfinished_job(agent_id, job_type, ref_id)` | 按 `(agent_id, job_type, ref_id)` 查找最早未完成 job（去重核心） |
| `get_next_claimable_job(agent_id)` | 优先取最早 `RUNNING`，否则取最早可认领 job |
| `get_running_room_id(agent_id)` | 取当前 `RUNNING` 房间 job 的 `ref_id` |
| `list_unfinished_room_ids(agent_id)` | 取全部未完成房间 job 的去重房间 ID 列表 |
| `get_agent_ids_with_unfinished_jobs(agent_ids)` | 批量查询存在未完成 job 的 `agent_id` 集合（`reconcile` 用） |
| `get_running_jobs(agent_id)` | 获取 `RUNNING` job 列表（重启恢复、`finish_job` 缺省定位用） |
| `transition_job_status(job_id, from, to, error_message?)` | 单条原子 CAS 状态迁移 |
| `transition_status_bulk(job_ids, from, to)` | 批量原子 CAS 状态迁移 |
| `transition_agent_jobs_status(agent_ids, from_statuses, to, error_message?)` | 按 Agent 列表批量状态迁移 |
| `update_job_data(job_id, patch)` | 合并非空字段到 `job_data` 并落库 |
| `update_job_status(job_id, status, error_message?)` | 直接更新状态 |
| `cancel_unclaimed_jobs_for_task(agent_task_id, error_message?)` | 任务进终态时取消未认领（`PENDING/NOTIFIED`）的 `TODO_TASK` job |
| `cancel_room_jobs_for_room(agent_id, room_id, error_message?)` | 控制房消息撤回时取消可认领（`PENDING/NOTIFIED/FAILED`）的房间 job |
| `delete_jobs_by_team(team_id)` | 清空团队数据时批量删除 |
| `job_room_id(job)` / `job_agent_task_id(job)` | 优先读 `ref_id`、兼容读 `job_data` 的载荷读取辅助函数 |

### `scheduleJobService`（`src/service/scheduleJobService.py`）

| 方法 | 说明 |
|------|------|
| `enqueue_room_job` / `enqueue_task_job` | 加锁去重入队（`TODO_TASK` 重复入队时刷新 `task_event_id`） |
| `get_job` / `claim_job` / `complete_job` / `fail_job` / `cancel_running_job` / `cancel_job` | 单条查询与原子 CAS 状态迁移 |
| `mark_remaining_notified` / `consume_pending_notifications` | 批量将 `PENDING` 迁为 `NOTIFIED` |
| `transition_agent_jobs_status` / `cancel_for_task` / `cancel_room_jobs` | 批量状态迁移与按任务/房间取消 |
