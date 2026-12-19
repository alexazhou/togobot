# 调度层与房间轮转简化方案（第一性原理梳理）

> **关联目录**：`docs/design/2026-12-15-agent-job-inbox/`
> **性质**：设计讨论沉淀（未实施，供后续立项或并入实施参考）

---

## 1. 核心诊断：为什么现状显得绕？

现状调度链路之所以散、补丁多，根因只有两个：

1. **在 `schedulerService` 侧**：把三件正交的事——**① 全局闸门**（能不能跑）、**② 业务状态到 `schedule_jobs` 的同步**（谁该干活）、**③ 拉起消费协程**（让 Agent 动起来）——揉成了多条各自为政的路径，导致启动期、运行期、消费收尾各有各的补建逻辑。
2. **在 `RoomScheduler` 侧**：把 **「房间成员」**（`gt_room.agent_ids`，含 `OPERATOR = -1`，决定谁在房间里、谁能发消息）直接当成了 **「可调度发言人」**（谁有 AI turn、会领 `schedule_job`）的轮转分母，又用 `handle_finish_request(other_id)` **「折射唤醒自己」**，长出了 7 处专门绕开 `OPERATOR` 的特殊分支。

---

## 2. 第一部分：`schedulerService` 的简化

### 2.1 现状的 4 条对齐路径

「谁当前需要干活」在 `rooms` 表（`speaker_index`）和 `agent_tasks` 表（`current_owner_id + status`）里已经存了一份，在 `schedule_jobs` 表里又镜像了一份。为了把两边对齐，系统里长出了 4 条补丁路径：

| # | 位置 | 触发时机 | 职责 |
|---|---|---|---|
| 1 | `schedulerService._on_room_status_changed(:115)` | 运行期房间事件 | 房间 `need_scheduling=True` 时去重 + 建 `ROOM_MESSAGE` job + 拉起 |
| 2 | `schedulerService._ensure_scheduling_room_jobs(:149)` | 启动 / 解封期 | 补齐 `state == SCHEDULING` 但缺 job 的房间（覆盖崩溃与 BLOCKED 窗口） |
| 3 | `schedulerService._on_task_changed / _on_task_event_appended` | 运行期任务事件 | 任务变化时去重 + 建 `TODO_TASK` job + 拉起 |
| 4 | `jobConsumer._check_and_schedule_collaboration_tasks(:100)` | 消费循环末尾 | 扫任务表补建 `TODO_TASK` job（覆盖事件丢失窗口） |

### 2.2 档位 A（不改表职责，本次范围内可做）：合一 `reconcile` + 闸门只控拉起

1. **闸门只控最后一步 `start_consumer_task()`，不拦截 `ensure_job` 落库**：
   - 现状：`_schedule_state != RUNNING` 时事件直接 return 丢弃（`schedulerService.py:120`），事后靠解封时全表扫描补建。
   - 改为：无论闸门是否 `RUNNING`，`ensure_job` 都照常去重并写入 `PENDING` job；只有最后一步「是否调用 `agent.start_consumer_task()`」看 `_schedule_state == RUNNING`。
   - 效果：BLOCKED 期间发生的房间消息和任务变化天然落库不丢失，解封时只需 `_start_agents_with_unfinished_jobs`。

2. **启动期与兜底合一为单个幂等对账函数 `reconcile(team_name=None)`**：
   - 扫 `state == SCHEDULING` 的房间 → 对当前发言人调 `ensure_job`。
   - 扫活跃协作任务（`status in (TODO, IN_PROGRESS, WAIT_REVIEW, REVIEWING)`）→ 对 `current_owner_id` 调 `ensure_job`；终态任务取消未认领 job。
   - 若 `_schedule_state == RUNNING`，批量拉起有未完成 job 且非 `FAILED` 的 Agent。
   - 效果：`start_scheduling()` 调一次 `reconcile()` 即可同时覆盖房间与任务的崩溃恢复，`jobConsumer._check_and_schedule_collaboration_tasks` 可从消费循环里移除，消费层不再反向依赖任务表。

收敛后 `schedulerService` 只剩 3 个核心职责函数：
- `ensure_job(agent_id, job_type, task_data)`：单点幂等建/刷 job + 按闸门拉起
- `reconcile(team_name=None)`：启动/重载期全量幂等对齐
- `start_schedule() / stop_schedule()`：开关全局闸门

### 2.3 档位 B（更彻底，需独立评估）：去掉异步 `messageBus` 做调度中转

`ChatRoom._append_message` 推进发言位、`taskService` 修改 `current_owner_id` 时，当下就在 async 上下文里，可以直接 `await schedulerService.ensure_job(...)`（甚至与状态落库同事务），而不必先发同步 `messageBus.publish`、再由订阅协程异步建 job。

- 这样「`rooms.turn_pos` 已落库但 `create_job` 尚未执行就崩溃」与「publish/subscribe 之间丢事件」两个故障窗口从根上消失。
- `messageBus` 退回纯通知职责（推前端 WebSocket），不再承担后台状态机流转。

---

## 3. 第二部分：`OPERATOR` 特殊分支的盘点与消除

### 3.1 现存 7 处 `OPERATOR / SpecialAgent` 特殊处理

| # | 文件与行号 | 现状代码 | 存在原因 |
|---|---|---|---|
| 1 | `roomScheduler.py:222` | `_should_skip`: `if current == OPERATOR_MEMBER_ID: return True` | `agent_ids` 含 `-1`，轮转指针扫到它必须跳过 |
| 2 | `roomScheduler.py:230` | `_should_stop`: `ai_ids = {aid for aid in agent_ids if aid != OPERATOR_MEMBER_ID}` | 判「所有 AI 均跳过」时要从分母剔除 `-1` |
| 3 | `roomScheduler.py:95` | `handle_finish_request` IDLE 分支：`caller_agent_id if caller != OPERATOR else None` | 配合 #5 的「折射唤醒」避免把 `-1` 记为上一发言人 |
| 4 | `roomScheduler.py:177` | `on_message`: `_last_speaker_id = sender_id if sender not in (OPERATOR, SYSTEM) else None` | 防止 Operator 发言被记为 `_last_speaker_id` |
| 5 | `agentTurnRunner.py:569-573` | `_wake_next_turn_if_unread`: 先找「房间内除自己外的另一成员，找不到回退 `OPERATOR`」，再调 `handle_finish_request(other_id)` | 借道「假装对方刚说完 → 跳过对方 → 落回自己」来唤醒自己 |
| 6 | `schedulerService.py:126` | `_on_room_status_changed`: `assert SpecialAgent.value_of(agent_id) is None` | 防御 #1 漏跳把 `-1` 派发出来 |
| 7 | `schedulerService.py:164` | `_ensure_scheduling_room_jobs`: `if SpecialAgent.value_of(turn_agent_id) is not None: continue` | 持久化恢复时若 `speaker_index` 指在 `-1` 上需跳过 |

### 3.2 两步消除法

#### 第一步：区分「房间成员」与「可调度 AI 发言人」

- **房间成员** `gt_room.agent_ids`（含 `OPERATOR = -1`）：只管「谁在房间里、谁能发消息」——保持不变。
- **可调度发言人**：`RoomScheduler` 的轮转只针对 `aid > 0` 的 AI 成员（或 `_should_skip` 统一为 `current <= 0 or current == self._last_speaker_id`）。
  - 一旦轮转候选恒 `> 0`：
    - #1（特判 `OPERATOR`）、#2（剔除 `OPERATOR` 算 `ai_ids`）、#6、#7 直接合流为一条规则：「非正整数 ID 不参与 AI 轮转」。
    - #4（`on_message` 判断 `sender not in (OPERATOR, SYSTEM)`）直接简化为 `self._last_speaker_id = sender_id`——因为 `current > 0` 永远不会等于 `-1` 或 `-2`，判不判结果完全一致。

#### 第二步：用直指目标的 `wake_for_agent(agent_id)` 替代「折射唤醒」

`_wake_next_turn_if_unread`（`agentTurnRunner.py:545-573`）的真实意图只有一句话：

> 「我（`agent_id`）刚结束本轮，发现这个处于 `IDLE` 的私聊房里还有别人发给我的未读消息，请把房间重新切回 `SCHEDULING` 并把发言位指给我。」

现状之所以写出 25 行注释和 #3/#5 两处特判，是因为它复用了 `handle_finish_request(other_id)`——假装是「对面那个人请求结束」，靠跳过对面那个人折射回自己。

直接改为显式方法 `room.wake_for_unread(agent_id)`：
- 前置条件不变：`room.room_type == PRIVATE and room.state == IDLE and await room.has_unread_messages(agent_id)`。
- 动作：将房间切为 `SCHEDULING`、`_round_count = 0`、`_current_speaker_index` 直接定位到 `agent_id` 在 `agent_ids` 中的下标，持久化并 `publish_status(agent_id, need_scheduling=True)`。
- 效果：`handle_finish_request` 里的 `if self._state == RoomState.IDLE` 整段分支（`roomScheduler.py:87-106`，含 #3）与 `agentTurnRunner.py:569-573` 的 `other_id` 推导（#5）一起删除，`handle_finish_request` 只做它名字说的事——「当前发言人结束本轮发言」。
