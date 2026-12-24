# 控制房间待读消息撤回 — 技术方案（Step 2）

> **日期**：2026-12-25  
> **关联产品方案**：[step1_product.md](./step1_product.md)

---

## 1. 总体方案

在现有房间消息存储、调度与前端实时同步链路之上增量实现，严格遵守 `controller -> service -> dal -> model -> util` 四层架构：

```text
前端 PendingMessageDock（4 处挂载点）
  │ POST /rooms/{room_id}/messages/{msg_id}/recall.json
  ▼
RecallMessageHandler（校验房间存在/就绪/CONTROL 标签）
  │
  ▼
ChatRoom + RoomMessageStore（互斥锁内校验未读并先删 DB 再删内存，记录审计日志）
  ├─▶ 仍有未读：保持 SCHEDULING 与现有调度任务不变
  └─▶ 无剩余未读：CAS 取消未认领 ROOM_MESSAGE job → 记入 skipped 收敛退回 IDLE 并 persist_state → 并发新消息复检
  │
  ▼
MessageBusTopic.ROOM_MSG_REMOVED → wsController 广播 event="message_removed"（附带最新消息摘要与权威未读数）
  └─▶ 前端更新消息流、会话列表预览/未读数，并按需回填草稿
```

---

## 2. 后端技术方案

### 2.1 接口与准入校验（HTTP 400）
- **HTTP 接口**：`POST /rooms/<room_id>/messages/<msg_id>/recall.json`。
- **分层校验**（统一通过 `assertUtil` / `TogoException` 返回 HTTP 400 + 精确 `error_code`）：
  - **Controller 层**：房间存在（`room_not_found`）、房间已就绪（`room_not_ready`）、房间带 `CONTROL` 标签（`room_recall_not_supported`）。
  - **Store 层**：消息存在且属于当前房间（`message_not_found`）、发送者不是 Operator 或房内不存在 AI 接收方（`message_recall_forbidden`）、对所有 AI 接收方均满足 `msg.seq >= agent_read_seq`（`message_already_read`）。
- **窗口外兜底**：当房间消息积压超过内存窗口（`WINDOW_SIZE = 100`）时，Store 先查内存、未命中则按 `id` 查 DB，并强制自校验 `msg.room_id == room.room_id`（防跨房探测）。

### 2.2 存储一致性、并发控制与日志
1. **锁范围明确**：在 `RoomMessageStore` 引入实例级异步锁，必须由 **`_collect_unread(advance=True)`（含越窗 DB 补读期间）** 与 **撤回的「准入判定 + 删 DB/内存」**、**立即引导** 共同持有；`scheduleJobService.claim_job` 不进此锁（由其自身 DB 状态 CAS 决定唯一赢家）。
2. **先删 DB 再删内存**：持锁状态下先物理删除 `room_messages` 行（不删 `resources` 附件记录），成功后再从内存窗口移除（消息在窗口外时内存未命中视为正常）。
3. **审计日志**：界面「无痕」不代表日志无痕，DB 物理删除成功后输出一条 `logger.info`（记录 `room_id`、`message_id`、`seq`、`operator_id` 及是否带附件）。
4. **`_next_seq` 跨重启下界**：物理删除不重排已有 `seq`。由于 Operator 游标（`"-1"` 键，从未打开房间时为 `None` 按 `0` 处理）在 `ChatRoom.inject_runtime_state()` 时已拆出而不进 `RoomMessageStore`，恢复时须由 `ChatRoom` 将 `operator_read_index ?? 0` 作为下界传给 `RoomMessageStore.inject(..., next_seq_floor=...)`（或 `ensure_next_seq_floor()`），与剩余消息 `max(seq) + 1`、所有 Agent 读游标三者取最大，防止删掉尾部消息重启后新消息 `seq` 低于已持久化游标。

### 2.3 调度联动与 WS 广播
1. **CAS 取消未认领及历史失败 Job**：按 `(agent_id, ROOM_MESSAGE, room_id)` 对最新状态仍为 `PENDING` / `NOTIFIED`（未认领）或 `FAILED`（无人执行但会阻塞 `has_unfinished_job` 及后续去重）的调度任务执行 CAS 取消；若抢跑失败（已被 `claim_job` 迁入 `RUNNING`），放弃 `IDLE` 回退，交由 `agentTurnRunner` 现有 `ROOM_EMPTY` 分支安全收尾。
2. **正常收敛退回 `IDLE` 并落库**：确认无未完成 `room_id` job 且当前轮次无内容后，**不复用**语义为人工停止的 `cancel_current_turn()`，而是将目标 Agent 记入 `_current_round_skipped_set` 后触发 `_advance_to_first_dispatchable()` 走 `_stop_if_done()` 正常收敛，并**显式调用 `persist_state()`**（防止热重载后 `activate()` 按旧 `speaker_index` 误恢复为 `SCHEDULING` 并多跑空 turn）。
3. **跨 `await` 必选复检（load-bearing）**：因 `enqueue_room_job` 按未完成 job 去重，撤回期间并发写入的新消息会复用即将被撤回 CAS 取消的那条 `PENDING` job；因此退回 `IDLE` 后**必须**再检查一次未读状态，若发现有未读新消息立即调用 `wake_for_unread()` 重新拉起调度，不可省略。
4. **WS 广播（`ROOM_MSG_REMOVED`）**：`MessageBusTopic` 新增 `ROOM_MSG_REMOVED`，加入 `wsController._WS_TOPICS` 白名单并在 `_on_event` 映射为 `event="message_removed"`。后端 `/rooms/last_messages.json` 直接查 DB 在删行后天然正确，事件中顺带下发删除后的最新一条消息与 `operator_unread` 只为省去前端一次 refetch，不新增或改动表冗余列。

---

## 3. 前端技术方案（PC 端 + 移动端）

1. **实时同步与幂等容错**：
   - `runtimeStore` 消费 `message_removed`（并在 HTTP 撤回成功后做本地幂等移除）：过滤已加载房间消息，并用服务端返回的最新消息与 `operator_unread` 直接更新会话列表摘要、时间和未读数（空列表时置「暂无消息」而非回退旧预览；未加载过的房间不写入消息缓存）。
   - 若因连点或重试在第二次请求收到 `message_not_found`，前端按**幂等成功**处理（确保本地已移除、不弹错误提示）。
2. **`canRecall` 门控与交互互斥**：
   - PC/Mobile 聊天页按 `room.tags?.includes('CONTROL')` 传入 `canRecall`，PC/Mobile 活动督导面板直接启用；
   - `PendingMessageDock` / `PendingMessageBar` 仅对 Operator 本人且已落库消息显示「撤回」；「撤回中」与「立即引导中」双向禁用互斥；带图/纯图消息预览补全 `[图片]` 前缀。
3. **草稿回填与提示**：
   - 撤回前快照消息文本与附件数；成功后若对应输入框为空，自动回填文本（PC 活动面板同步触发高度自适应），输入框已有内容时不覆盖；
   - 带图片附件时提示用户重新选图；后端返回 `message_already_read` 时提示「该消息已被 Agent 读取，无法撤回」。

---

## 4. 验证要点

- **后端**：`WINDOW_SIZE` 外 DB 兜底与 `room_id` 校验、`_next_seq` 跨重启/热重载下界（含 `operator_read_index=None` 与尾部全删）、`_collect_unread(advance=True)` 与撤回并发互斥、最后一条未读撤回后 CAS 取消 `PENDING`/`NOTIFIED`/`FAILED` Job → `skipped` 收敛退回 `IDLE` + `persist_state`、撤回与并发投新消息交错后新消息仍被调度、6 个 HTTP 400 错误码契约。
- **前端**：`message_removed` 下未加载/变空/仍有消息三种会话列表同步场景、重复撤回 `message_not_found` 幂等处理、`canRecall` 门控、双向互斥与空草稿回填。
