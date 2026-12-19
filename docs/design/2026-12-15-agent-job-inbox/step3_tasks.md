# Agent Job 收件箱（通知、队列、认领与显式确认）— 开发任务表（Step 3）

> **日期**：2026-12-20  
> **关联文档**：[step1_product.md](./step1_product.md) · [step2_technical.md](./step2_technical.md)

---

## 1. 依赖关系与实施顺序

```text
T1 状态枚举与 DAL ──► T2 调度层 ensure_job 与任务事件订阅
         │
         ├──► T3 上下文解耦与 Job 收件箱工具（list / claim / confirm）
         │             │
         ▼             ▼
         └────► T4 消费循环与队列驱动 TurnRunner 改造
                       │
                       ▼
                T5 Driver 适配与提示词 / 预设更新
                       │
                       ▼
                T6 既有测试与 Mock 迁移 + 新增测试验收
```

- **Phase 1（数据与调度底座）**：`T1` 先落地 `NOTIFIED` 状态与全量未完成口径；完成后 `T2`（事件生产侧）与 `T3`（工具消费侧）可并行推进。
- **Phase 2（执行核心与驱动适配）**：`T4` 将 `JobConsumer` 与 `AgentTurnRunner` 切换为队列驱动并接管 `ROOM_TURN_FINISH` 与续跑恢复；`T5` 同步三个 Driver 签名、提示词模板与预设文案。
- **Phase 3（回归与验收）**：`T6` 更新 `tool_schema_snapshot.json`、`mock_llm_server.py` 与既有 `finish_action` 用例，补齐全部新特性单测/集成测试并通过 `./scripts/run_tests.sh`。

---

## 2. 开发任务拆分

| 编号 | 任务 | 涉及文件 / 模块 | 关键交付物 | 依赖 |
|------|------|----------------|------------|------|
| **T1** | 状态枚举与 ScheduleJob DAL 扩展 | `src/constants.py`、`src/dal/db/gtScheduleJobManager.py` | `ScheduleJobStatus` 新增 `NOTIFIED`（无需 DB 迁移，`create_job` 保持默认 `PENDING`）；统一未完成口径为 `(PENDING, NOTIFIED, RUNNING, FAILED)`，同步更新 `has_pending_room_job`、`has_unfinished_room_job`（保假 idle 防线）、`get_first_unfinished_job`（排序改为纯 `id ASC`）、`get_agent_ids_with_unfinished_jobs`、`has_pending_collaboration_job`；`has_consumable_job` 改为委托 `has_unfinished_job`；新增 `has_unfinished_job`、`get_jobs_by_status`、`get_first_unclaimed_job`、`transition_status_bulk`、`refresh_task_data`、`cancel_unclaimed_jobs_for_task` | — |
| **T2** | 调度层 `ensure_job` 与任务事件订阅 | `src/service/schedulerService.py` | 抽出唯一创建/去重/拉起入口 `ensure_job(agent_id, job_type, task_data)`（命中未完成 job 仅刷新 `task_data["updated_at"]` / `latest_event`，仅 `PENDING` 且非 `FAILED` Agent 拉起消费协程）；`_on_room_status_changed` 改调 `ensure_job`；`startup()` 订阅 `TASK_CHANGED` 与 `TASK_EVENT_APPENDED`（`_unsubscribe()` 与 `_reset()` 同步退订）：终态任务（`DONE/CANCELLED`）取消未认领 job，过滤 `TaskStatus.PENDING`、`CLAIMED` 事件、纯文件夹移动及 `actor_id == current_owner_id` 自操作事件，其余状态按 `current_owner_id` 调 `ensure_job` | T1 |
| **T3** | 上下文解耦与 Job 收件箱工具 | `src/service/roomService/core.py`、`src/service/funcToolService/tools.py`、`src/service/agentService/toolRegistry.py`、`src/controller/agentController.py` | `ToolCallContext` 移除 `chat_room` 与 `schedule_job`；`ToolCategory.BASIC` 用 `list_jobs` / `claim_job` / `confirm_job` 替换 `finish_action`；实现 `list_jobs`（实时查房间名/任务标题组装 `source`/`summary`，按 `id ASC`）、`claim_job(job_id?)`（独占校验 + CAS 迁 `RUNNING` + 直接将房间未读消息或任务详情作为 `tool_result` 返回，明确处理 `synced_count == 0` 与 `_needs_task_attention == False`）、`confirm_job(job_id, confirm_no_need_talk=False)`（迁入原 `finish_action` 前置校验 + CAS 迁 `COMPLETED` + `ROOM_MESSAGE` 调 `handle_finish_request` 与私聊未读唤醒）；删除 `finish_action`；更新 `send_chat_msg` 返回文案；`wake_up_agent` 与 `AgentResumeHandler` 拉起前增加 `has_unfinished_job` 判定 | T1 |
| **T4** | 消费循环与队列驱动 TurnRunner 改造 | `src/service/agentService/jobConsumer.py`、`src/service/agentService/agentTurnRunner.py` | `JobConsumer.consume` 移除取 job / 认领 / 隐式 `COMPLETED`，改为按 `has_unfinished_job` 循环调 `run_queue_turn`；取消/异常作用于当前 `RUNNING` job；记录人工取消标记，取消退出时跳过末尾自动续起；兜底 `_check_and_schedule_collaboration_tasks` 改调 `ensure_job`。<br>`AgentTurnRunner` 移除 `_current_room` / `_current_job`（活动 `task_room_id` 现查当前 `RUNNING` job，人工取消遍历未完成房间 job 逐个收尾）；`run_queue_turn` 在新行动注入 `job_queue.j2`（带 `ROOM_TURN_BEGIN`）并批量 `PENDING → NOTIFIED`，续跑分支（`has_active_turn() == True`）先将之前被打断的 `FAILED` job 恢复回 `RUNNING`；安全边界（`_run_turn_loop` 开头）增加 `PENDING` job 注入 `job_notification.j2` 并迁 `NOTIFIED`；含成功 `confirm_job` 的批次在整批 tool 执行完毕后查队列，清空则写 `ROOM_TURN_FINISH` 并返回 `TURN_DONE`，`confirm_job` 失败返回 `TOOL_EXECUTE_FAILED_FINISH`；暴露 `all_jobs_confirmed()` | T2, T3 |
| **T5** | Driver 适配与提示词 / 预设更新 | `src/service/agentService/driver/base.py`、`nativeDriver.py`、`tspDriver.py`、`claudeSdkDriver.py`、`src/service/agentService/promptBuilder.py`、`prompts.py`、`src/service/agentService/templates/`、`assets/preset/role_templates/test_engineer.json` | `AgentDriver.run_task_turn` 改为 `run_queue_turn(turn_prompt)`；`nativeDriver` / `tspDriver` 去掉 `marks_turn_finish` 特判并更新 `hint_prompt`；`claudeSdkDriver` 移除 `room_id` 早退、移除 `_run_turn_sdk` / `_consume_response_stream` 的 `room` 参数与 `room.current_turn_has_content` 特判、更新文案与 `marks_turn_finish`，退出判定改为 `tool_name == "confirm_job" and await self.host.all_jobs_confirmed()`；新增 `job_queue.j2` 与 `job_notification.j2` 及对应 `promptBuilder` 构建函数；更新 `system_prompt.j2`、`task_turn.j2`、`turn_begin.j2`、`prompts.py` 及 `test_engineer.json` 中的 `finish_action` 文案 | T4 |
| **T6** | 既有测试与 Mock 迁移 + 新增测试验收 | `tests/fixtures/tool_schema_snapshot.json`、`tests/mock_llm_server.py`、`tests/unit/`、`tests/integration/` | 刷新工具 schema 快照与可见性基线；更新 `mock_llm_server.py` 及既有 `finish_action` / `JobConsumer` / `AgentTurnRunner` / `schedulerService` / 协作任务流与聊天流测试；按下方检查清单补齐全部新增单测与集成测试 | T5 |

---

## 3. 复用说明

1. **前置校验逻辑**：`confirm_job` 直接复用原 `finish_action` 中的房间发言校验（`room.has_spoken_in_turn(agent_id)` + `confirm_no_need_talk`）与协作任务持棒门禁（`_needs_task_attention` + `taskService.can_cancel`），不重写业务判断规则。
2. **房间消息与任务详情渲染**：`claim_job` 复用既有 `room.get_unread_messages`、`room.publish_read_status`、`promptBuilder.build_turn_update_prompt`、`taskService.claim_task`、`promptBuilder.build_task_turn_prompt` 及 `_build_task_stage_context` / `_build_latest_task_event_line`，仅将输出改为作为 `tool_result` 返回而非中途追加 `USER` history。
3. **轮次推进与私聊尾唤醒**：`confirm_job` 复用现有 `room.handle_finish_request(agent_id)` 与 `_wake_next_turn_if_unread(room)`，房间内部轮次状态机 `RoomScheduler` 保持不变。
4. **安全边界与防死循环机制**：新 job 运行中通知复用 `AgentHistoryStore.is_safe_for_immediate_insert()` 安全边界；`confirm_job` 失败保护与无行动重试复用既有 `TurnStepResult.TOOL_EXECUTE_FAILED_FINISH` / `LLM_OUTPUT_NO_ACTION` 和 `turn_setup.max_retries`。

---

## 4. 测试检查清单

### 4.1 单元测试（`./scripts/run_tests.sh tests/unit`）
- [ ] **DAL 状态与排序（`test_gt_schedule_job_manager.py`）**：`NOTIFIED` 状态全部纳入未完成查询（`has_pending_room_job`、`has_unfinished_room_job`、`get_first_unfinished_job`、`get_agent_ids_with_unfinished_jobs`、`has_pending_collaboration_job`）；`get_first_unfinished_job` 按纯 `id ASC` 混排；`has_unfinished_room_job` 仍保持脏数据返回 `True` 的防假 idle 语义；`has_consumable_job` 在首条为 `NOTIFIED` / `RUNNING` 时返回 `True`；`transition_status_bulk`、`refresh_task_data`、`cancel_unclaimed_jobs_for_task` 行为正确。
- [ ] **工具契约与校验（`test_job_inbox_tools.py` + `test_tool_schema_snapshot.py` + `test_tool_visibility_baseline.py`）**：
  - `list_jobs` 按 `id ASC` 返回未完成 job，排除 `COMPLETED / CANCELLED`，`source / summary` 准确。
  - `claim_job` 默认取最早未认领、支持显式指定 `job_id`；已有 `RUNNING` job 时拒绝；认领已取消/已完成/不属于自己的 job 返回明确原因；`ROOM_MESSAGE` 无新未读（`synced_count == 0`）返回可直接确认提示；`TODO_TASK` 接力棒已不在自己手上时认领成功并告知可直接确认。
  - `confirm_job` 仅允许确认本人 `RUNNING` job；`TODO_TASK` 仍在本人持棒活跃态时拒绝并给出 `advance/reject/hold/cancel` 指引，处理后确认成功；`ROOM_MESSAGE` 未发言未设 `confirm_no_need_talk=True` 时拒绝，已发言设 `confirm_no_need_talk=True` 时拒绝，通过后置 `COMPLETED` 并推进房间轮次。
  - 工具 schema 快照与可见性基线更新通过（`finish_action` 移除，三新工具为 `TOOL_ONLY` + `ToolCategory.BASIC`）。
- [ ] **TurnRunner 与 Consumer（`test_agent_turn_runner.py`、`test_job_consumer.py`）**：
  - 新行动开始注入 `job_queue.j2`（带 `ROOM_TURN_BEGIN`）并将 `PENDING → NOTIFIED`；运行中安全边界注入 `job_notification.j2`（不打断执行中的工具调用）并将新增 `PENDING → NOTIFIED`；同一条 job 不重复通知。
  - 含成功 `confirm_job` 的批次在整批 tool 执行完毕后查队列：队列清空则写入 `ROOM_TURN_FINISH` 并结束行动，未空则继续推进；并行 `tool_calls` 场景不提前截断导致悬空 `tool_call_id`。
  - `confirm_job` 失败返回 `TOOL_EXECUTE_FAILED_FINISH` 并计入 `failed_action_count`，超上限抛错防死循环。
  - 异常/进程重启将 `RUNNING → FAILED` 后，续跑分支（`has_active_turn() == True`）先将 `FAILED` 恢复回 `RUNNING`，随后 `confirm_job` 正常成功。
  - 人工停止（`cancel_current_turn`）取消当前 `RUNNING` job 并清理房间状态，退出循环时不因队列仍有其他 `PENDING/NOTIFIED` job 而自动原地重启。
  - `wake_up_agent` 与 `AgentResumeHandler` 在队列为空时不拉起消费协程。
- [ ] **Driver 适配（`test_native_driver.py`、`test_tsp_driver.py`、`test_sdk_do_send.py`）**：三个 Driver 均适配 `run_queue_turn`，无 `finish_action` 与 `room` 耦合残留。

### 4.2 集成测试（`./scripts/run_tests.sh tests/integration`）
- [ ] **调度事件链路（`test_scheduler_service`）**：7 类任务变化（创建指派、交棒、打回、评论、搁置、恢复、依赖满足）均通过 `ensure_job` 产生 job 并唤醒空闲 Agent；同一任务连续变化不堆叠、仅刷新 `task_data`；前置依赖未满足的 `PENDING` 任务、`CLAIMED` 事件、文件夹移动、`actor_id == current_owner_id` 自操作均不误产生 job；任务进入 `DONE / CANCELLED` 后未认领 job 自动置 `CANCELLED`，已认领的保持 `RUNNING`；`_unsubscribe` / `_reset` 退订干净无重复触发。
- [ ] **端到端多 job 协作流（`test_chat_flow`、`test_collaboration_task_flow`）**：单个行动连续处理「房间消息 + 协作任务」两条混排 job，逐一 `claim_job` → 处理 → `confirm_job`，队列清空后行动自动结束、房间轮次正常推进。
- [ ] **重启恢复（`test_persistence_service`）**：重启后存在未确认 job 的 Agent 自动拉起并顺利完成 `confirm_job`；队列为空的 Agent 不拉起。

### 4.3 全量回归
- [ ] 运行 `./scripts/run_tests.sh` 全量通过（unit + integration + lifecycle）。
