# 调度任务重命名（schedule task → job）

> **生效文档（当前代码以此为准）。** 0.4.2-beta1 起，Agent 调度侧的命名统一为 `job`；协作任务侧保持 `task` 不动。
> 本文描述改名后的当前对外符号现状与历史迁移背景。

## 1. 为什么要区分 job / task

本仓有两套长得很像的「任务」概念：

| 概念 | 含义 | 归属 |
|------|------|------|
| **调度 job**（本次改名对象） | scheduler 投递给 Agent 的一次执行单元，Agent 消费它就跑一个 turn | `GtScheduleJob` / `gtScheduleJobManager` / `scheduleJobService` / `schedulerService` |
| **协作 task**（保持不变） | Agent 之间结构化的协作任务，有标题/描述/执行人/验收人/状态机 | `GtAgentTask` / `gtAgentTaskManager` / `taskService` / `TaskStatus` |

旧命名里两者都叫 task（`GtScheculeTask` 甚至带个拼写错的 `schecule`），读代码时极易混淆：
`task.task_type` 到底指调度类型还是协作任务类型？`create_task` 是建调度记录还是建协作任务？
本次改名把调度侧彻底切成 `job`，让「job = 执行单元」「task = 协作任务」在全仓一眼可辨。

## 2. 现行符号现状（调度侧）

### 2.1 数据层

定义在 `src/model/dbModel/gtScheduleJob.py` 与 `src/constants.py`：

| 旧 | 当前实现 |
|----|----------|
| 表 `schecule_tasks` | 表 `schedule_jobs` |
| 列 `task_type` | 列 `job_type` |
| 列 `task_data`（0.4.2-beta1 曾暂留） | 列 `job_data`（`ScheduleJobData` 结构化 JSON）+ 索引列 `ref_id`（对应 `room_id` / `agent_task_id`） |
| 索引 `idx_schecule_tasks_agent_status` | 索引 `(agent_id, status)`、`(agent_id, job_type, ref_id)`、`(job_type, ref_id)` |
| 模型文件 `model/dbModel/gtScheculeTask.py` | `model/dbModel/gtScheduleJob.py` |
| 模型类 `GtScheculeTask` | `GtScheduleJob`（载荷类 `ScheduleJobData`） |
| Manager 文件 `dal/db/gtScheculeTaskManager.py` | `dal/db/gtScheduleJobManager.py` |
| Manager 单例 `gtScheculeTaskManager` | `gtScheduleJobManager` |
| 枚举 `AgentTaskType` | `ScheduleJobType` |
| 枚举 `AgentTaskStatus` | `ScheduleJobStatus`（`PENDING / NOTIFIED / RUNNING / COMPLETED / FAILED / CANCELLED`） |

`ScheduleJobData` 当前包含 `room_id`、`agent_task_id`、`task_event_id` 三个可选整数字段；`ref_id` 冗余存储房间 ID 或协作任务 ID，便于按 `(agent_id, job_type, ref_id)` 和 `(job_type, ref_id)` 直接走索引查询。

### 2.2 Manager 方法（`src/dal/db/gtScheduleJobManager.py`）

早期重命名时的部分旧查询方法（`has_pending_room_job`、`has_consumable_job`、`has_pending_collaboration_job`）已在后续队列模型演进中移除，当前实际对外方法如下：

| 类别 | 当前方法 / 辅助函数 |
|------|---------------------|
| 创建 / 查询 | `create_job`、`get_job`、`get_first_unfinished_job`、`has_unfinished_job`、`has_unfinished_room_job`、`get_jobs_by_status`、`get_first_unclaimed_job`、`find_unfinished_job`、`get_next_claimable_job`、`get_running_room_id`、`list_unfinished_room_ids`、`get_agent_ids_with_unfinished_jobs`、`get_running_jobs` |
| 状态 / 数据更新 | `transition_job_status`、`transition_status_bulk`、`transition_agent_jobs_status`、`update_job_data`、`update_job_status` |
| 取消 / 清理 | `cancel_unclaimed_jobs_for_task`、`cancel_room_jobs_for_room`、`delete_jobs_by_team` |
| 载荷读取辅助 | `job_room_id(job)`、`job_agent_task_id(job)` |

### 2.3 服务层

0.4.2-beta1 曾将 `AgentTaskConsumer` 改名为 `JobConsumer`（`jobConsumer.py`）、`ToolCallContext.schedule_task` 改名为 `schedule_job`、`AgentTurnRunner._current_task` 改名为 `_current_job`。在后续架构重构中，这些过渡符号已进一步收敛与移除：

| 早期符号 | 当前架构现状 |
|----------|--------------|
| `JobConsumer` / `jobConsumer.py` / `Agent.job_consumer` | 已移除；调度循环归属 `schedulerService._agent_workers` 协程池，单次执行由 `Agent.process_job(job)` → `AgentTurnRunner.process_job(job)` 承担 |
| 队列去重与状态迁移逻辑 | 收敛至零业务依赖的 `src/service/scheduleJobService.py` |
| `ToolCallContext.schedule_job` | 已移除；`ToolCallContext`（`src/service/roomService/core.py`）仅保留 `agent_id`、`team_id`、`tool_name`，房间与 job 由工具按 `agent_id` 现查 DB |
| `AgentTurnRunner._current_job` | 已移除；TurnRunner 仅维护 `_current_task_room_id` 供活动 metadata 使用 |

### 2.4 明确**不改**的符号

这些也是 `task`，但语义正确、或属外部契约、或属 Python / 工具标准 API，保持不变：

- `GtAgentTask` / `gtAgentTaskManager` / `taskService` / `TaskStatus` / `agent_task_id`（协作任务侧）
- 工具名 `create_task` / `get_task_detail` / `list_tasks` / `update_task`，以及 `AgentTasksHandler`
- `asyncio.create_task`（标准库）
- `_run_turn_loop`（运行时保留 turn 语义；单次入口现为 `process_job`，中断入口现为 `abort_execution`）
- 枚举**值名** `TODO_TASK`（保留历史叫法，避免存量数据 UPDATE）

## 3. 迁移历史

### 3.1 0018 迁移脚本

`assets/migrate/0018_rename_schecule_tasks_to_schedule_jobs.sql`：

```sql
BEGIN;
ALTER TABLE schecule_tasks RENAME TO schedule_jobs;
ALTER TABLE schedule_jobs RENAME COLUMN task_type TO job_type;
DROP INDEX IF EXISTS idx_schecule_tasks_agent_status;
CREATE INDEX IF NOT EXISTS idx_schedule_jobs_agent_status ON schedule_jobs (agent_id, status);
COMMIT;
```

要点：

- **显式 `BEGIN;` / `COMMIT;`**，保证 SQLite 事务原子回滚（由 `tests/unit/test_migration_0018.py` 覆盖）。
- **无数据 UPDATE**，枚举值名 `TODO_TASK` 未变。
- **不建兼容视图 / 触发器**，降级需回滚迁移。
- 后续迁移在此基础上进一步引入了 `ref_id` 列并将 `task_data` 演进为 `job_data`。

## 4. 验证口径

调度侧旧命名在 `src/` 与 `tests/` 中保持归零（迁移单测 `test_migration_0018.py` 例外）：

```text
schecule / GtScheculeTask / gtScheculeTaskManager / AgentTaskType / AgentTaskStatus
AgentTaskConsumer / agentTaskConsumer / task_consumer / JobConsumer / jobConsumer / schedule_task / .task_type
```

同时确保协作任务侧符号（`GtAgentTask`、`gtAgentTaskManager`、`AgentTasksHandler`、`create_task`）与标准库 `asyncio.create_task` 不被误改。

## 5. 相关文档

- `docs/tech/04_agent/task_lifecycle.md` — job 生命周期（状态流转 / Worker 循环 / 恢复）
- `docs/tech/04_agent/scheduling_logic.md` — 房间状态机与调度链路
- `docs/tech/04_agent/driver_architecture.md` — Driver、Agent、TurnRunner 与 InferEngine 的分工
- `docs/tech/04_agent/task_driven_wakeup_design.md` — **历史归档**，早期任务驱动唤醒提案
- `docs/tech/04_agent/turn_runner_as_driver_host.md` — **历史方案快照**，符号已过时，仅供追溯
