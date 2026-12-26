# 轮次与消息排查指南

## 概述

本文档记录多 Agent 多房间对话场景中，**"消息丢失"**、**"某轮未发言"** 与 **"轮次卡住 / 顺序看似混乱"** 几类常见问题的排查路径，所有日志格式、工具名与 HTTP 接口均对照现行源码。

> 典型反馈：
> - "某个 Agent 在某一轮没有说话"
> - "多个 Agent 的消息顺序似乎不对"
> - "Agent 看到的历史记录里少了几条消息"
> - "房间一直在调度中，轮次卡住不动"

这些现象大多并非调度 Bug，而是 LLM 主动选择不发言、跨房间消息交叉或上游 LLM/工具异常导致的。

---

## 核心机制速览

### 1. 调度与消息收取流程

```
RoomScheduler (ROOM_TURN_SCHEDULED)
       │
       ▼
schedulerService._run_agent_worker  ──► 认领 GtScheduleJob (ROOM_MESSAGE / TODO_TASK)
       │                                (若房间已无他人未读，直接取消 job 并推进房间)
       ▼
Agent.process_job → AgentTurnRunner.process_job
       │
       ├─ _load_claimed_room_job → room.get_unread_messages(agent_id)
       │   (推进 read_index，过滤 sender_id == self 后构造 job_queue.j2 注入 History)
       │
       └─ _run_turn_loop → _advance_step (推理 / 工具调用 / 安全边界 immediate 插话)
```

**关键点：**

- **认领前过滤**：`schedulerService._claim_next_valid_job_for_agent` 在认领 `ROOM_MESSAGE` job 前会检查 `room.has_unread_messages_from_other(agent_id)`；若无他人未读消息，直接取消该 job（`reason="no unread messages from other"`），若当前发言人正是该 Agent 则顺手调用 `room.handle_finish_request(agent_id)` 推进接力棒，不会唤醒 LLM。
- **收取副作用**：`room.get_unread_messages(agent_id)` 会推进 `read_index`，即便拉到的未读消息全部是自己跨房间发的消息（`raw > 0, others == 0`）。
- **回合中插话**：单聊房间（含 Operator 控制房）收到 immediate 消息时，`_run_turn_loop` 在安全边界调用 `_inject_immediate_messages` 收取该房间当前全部未读并追加 `turn_update.j2`。

### 2. 房间轮次状态机（`src/service/roomService/roomScheduler.py`）

```
INIT ──activate──► IDLE / SCHEDULING ──max_rounds 或全员无他人未读──► IDLE
                       ▲                                                │
                       └──────────────── 新消息 on_message ─────────────┘
```

- `RoomScheduler` 仅维护 3 个状态字段：`_state`（`INIT` / `SCHEDULING` / `IDLE`）、`_current_speaker_index`（`IDLE` 时为 `None`）、`_round_count`。
- **他人未读消息**（`has_unread_messages_from_other`）是成员可调度的唯一真值；`OPERATOR` / `SYSTEM`（非正整数 ID）及 `OFF_BOARD` 离职成员在 `_is_dispatchable` 中自动跳过。
- 顺时针扫描 `agent_ids` 绕回索引 `0` 时 `_round_count += 1`；群聊（`GROUP`）达到 `max_rounds`（房间级 `max_rounds` 优先，否则取 `STORAGE_ROOT/setting.json` 的 `default_room_max_rounds`，仅 `> 0` 生效）或全员均无他人未读消息时切回 `IDLE`。

### 3. Agent 行动结束（`finish_job`）

每个 Agent 在单次 `ROOM_MESSAGE` 回合中（1 job = 1 turn）：

| LLM 工具调用 | 含义 |
|---|---|
| `send_chat_msg` + `finish_job(job_id=...)` | 发送消息后结束当前 job |
| `finish_job(job_id=..., confirm_no_need_talk=True)` | 确认无需发言，直接结束当前 job |
| `send_chat_msg`（多条）+ `finish_job(job_id=...)` | 发送多条消息后结束当前 job |

- 若 Agent 未在收到消息的房间发言且未传 `confirm_no_need_talk=True`，`finish_job` 会拒绝结束并提示重试。
- `finish_job` 成功后，房间执行 `handle_finish_request` 推进下一位发言人；`AgentTurnRunner._run_tool_to_item` 在本批无剩余 `tool_call` 时给该条 TOOL 历史打上 `ROOM_TURN_FINISH` 标签并返回 `TurnStepResult.TURN_DONE`。

### 4. Turn / Step 概念

- **Turn**：`AgentTurnRunner.process_job` 处理单次已认领 `GtScheduleJob` 的整轮过程。
- **Step**：`_run_turn_loop` 内每次 `_advance_step` 的单步推进，返回 `TurnStepResult`：
  - `TURN_DONE`：`finish_job` 成功且本批工具执行完毕
  - `TOOL_EXECUTE_SUCCESS`：普通工具执行成功
  - `LLM_OUTPUT_TOOL_CALLS`：模型返回了 `tool_calls`，待执行
  - `LLM_OUTPUT_NO_ACTION`：模型仅输出纯文本、未调用工具（触发 `hint_prompt` 重试，超上限抛错）
  - `LLM_OUTPUT_ERROR`：模型把工具调用 JSON 写进了 `content`（触发重试并设 `tool_choice="required"`）
  - `TOOL_EXECUTE_FAILED_FINISH`：`finish_job` 执行失败或调用了未注册工具（计入失败重试上限）

---

## 排查流程

### 第一步：定位日志文件

后端日志统一位于 `STORAGE_ROOT/logs/backend/`（开发模式 `dev_storage_root/logs/backend/`，打包/桌面模式 `~/.togospace/logs/backend/`）：

```text
STORAGE_ROOT/logs/backend/
├── backend.log                       — 全局汇总日志
├── backend_warning.log               — 全局 WARNING/ERROR 日志
├── service/roomService.log           — 房间调度状态机（RoomScheduler）
├── service/agentService.log          — Turn 执行、消息收取、工具调用（AgentTurnRunner / AgentInferEngine）
├── service/schedulerService.log      — 调度闸门、Worker 协程与 Job 认领（schedulerService）
├── service/llmService.log            — LLM 推理入口/结果/重试（llmService）
└── util/llmApiUtil.log               — 发往上游模型的完整请求 payload 与原始响应
```

### 第二步：按现象核对日志

#### 2.1 确认房间推进与轮次结束

在 `service/roomService.log` 中搜索 `结束行动` 或 `停止调度`：

```text
房间 team1/general 由 agent=小马哥 结束行动 (speaker_index=2/4, round_count=1)
房间 team1/general 停止调度
```

- `speaker_index=2/4`：当前发言人在 `agent_ids` 中的 0-based 索引与总成员数。
- `round_count=1`：当前已绕回的群聊轮次数。
- 若出现 `房间 <key> 停止调度`，说明群聊已达 `max_rounds` 或全员已无他人未读消息，房间已切回 `IDLE`。
- 若出现 `房间 <key> 拒绝结束行动申请：agent=... 并非当前发言人 agent=...`，说明非持棒 Agent 尝试结束该房间回合。

#### 2.2 确认消息收取与过滤

在 `service/agentService.log` 中搜索 `自动推送收取房间消息`（新回合认领）或 `同步房间消息`（回合中单聊插话）：

```text
自动推送收取房间消息: agent_id=3, job_id=42, room=general, raw=5, others=3
同步房间消息: agent=小马哥(agent_id=3), room=general, raw=2, own=1, others=1
```

- `raw`：`get_unread_messages` 返回的未读总数（`read_index` 已推进）。
- `others`：过滤掉自己发送的消息后的他人消息数。
- 若 `raw > 0` 但 `others == 0`，说明未读全是自己跨房间发的消息，属于正常情况。

#### 2.3 确认 Agent 是否发言及 `finish_job` 结果

1. 在 `service/funcToolService.log` 或 `backend.log` 中搜索 `发送消息:`：
   ```text
   发送消息: sender_id=3, room=general, msg=...
   ```
2. 若未见 `发送消息:` 但房间已推进，说明 Agent 调用了 `finish_job(..., confirm_no_need_talk=True)` 主动选择不发言；也可通过 `GET /agents/{agent_id}/activities.json` 查看 `tool_call` 活动明细确认调用参数。
3. 若搜索到 `finish_job 被拒绝，接力棒仍在本 Agent 手上` 或 `finish 类工具执行失败，准备重试`，说明 `finish_job` 校验未通过，TurnRunner 正在重试。

#### 2.4 排查轮次卡住 / 无响应

1. **检查调度闸门**：在 `service/schedulerService.log` 中搜索 `调度闸门已阻塞`（如未配置 LLM 或处于只读演示模式），或查 `GET /system/status.json`。
2. **检查 Worker 状态**：在 `service/schedulerService.log` 中搜索 `启动调度协程`、`无未完成任务，退出调度循环`、`Agent 调度执行失败`。
3. **检查 Turn 重试与异常**：在 `service/agentService.log` 中搜索 `检测到失败行动，准备重试`、`检测到 JSON 写入 content 异常，准备重试`、`overflow retry 触发`。
4. **检查 LLM 请求与重试**：在 `service/llmService.log` 中搜索 `LLM infer start` / `LLM infer retry scheduled` / `LLM infer failed`，在 `util/llmApiUtil.log` 中查看 `LLM upstream request start` 与 `LLM upstream raw response`。

---

## 常见场景解析

### 场景 1：Agent 某轮没说话

- 查 `service/roomService.log` 的 `结束行动` 与 `GET /agents/{agent_id}/activities.json`：若该回合仅调用 `finish_job(..., confirm_no_need_talk=True)` 而未调用 `send_chat_msg`，说明是 LLM 主动选择不发言，并非调度 Bug。
- 若在 `schedulerService` 认领前就被取消（无他人未读消息），则不会产生 LLM 调用，属于正常跳过。

### 场景 2：多房间消息交叉

Agent 的 LLM 对话历史按时间顺序汇集其参与的多个房间消息，不同房间消息会交叉出现。按房间拆分后，单个房间内部的消息顺序严格按 `seq` 递增，属于正常现象。

### 场景 3：`read_index` 已推进但没有回复

`自动推送收取房间消息` 或 `同步房间消息` 中出现 `raw > 0, others == 0`：Agent 跨房间调用 `send_chat_msg` 写入了消息，轮到自己时 `get_unread_messages` 推进了游标但过滤掉了自己的消息，因此不会产生他人新消息输入。

### 场景 4：轮次卡住

常见根因：
- 调度闸门处于 `BLOCKED` / `STOPPED`（未配置 LLM、演示模式只读或被停止）。
- 上游 LLM 超时、鉴权失败或持续重试（查看 `service/llmService.log` 与 `GET /agents/{agent_id}/error_message.json`）。
- 工具执行阻塞或抛异常、Agent 进入 `FAILED` 状态（运行期不会自动拉起 `FAILED` Agent，需排查后通过 `POST /agents/{agent_id}/resume.json` 恢复）。

---

## 日志关键词速查表

| 关键词 | 主要日志来源 | 含义 |
|---|---|---|
| `自动推送收取房间消息` | `service/agentService.log` | 新 Turn 认领房间 job 后拉取未读（含 `raw` / `others`） |
| `同步房间消息` | `service/agentService.log` | 回合中单聊 immediate 插话拉取未读（含 `raw` / `own` / `others`） |
| `发送消息:` | `service/funcToolService.log` | Agent 调用 `send_chat_msg` 发送聊天消息 |
| `finish_job 被拒绝` | `service/funcToolService.log` | `finish_job` 校验未通过（如未发言且未确认无需发言） |
| `检测到失败行动，准备重试` | `service/agentService.log` | 模型仅输出纯文本未调工具（`LLM_OUTPUT_NO_ACTION`） |
| `finish 类工具执行失败，准备重试` | `service/agentService.log` | `finish_job` 失败或调用未注册工具触发重试 |
| `结束行动 (speaker_index=` | `service/roomService.log` | Agent 完成房间回合，含 `speaker_index` 与 `round_count` |
| `拒绝结束行动申请` | `service/roomService.log` | 非当前发言人尝试结束房间回合 |
| `停止调度` | `service/roomService.log` | 房间达 `max_rounds` 或全员无他人未读，切回 `IDLE` |
| `当前 turn 被人工停止` | `service/roomService.log` | 操作者手动停止房间当前 turn |
| `调度闸门已阻塞` | `service/schedulerService.log` | 调度未开启（未配 LLM 或演示只读模式） |
| `Agent 调度执行失败` | `service/schedulerService.log` | Worker 捕获到未处理异常并将当前 job 置为失败 |
| `LLM infer start` / `LLM infer failed` | `service/llmService.log` | 单次 LLM 推理开始、重试或失败 |
| `LLM upstream request start` | `util/llmApiUtil.log` | 发往上游的完整请求 `payload` 与请求头（含 `X-Session-Id`） |

---

## 辅助排查接口（HTTP）

以下接口均定义于 `src/route.py`（默认监听 `http://127.0.0.1:8180`；若开启鉴权需附带 `Authorization: Bearer <token>`）：

### 查看系统与调度闸门状态

```bash
curl http://127.0.0.1:8180/system/status.json | python3 -m json.tool
```

### 查看房间列表、详情与消息

```bash
# 运行时房间列表（含 state、agent_read_index 等）
curl "http://127.0.0.1:8180/rooms/list.json?team_id={team_id}" | python3 -m json.tool

# 单个房间详情
curl http://127.0.0.1:8180/teams/{team_id}/rooms/{room_id}.json | python3 -m json.tool

# 房间消息列表
curl http://127.0.0.1:8180/rooms/{room_id}/messages/list.json | python3 -m json.tool
```

### 查看 Agent 运行状态、错误信息与活动流

```bash
# 团队内 Agent 列表
curl "http://127.0.0.1:8180/agents/list.json?team_id={team_id}" | python3 -m json.tool

# 单个 Agent 详情（含 status 等）
curl http://127.0.0.1:8180/agents/{agent_id}.json | python3 -m json.tool

# 最近错误信息
curl http://127.0.0.1:8180/agents/{agent_id}/error_message.json | python3 -m json.tool

# Agent 活动时间线（LLM 推理、工具调用、收取消息、压缩等）
curl http://127.0.0.1:8180/agents/{agent_id}/activities.json | python3 -m json.tool
```

### 查看完整 LLM 请求上下文

无需在 `STORAGE_ROOT/setting.json` 中额外开启配置项——系统默认在 `STORAGE_ROOT/logs/backend/util/llmApiUtil.log` 中以 `LLM upstream request start`（含 `payload`）和 `LLM upstream request success` 记录每次上游请求与响应，可通过 `request_id` 与 `service/llmService.log` 中的 `LLM infer start` / `LLM infer success` 串联排查。
