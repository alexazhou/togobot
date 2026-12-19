# Agent Job 收件箱 - 技术文档

> **关联文档**：[产品文档](./step1_product.md) · [开发任务表](./step3_tasks.md)

## 1. 核心转变

现状是**系统替 Agent 取一条 job、定死这次行动的形态、跑完自动标完成**；新方案把这三个动作全部交还给 Agent：

| 维度 | 现状 | 新方案 |
|---|---|---|
| 谁取 job | `JobConsumer.consume()` 取最早一条、置 `RUNNING`（`jobConsumer.py:161-181`） | Agent 调 `claim_job` 自己认领 |
| 一次行动的范围 | 绑定单条 job：`run_task_turn(job)` 定死 `_current_room` / `_current_job`（`agentTurnRunner.py:408-436`） | **一次行动 = 清空整个队列**：去掉 `_current_room` / `_current_job`，消息与任务详情由 `claim_job` 作为工具结果返回 |
| 谁标完成 | `run_task_turn` 返回即置 `COMPLETED`（`jobConsumer.py:212`） | 只能由 `confirm_job` 前置校验通过后置 `COMPLETED` |
| 行动何时结束 | 工具带 `marks_turn_finish`（`finish_action`） | `confirm_job` 成功后查队列，无未完成 job 即结束；删除 `finish_action` |
| 任务如何产生 job | 仅消费循环末尾扫一次（`jobConsumer.py:100-118`） | 订阅任务事件实时产生，消费循环末尾保留作兜底 |

```
事件（房间状态变化 / 7 类任务变化）
  │
  ▼
schedulerService.ensure_job  ──去重──→ 新建 job(PENDING) 或刷新已有 job 的 task_data
  │
  ├─ Agent 未运行 ──→ start_consumer_task() ──→ turn 开始注入队列概览（PENDING → NOTIFIED）
  └─ Agent 运行中 ──→ 下一个安全边界注入新 job 提示（PENDING → NOTIFIED）
                                │
                                ▼
              ┌─── Agent 调 list_jobs / claim_job ───┐
              │   状态 → RUNNING；返回该房间未读 / 任务详情   │
              │                   │                            │
              │          Agent 发消息 / update_task            │
              │                   │                            │
              │          Agent 调 confirm_job                  │
              │     前置校验通过 → COMPLETED（房间推进轮次）   │
              └───────── 队列仍有未完成 job ────────────────────┘
                                │ 队列清空
                                ▼
                            行动结束
```

---

## 2. 状态模型

`schedule_jobs` **表结构不变**，只在 `ScheduleJobStatus` 新增已通知态 `NOTIFIED`（`EnumField` 存枚举 `name` 字符串，`base.py:163-166`，无需 DB 迁移；`create_job` 默认值保持 `PENDING`，存量 `'PENDING'` 行天然兼容）：

```mermaid
stateDiagram-v2
    direction LR
    [*] --> PENDING: create_job
    PENDING --> NOTIFIED: 投递（turn 开始 / 安全边界注入提示）
    PENDING --> RUNNING: claim_job
    NOTIFIED --> RUNNING: claim_job
    FAILED --> RUNNING: claim_job（重跑）
    RUNNING --> COMPLETED: confirm_job
    RUNNING --> FAILED: 异常 / 重启打断
    RUNNING --> CANCELLED: 人工停止
    PENDING --> CANCELLED: 任务进终态
    NOTIFIED --> CANCELLED: 任务进终态
```

- **为什么用状态而不用时间戳列**：`PENDING → NOTIFIED → RUNNING → COMPLETED` 是严格单向链，分别对应「已创建未通知 → 已通知待认领 → 处理中 → 已确认」四个语义，加列只会制造第二份真相。结果说明写在任务事件（`agent_task_events.content`）或房间消息（`gt_room_messages`）里，job 表不存。
- **「未完成 job」的统一定义**：`status in (PENDING, NOTIFIED, RUNNING, FAILED)`。下面所有去重、拉起、续起、结束判定都用这一个口径。

---

## 3. 按生命周期的设计

### 3.1 产生：两路事件汇入 `ensure_job`

`schedulerService.ensure_job(agent_id, job_type, task_data)` 是创建 job 的唯一入口：

1. **去重**：按 `(agent_id, room_id)` 或 `(agent_id, agent_task_id)` 查未完成 job（房间含 `FAILED`）。命中则只刷新 `task_data`，不新建、不重复通知；未命中则 `create_job`（初始状态 `PENDING`）。
2. **拉起判定**：仅当 `job.status == PENDING`、Agent 非 `FAILED`、消费协程未运行、且该 Agent 有未完成 job 时，调 `agent.start_consumer_task()`。

**两路事件源**：

- **房间消息**（现有 `ROOM_STATUS_CHANGED`）：`_on_room_status_changed` 改为调 `ensure_job`；启动期阶段 1b `_ensure_scheduling_room_jobs`（`schedulerService.py:166`）的去重同步使用扩为 `PENDING / NOTIFIED / RUNNING / FAILED` 的 `has_pending_room_job`（否则已认领或已通知的房间 job 在热重载时会被重复补建）。**房间内部轮次状态机 `RoomScheduler` 完全不变**。
- **协作任务**（新增订阅）：`schedulerService.startup()` 同时订阅 `TASK_CHANGED` 与 `TASK_EVENT_APPENDED`（`_unsubscribe()` 与 `_reset()` 同步退订，避免热重载/测试残留重复订阅）——**两个都要订**，因为评论（`action="comment"`）只发 `TASK_EVENT_APPENDED`（`taskService.py:1401`），不发 `TASK_CHANGED`。
  - 任务为 `DONE / CANCELLED`：把该任务名下**未认领**（`PENDING / NOTIFIED`）的 job 置 `CANCELLED`；已认领的保持 `RUNNING`，让 Agent 自己 `confirm_job` 收尾。
  - **过滤非触发事件**：
    1. 排除 `TaskStatus.PENDING`（前置依赖未满足的任务在依赖满足转 `TODO` 前不派发 job，防止 `create_task` 带未完成依赖时误唤醒）；
    2. 忽略 `action_type == CLAIMED` 的系统认领事件与纯文件夹移动（`move_task_folder` 发出的无状态/无 owner 变更的 `TASK_CHANGED`）；
    3. 排除 `actor_id == task.current_owner_id` 的自操作事件（如自己 `hold` / 自己 `comment`），防止异步事件晚于 `confirm_job` 到达导致自触发死循环。
  - 其余活跃/搁置状态：取事件之后的 `task.current_owner_id`（唯一真值，`taskService.py:360-366`），排除 `None` 与 `SpecialAgent`，调 `ensure_job`（刷新 `task_data["updated_at"]` / `task_data["latest_event"]` 摘要标记「任务有更新」；`list_jobs` 展示的 `source` / `summary` 实时查房间名与任务标题，避免改名过时）。创建指派、交棒、打回、评论、搁置、恢复、依赖满足七类变化全部归到这一条。
  - `jobConsumer._check_and_schedule_collaboration_tasks`（`:100-118`）保留在消费循环末尾作进程崩溃丢事件的兜底，内部改调 `ensure_job`。

### 3.2 投递：把 `PENDING` 告知 Agent 并迁为 `NOTIFIED`

**状态迁移必须由实际注入提示的一方完成**，创建方不能提前把 `PENDING` 改写成 `NOTIFIED`——否则运行中的 turn loop 按 `status == PENDING` 查新 job 时什么都查不到，通知永远不会注入。

两处注入点：

1. **turn 开始**（进入 `_run_turn_loop` 之前）：
   - **新行动**（`not self._history.has_active_turn()`）：查全部未完成 job 构造队列概览（`job_queue.j2`），带 `ROOM_TURN_BEGIN` 标签写入 history，并把其中的 `PENDING` 批量迁为 `NOTIFIED`。
     - 必须在循环外做：history 为空时 `is_safe_for_immediate_insert()` 返回 False（`agentHistoryStore.py:412-414`），进不了安全边界；且缺 `ROOM_TURN_BEGIN` 会让 `has_active_turn()`（`:401-402`）判不出 turn 已开始。
   - **异常/重启续跑**（`self._history.has_active_turn()` 为 `True`）：不重复注入 `job_queue.j2`；若该 Agent 存在之前被打断置为 `FAILED` 的 job（`jobConsumer.py:207` 或 `persistenceService.py:56`），先将其原子恢复回 `RUNNING` 再进入 `_run_turn_loop`，避免续跑完成后调 `confirm_job` 因状态不是 `RUNNING` 而被永久拒绝。
2. **运行中安全边界**（`_run_turn_loop` 每步开头，`agentTurnRunner.py:596`，与单聊 immediate 消息并列）：查 `status == PENDING` 的 job，有则构造新 job 提示（`job_notification.j2`，`USER` 角色、不带 `ROOM_TURN_BEGIN`）写入 history，并批量迁为 `NOTIFIED`。

### 3.3 认领：`claim_job` 取代消费循环认领 + 去掉 `_current_room`

一次行动要跨多条不同来源的 job，「turn 开始时绑死一个房间 / 一条 job」的前提不再成立。因此：

- **删除消费循环里的取 job 与认领**（`jobConsumer.py:161-181`），循环退化为 `while has_unfinished_job(agent_id): await run_queue_turn()`。
- **删除 `AgentTurnRunner._current_room` / `_current_job`** 及 `ToolCallContext.chat_room` / `schedule_job`，`ToolCallContext.team_id` 直接取 `gt_agent.team_id`。原 `_current_room` 的三处用途改为按需现算：
  1. 活动记录 `task_room_id`（`agentTurnRunner.py:219`）：从当前 `RUNNING` job 的 `task_data["room_id"]` 取，无则 `None`。
  2. 人工停止收尾 `cancel_current_turn()` + `persist_state()`（`:290-297`）：遍历该 Agent 未完成房间 job 涉及的房间逐个收尾（防止停止发生在 `claim_job` 之前、场上还没有 `RUNNING` job）。
  3. `execute_pending_tools()` / `_run_tool_to_item`（`:1084,1200`）：去掉 `room` 参数（没有任何工具再读它）。

**`claim_job(job_id?)` 执行步骤**：

1. 若该 Agent 已有 `RUNNING` job，拒绝并提示先 `confirm_job`（同一时刻只处理一条）。
2. 未传 `job_id` 则按 `id ASC` 取最早一条 `PENDING / NOTIFIED / FAILED`；校验归属与状态后原子 CAS 迁为 `RUNNING`。
3. **按 job 类型组装 `tool_result` 返回**（**不**在工具执行中途往 `_history` 追加 `USER` 消息，避免并行 `tool_calls` 出现 `TOOL → USER → TOOL` 破坏 OpenAI/Anthropic 协议；因此也无需 `ToolCallContext.on_job_claimed` 回调）：
   - `ROOM_MESSAGE`：拉取该房间未读消息、推进读游标、广播读状态并记 `MESSAGE_RECEIVED` 活动，把格式化后的未读消息直接作为 `claim_job` 的返回内容（`promptBuilder` 已将图片附件渲染为纯文本，无多模态阻塞）。若 `synced_count == 0`（如消息已在运行中通过单聊 immediate 注入读过），仍认领成功，明确告知「该房间当前无新增未读消息，如无需补充发言可直接 `confirm_job(job_id=..., confirm_no_need_talk=True)`」。
   - `TODO_TASK`：调 `claim_task`（把 `TODO` 置为 `IN_PROGRESS`）、记 `TASK_RECEIVED` 活动，把任务详情 prompt 直接作为 `claim_job` 的返回内容。若此时 `_needs_task_attention(task)`（`agentTurnRunner.py:330-346`）已为 False（接力棒不在本人手上 / 已搁置 / 已终态），认领仍成功，返回结果直接告知「该任务当前无需你处理，可直接 `confirm_job`」。

### 3.4 确认：`confirm_job` 是进入 `COMPLETED` 的唯一路径

删除 `jobConsumer.py:212` 的「turn 返回即 `COMPLETED`」。`confirm_job(job_id, confirm_no_need_talk=False)` 执行步骤：

1. 校验 job 归属本人且 `status == RUNNING`。
2. **前置条件校验**（从原 `finish_action` 原样迁入，`tools.py:2947-3022`）：
   - `TODO_TASK`：若 `_needs_task_attention(task)` 仍为 True，拒绝并返回 `advance / reject / hold / cancel` 四条出路指引。
   - `ROOM_MESSAGE`：从 `job.task_data["room_id"]` 取房间，校验 `room.has_spoken_in_turn(agent_id)` 与 `confirm_no_need_talk`（未发言且未声明不发言 → 拒绝；已发言却传 `confirm_no_need_talk=True` → 拒绝）。
3. 原子 CAS 迁为 `COMPLETED`。
4. **若为 `ROOM_MESSAGE`，推进房间轮次**：调 `room.handle_finish_request(agent_id)` + `_wake_next_turn_if_unread(room)`（原 `finish_action` 在 `tools.py:3025` 与 `agentTurnRunner.py:484` 做的事；`finish_action` 下线后必须由这里接管，否则房间会永久停在该 Agent 的 turn 上）。

### 3.5 结束与续起：由队列是否为空驱动

- **行动结束与 `ROOM_TURN_FINISH`**：
  - 不使用静态 `marks_turn_finish`；当某批 `tool_calls` 包含成功的 `confirm_job` 时，**等该批全部 tool 执行完毕后**再检查 `has_unfinished_job(agent_id)`——队列已空则写入 `ROOM_TURN_FINISH` 并结束行动，未空则继续循环（天然避免并行 tool calls 留下悬空 `tool_call_id`）。
  - **`confirm_job` 失败保护**：`confirm_job` 执行失败时返回 `TurnStepResult.TOOL_EXECUTE_FAILED_FINISH`，沿用 `failed_action_count` 重试上限防死循环；队列非空而连续不调工具时沿用 `LLM_OUTPUT_NO_ACTION` 重试上限后转 `FAILED`（`agentTurnRunner.py:615-627`）。
- **自动续起与人工停止保护**：
  - `has_consumable_job`（`gtScheduleJobManager.py:128-136`）现状只在首条为 `PENDING` 时返回 True，`NOTIFIED / RUNNING` 不触发续起——改为直接调 `has_unfinished_job`，保证已通知或处理中的 job 在 Agent 正常退出但仍有新 job 到达时会被重新拉起。
  - **人工停止不自动续起**：`JobConsumer.consume()` 需记录本次循环因人工取消退出（如 `cancelled_by_user = True`），取消退出时跳过末尾的 `has_unfinished_job` 自动续起检查，防止操作者点「停止」后因队列里还有其他 `PENDING/NOTIFIED` job 而立刻原地重启。
- **拉起前提统一**：`wake_up_agent`（`tools.py:1463`）与 FAILED 恢复（`agentController.py:310`）在 `start_consumer_task()` 前加 `has_unfinished_job` 判定，满足「队列空不拉起」。
- **driver 适配**：`AgentDriver.run_task_turn(job, synced_count)`（`driver/base.py:110`）改为无 job 入参的 `run_queue_turn(turn_prompt)`。`nativeDriver` / `tspDriver` 由 host 跑 loop（`host_managed_turn_loop=True`），同步签名、去掉 `marks_turn_finish=function_name == "finish_action"` 并更新 `hint_prompt` 文案；`claudeSdkDriver` 自己跑 loop，需去掉 `room_id` 早退（`claudeSdkDriver.py:160-163`）、去掉 `_run_turn_sdk` 与 `_consume_response_stream` 的 `room` 参数及 `:269` 的 `room.current_turn_has_content` 特判、更新 `:40, 43` 文案与 `:100` `marks_turn_finish`，并将 `:231` 的 `if tool_name == "finish_action"` 改为 `if tool_name == "confirm_job" and await self.host.all_jobs_confirmed()`。

---

## 4. 工具与提示词变更

| 工具 | 参数 | 说明 |
|---|---|---|
| `list_jobs` | 无 | 返回本人未完成 job 列表 `[{id, job_type, source, summary, status, created_at}]`，按 `id ASC` |
| `claim_job` | `job_id?` | 认领一条 job（默认最早未认领），直接返回对应房间未读或任务详情 |
| `confirm_job` | `job_id`, `confirm_no_need_talk?` | 前置校验通过后置 `COMPLETED`；房间 job 推进轮次 |

三个工具均为 `ToolVisibility.TOOL_ONLY`；删除 `finish_action`。

**提示词与预设**：新增 `job_queue.j2`（turn 开始队列概览）与 `job_notification.j2`（运行中新 job 提示）；`system_prompt.j2`、`task_turn.j2`、`turn_begin.j2`、`prompts.py:8`、`send_chat_msg` 返回文案及 `assets/preset/role_templates/test_engineer.json` 中的 `finish_action` 全部改为 `claim_job` / `confirm_job` 口径。

---

## 5. 改动落点清单

供实现与排查核对（尤其是 `NOTIFIED` 状态过滤——**漏一处会让已通知但未认领的 job 被当成已完成**）：

| 文件 | 改动 |
|---|---|
| `src/constants.py:472` | `ScheduleJobStatus` 新增 `NOTIFIED` |
| `src/dal/db/gtScheduleJobManager.py` | ① `create_job(:18)` 保持默认 `PENDING` 不变；② `has_pending_room_job(:35)`、`has_unfinished_room_job(:96，勿破假 idle 防线)`、`get_first_unfinished_job(:121，排序改 id ASC)`、`get_agent_ids_with_unfinished_jobs(:155)`、`has_pending_collaboration_job(:173)` 的状态列表全部加入 `NOTIFIED`；③ `has_consumable_job(:128)` 改为 `has_unfinished_job`；④ 新增 `has_unfinished_job`、`get_jobs_by_status`、`get_first_unclaimed_job`、`transition_status_bulk`、`refresh_task_data`、`cancel_unclaimed_jobs_for_task` |
| `src/service/schedulerService.py` | 抽出 `ensure_job`；订阅 `TASK_CHANGED` 与 `TASK_EVENT_APPENDED`（`_unsubscribe` / `_reset` 同步退订）并过滤 `PENDING` / `CLAIMED` / 文件夹移动 / 自操作事件；`_on_room_status_changed(:115)` 改调 `ensure_job` |
| `src/service/agentService/jobConsumer.py` | `consume(:133)` 删除取 job、认领（`:161-181`）与隐式 `COMPLETED`（`:212`），改为按 `has_unfinished_job` 调 `run_queue_turn`；取消/异常（`:199,207`）改为作用于当前 `RUNNING` job；人工取消退出时跳过末尾自动续起；兜底扫描（`:100`）改调 `ensure_job` |
| `src/service/agentService/agentTurnRunner.py` | 去掉 `_current_room` / `_current_job`；`run_task_turn` 改为 `run_queue_turn`（新行动注入 `job_queue.j2` 并 `PENDING → NOTIFIED`，续跑分支将 `FAILED` 恢复回 `RUNNING`）；安全边界（`:596`）增加 `PENDING` job 注入；含成功 `confirm_job` 的批次在整批 tool 执行完毕后查队列，清空则写 `ROOM_TURN_FINISH` 结束；`confirm_job` 失败返回 `TOOL_EXECUTE_FAILED_FINISH`；暴露 `all_jobs_confirmed` |
| `src/service/agentService/driver/` | `base.py:110`、`nativeDriver.py:9,29,47`、`tspDriver.py:38,42,670,701`、`claudeSdkDriver.py:40,43,100,159,231,238,262,269,288,297,335` 同步 `run_queue_turn` 签名、更新文案并去掉 `finish_action` / `room` 耦合 |
| `src/service/agentService/toolRegistry.py:44` | `ToolCategory.BASIC` 用 `list_jobs` / `claim_job` / `confirm_job` 替换 `finish_action` |
| `src/service/roomService/core.py:33` | `ToolCallContext` 去掉 `chat_room` / `schedule_job`（无需 `on_job_claimed` 回调） |
| `src/service/funcToolService/tools.py` | 新增 `list_jobs` / `claim_job` / `confirm_job`；删除 `finish_action(:3025)`；更新 `send_chat_msg(:3020)` 文案；`wake_up_agent(:1477)`（及 `agentController.py:319`）拉起前加 `has_unfinished_job` 判定 |
| `src/service/agentService/prompts.py` & `templates/` & `assets/preset/role_templates/test_engineer.json` | 新增 `job_queue.j2` / `job_notification.j2`；替换所有 `finish_action` 文案为 `claim_job` / `confirm_job` |
