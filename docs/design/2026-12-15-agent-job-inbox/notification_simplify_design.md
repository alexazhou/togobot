# Agent Job 通知精简、`finish_job` 重命名与自动推送设计方案

> 所属专题：`2026-12-15-agent-job-inbox`
> 状态：已实现

## 1. 背景与现状问题

自动认领队列第一条 job（commit `6ea07847`）落地后，开场通知由三层模板/函数直接拼接，导致单条普通消息的唤醒通知非常冗长；同时工具体系存在两个体验问题：
- `confirm_job` 语义偏“确认收到”，不如 `finish_job` 直观；
- 既然系统已经自动认领并推送 job，再要求 Agent 后续手动调 `claim_job` 会引入不必要的认知负担和额外交互轮次。

### 1.1 现状输出示例（单条房间消息）

```text
当前轮到你行动。你名下的未完成 job 队列如下（按到达先后排列）：

jobs:
  - id: 31658
    job_type: ROOM_MESSAGE
    status: RUNNING
    created_at: '2026-12-21 23:37:09'
    source: 首席助手
    summary: 房间有消息等待你处理
已自动为你认领队列第一条 job：

已认领 job #31658（房间【首席助手】）。以下是该房间的未读消息：

收到来自私聊房间【首席助手】的补充消息，请在当前工作过程中参考（如需在该私聊房间回复，可指定 room_name="首席助手" 调用 send_chat_msg）：

roomName: 首席助手
messages:
  - sender: 操作者
    sendTime: '2026-12-21 23:37:09'
    content: 很好
处理完后调用 confirm_job(job_id=31658) 确认：本轮在该房间通过 send_chat_msg 发过言才可直接确认；确认不需要发言时传 confirm_no_need_talk=True。

其余未完成 job 处理方式：

查看队列：list_jobs（随时可调用，不会改变状态）；
认领一条：claim_job(job_id=...)（不传 job_id 则认领最早一条未认领的 job），工具会把该 job 的内容直接返回给你（房间未读消息 / 协作任务详情）；
确认完成：处理完后调用 confirm_job(job_id=...)；确认前该 job 保持处理中（RUNNING）；
同一时刻只处理一条 job；队列中所有 job 都确认后行动自动结束。
```

### 1.2 旧版风格参考

```text
当前轮到你行动，新消息如下:

roomName: 首席助手
messages:
  - sender: 系统提醒
    sendTime: '2026-12-20 14:55:03'
    content: |-
      系统提示: 首席助手 房间已经创建，当前房间成员：操作者、首席助手
      本房间初始话题：这个房间供操作者和首席助手单独交流
你现在可以开始发言（send_chat_msg）或调用工具。在全部完成后，请务必调用 finish_action 结束行动。
```

### 1.3 问题拆解

1. **三层套娃拼接**：
   - 外层 `job_queue.j2`：输出完整 `jobs:` YAML +「已自动为你认领队列第一条 job：」+ 底部 4 条工具教程；
   - 中层 `jobInbox._claim_room_message_job` / `_claim_todo_task_job`：包了一句「已认领 job #... 以下是未读消息」和尾部 `confirm_job` 提示；
   - 内层复用了 `turn_update.j2`（原用于运行中私聊插话），又套了一句**「收到来自私聊房间【...】的补充消息，请在当前工作过程中参考」**——不仅啰嗦，在群聊房间里语义也是错的。
2. **单 job 场景（绝大多数情况）展示无意义队列与规则**：
   - 队列只有 1 条 job 且已自动认领时，仍先展示完整 `jobs:` YAML，末尾还打印「其余未完成 job 处理方式」。
3. **静态操作手册每轮重复注入**：
   - 工具用法已在 `system_prompt.j2` 和工具 schema docstring 中定义，每轮通知重复贴操作说明纯属 token 与视觉噪音。
4. **工具交互过重**：
   - `confirm_job` 语义不清，容易被误解为“确认收到（ack）”；
   - 所有 job 都由系统自动推送、自动认领后，`claim_job` 对 Agent 来说已无必要。

---

## 2. 核心设计决策

1. **下线 `claim_job` 工具**：Agent 工具收口为 **`list_jobs`**（随时查看待处理队列）+ **`finish_job`**（结束当前 job）。认领完全由系统自动完成。
2. **重命名 `confirm_job` → `finish_job`**：全仓统一替换工具名、内部实现、提示词文案、前端活动展示与 i18n 文案。
3. **消费模型采用「1 job = 1 turn，自动续推」（方式 A）**：
   - 每次 turn 开始时，系统自动认领队列第一条 job 并以极简模板推送给 Agent；
   - Agent 处理完毕调用 `finish_job(job_id=...)` 成功即结束本轮 turn（标记 `ROOM_TURN_FINISH`）；
   - 若队列还有未完成 job，`JobConsumer` 的消费循环无缝开启下一轮并自动认领推送下一条（期间 `AgentStatus` 持续保持 `ACTIVE`，不会闪烁回 `IDLE`）；
   - 优点：Native / TSP / Claude SDK 三端走完全同一套开场推送路径；每条 job 有干净的 turn 边界，支持在两条 job 之间正常介入手动/自动压缩（compact）。
4. **回归旧通知的极简结构**：`开场一句 + 正文 + 收尾一句 finish_job`；只在确实存在其他待处理 job 时，才在末尾附带紧凑单行列表。
5. **模板职责单一**：`turn_update.j2` 回归「运行中私聊插话」专用；房间未读消息 YAML 拆为独立纯内容块。

---

## 3. 各场景通知文案设计

### 3.1 开场唤醒：房间消息（`ROOM_MESSAGE`）

#### (1) 单 job（无其他待处理 job，最常见）

````text
job #31658：处理房间【首席助手】的消息，新消息如下：

```yaml
roomName: 首席助手
messages:
  - sender: 操作者
    sendTime: '2026-12-21 23:37:09'
    content: 很好
```

你现在可以开始发言（send_chat_msg）或调用工具。完成后请调用 finish_job(job_id=31658) 结束（如无需发言传 confirm_no_need_talk=True）。
````

#### (2) 多 job（除当前这条外，队列还有其他待处理 job）

在单 job 文案末尾追加一段紧凑单行列表（只列**其余未认领 job**，不重复列当前这条；统一采用 `job #id：动作描述：预览...` 格式，不暴露英文枚举）：

````text
job #31658：处理房间【首席助手】的消息，新消息如下：

```yaml
roomName: 首席助手
messages:
  - sender: 操作者
    sendTime: '2026-12-21 23:37:09'
    content: 很好
```

你现在可以开始发言（send_chat_msg）或调用工具。完成后请调用 finish_job(job_id=31658) 结束（如无需发言传 confirm_no_need_talk=True）。

队列中还有 2 条待处理 job（结束当前 job 后将自动推送）：
- job #31659：处理房间【研发群】的消息：后端工程师：接口已就绪，麻烦联调一下...
- job #31660：处理新建任务事件：【修复登录超时】登录接口偶发超时需要排查...
````

#### (3) 特殊情况处理

- **房间无新增未读消息**（保留推送给 Agent，便于补发言并由 `finish_job` 推进房间轮次）：
  ```text
  job #31658：处理房间【首席助手】的消息，该房间当前没有新增未读消息。
  如无需补充发言，请直接调用 finish_job(job_id=31658, confirm_no_need_talk=True)。
  ```
  *(若队列还有其余 job，同样在末尾附带紧凑列表。)*
- **房间已不存在**：**不唤醒 LLM**，由系统在自动认领前直接将该 job 标记为 `CANCELLED`（记录原因如 `room not found`）并跳过，继续检查队列下一条有效 job。

---

### 3.2 开场唤醒：协作任务（`TODO_TASK`）

#### (1) 正常需要处理的任务

顶部一句点明「job #id：处理协作任务【...】」，紧接 `task_turn.j2` 正文；将 `task_turn.j2` 最后一行的占位符直接渲染为真实 `job_id`：

```text
job #31660：处理协作任务【修复登录超时】

【任务通知】
你当前被唤醒以处理以下任务：
- 任务 ID: 42
- 标题: 修复登录超时
- 描述: ...
- 状态: IN_PROGRESS
...
- 无论成败，完成后必须调用 `finish_job(job_id=31660)` 结束这条 job。
```

*(若队列还有其余 job，同样在末尾附带紧凑列表。)*

#### (2) 特殊情况：任务已不存在 / 已无需处理

- **任务已不存在**（已被删除）或 **已无需处理**（接力棒已不在本人手上 / 任务已搁置 / 已终态）：**不唤醒 LLM**，由系统在自动认领前直接标记为 `CANCELLED`（记录原因）并跳过，继续检查队列下一条有效 job。

---

### 3.3 运行中途到达新 job（`job_notification.j2`）

采用与待处理队列完全一致的单行预览格式，不再提 `claim_job` 或重复贴工具教程：

```text
有新的 job 到达（结束当前 job 后将自动推送）：
- job #31661：处理房间【研发群】的消息：后端工程师：接口已就绪，麻烦联调一下...
- job #31662：处理任务打回事件：【修复登录超时】单测缺少边界用例...
```

> 单行预览生成规则：
> - **房间消息**：`job #{id}：处理房间【{room_name}】的消息：{最新未读预览}`（**只读查看，不推进读游标**；正文折叠为单行并截断至约 50 字加 `...`；无未读预览时省略末尾预览部分）。
> - **协作任务**：`job #{id}：处理{事件类型}：【{task_title}】{事件内容预览}`，事件类型按任务事件动作映射为中文（如新建任务事件 / 任务交棒事件 / 任务打回事件 / 任务评论事件 / 任务变更事件），内容折叠单行截断至约 50 字加 `...`。

---

### 3.4 运行中私聊加急插话（`turn_update.j2`）

**保持不变**，只用于 `_inject_immediate_messages`（运行中安全边界的私聊补充消息），不再被 job 认领复用。

---

### 3.5 System Prompt 补充 Job 调度模型说明（`system_prompt.j2`）

在 `system_prompt.j2` 的「发言与行动规则」中补充清晰的 **Job 调度机制** 说明（静态规则只在此处讲清，后续每轮通知不再重复背诵）：

```markdown
## Job 调度机制

你的所有工作都通过 **job 队列** 驱动，系统会自动为你调度与推送，无需手动认领：
1. **两类 job**：
   - **房间消息**：某个聊天室轮到你发言/响应，系统会把该房间的未读消息推送给你。
   - **协作任务**：某张协作任务单的接力棒交到你手上（执行或审核）或任务有更新，系统会把任务详情推送给你。
2. **串行处理与自动续推**：
   - 同一时刻你只处理一条当前推送的 job（可通过 `list_jobs` 随时查看队列中还有哪些待处理 job）。
   - 处理完当前 job 后，**必须**调用 `finish_job(job_id=...)` 结束它：
     - 房间消息 job：本轮须在该房间通过 `send_chat_msg` 发过言；若确认无需发言，传 `confirm_no_need_talk=True` 跳过。
     - 协作任务 job：须先通过 `update_task` 处理完本棒（`advance` / `reject` / `hold` / `cancel`），再调用 `finish_job`。
   - 结束当前 job 后，如果队列里还有待处理 job，系统会自动推送下一条；队列清空后行动自动结束。
```

同时精简原有「发言规则」第 2 条中的「结束行动 / 跳过行动」，与上述「Job 调度机制」对齐不重复。

---

## 4. 技术实现要点

### 4.1 1 job = 1 turn 消费与退出判定

- **`agentTurnRunner.py`**：
  - `_inject_job_queue()`：
    1. 读取未完成 job 列表；为空则返回 `""` 跳过本轮。
    2. **失效 job 预检跳过**：在自动认领前（以及取已有 `RUNNING` job 时），若目标房间已不存在、协作任务已不存在或已无需处理（`not needs_task_attention`），直接将对应 job 原子迁为 `CANCELLED`（附原因）并跳过，循环检查下一条；若全部跳过则队列为空，返回 `""` 不触发 LLM 推理。
    3. 对首条有效 job 自动认领（CAS 迁 `RUNNING`；若已是 `RUNNING` 则直接载入其正文）。
    4. 将当前已认领 job 的结构化内容与其余未认领 job（`remaining_jobs = [r for r in rows if r["id"] != claimed_id]`）传入 `build_job_queue_prompt()`，一次渲染干净的开场消息（带 `ROOM_TURN_BEGIN`）。
  - `_run_tool_to_item()`：
    - `tool_name == "finish_job"` 且执行成功、本批已无待执行 tool_call 时，**直接**打 `ROOM_TURN_FINISH` 并返回 `TurnStepResult.TURN_DONE`（不再要求 `all_jobs_confirmed()`）。
    - 本轮结束返回 `JobConsumer.consume()` 后，消费循环的 `while True` 检测到队列仍有未完成 job，立刻开启下一轮并自动推送下一条（状态保持 `ACTIVE`）。
- **`claudeSdkDriver.py`**：
  - `_build_claude_sdk_tool` 中：`tool_name == "finish_job"` 且无错时直接置 `self._turn_done = True`（不再检查 `all_jobs_confirmed()`），本轮结束返回 `JobConsumer` 后自动以同样开场 prompt 开启下一条 job。

### 4.2 拆分纯消息块渲染，消除二次套壳

- `promptBuilder.py` 新增 `build_room_messages_yaml(room_name, messages, exclude_agent_id) -> str`，专门渲染纯消息 YAML（过滤自身消息、复用附件格式）。
- `promptBuilder.build_task_turn_prompt(..., job_id: int | None = None)` 增加可选 `job_id` 参数；传入时 `task_turn.j2` 末尾直接渲染 `finish_job(job_id={{ job_id }})`。
- `jobInbox.py` 内部保留认领与内容装载逻辑（供 `_inject_job_queue` 调用），在认领前先做失效预检（房间/任务不存在或任务无需处理直接标 `CANCELLED` 跳过），对有效 job 直接返回结构化结果（`claimed_kind`: `room_messages` / `room_empty` / `task_detail`、`claimed_body`、`job_id`、`room_name` 等），不再拼装给模型看的 `claim_job` 工具文案。

### 4.3 下线 `claim_job` 与重命名 `confirm_job` → `finish_job`

- **工具层**：移除 `tools.py::claim_job` 及其在 `toolRegistry.py`、driver、LLM mock、`tool_schema_snapshot.json` 中的注册；`tools.py::confirm_job` → `finish_job`、`jobInbox.py::confirm_job_for_agent` → `finish_job_for_agent`。
- **提示词与预置角色**：`job_queue.j2`、`job_notification.j2`、`task_turn.j2`、`system_prompt.j2`、`prompts.py`、`nativeDriver.py`、`tspDriver.py`、`claudeSdkDriver.py`、`assets/preset/role_templates/test_engineer.json`。
- **前端展示与 i18n**：`frontend/src/components/agent/activity/{activityViewModel,toolResultFormat}.ts`、`frontend/src/locales/{zh-CN,en}.json`。
- **历史数据兼容**：若前端活动记录中可能读取到旧库里已落库的 `confirm_job` / `claim_job` 历史工具名，前端展示层可按需决定是否保留只读展示 fallback（默认仅需新名 `finish_job`，如需兼容旧历史记录可补一行映射）。

---

## 5. 涉及改动文件清单

### 核心改造文件

| 文件 | 改动说明 |
|------|---------|
| `src/service/agentService/templates/job_queue.j2` | 按「房间消息 / 协作任务 / 特殊空状态」+「可选剩余队列单行列表」重写 |
| `src/service/agentService/templates/job_notification.j2` | 改为紧凑单行列表（自动推送口径） |
| `src/service/agentService/templates/task_turn.j2` | 支持直接渲染 `job_id`，改为 `finish_job` |
| `src/service/agentService/templates/system_prompt.j2` | 移除 `claim_job`，改为 `finish_job` 与自动推送规则 |
| `src/service/agentService/promptBuilder.py` | 新增 `build_room_messages_yaml`；调整 `build_job_queue_prompt`、`build_task_turn_prompt` |
| `src/service/agentService/jobInbox.py` | 内部认领返回结构化内容供自动推送使用；`confirm_job_for_agent` → `finish_job_for_agent` |
| `src/service/agentService/agentTurnRunner.py` | `_inject_job_queue` 自动认领并分离剩余队列；`finish_job` 成功即 `TURN_DONE` |
| `src/service/funcToolService/tools.py` | 移除 `claim_job`；`confirm_job` → `finish_job`；更新 `send_chat_msg` 与 `list_jobs` 文案 |

### 联动更新文件

| 区域 | 文件 |
|------|------|
| 驱动与注册 | `src/service/agentService/toolRegistry.py`、`src/service/agentService/prompts.py`、`src/service/agentService/driver/{claudeSdkDriver,nativeDriver,tspDriver}.py`、`src/util/llmApiUtil/client.py` |
| 预置角色 | `assets/preset/role_templates/test_engineer.json` |
| 前端 | `frontend/src/components/agent/activity/{activityViewModel,toolResultFormat}.ts`、`frontend/src/locales/{zh-CN,en}.json`、`frontend/src/components/agent/__tests__/activityViewModel.test.ts` |
| 测试 | `tests/fixtures/tool_schema_snapshot.json`、`tests/mock_llm_server.py`、`tests/base.py` 及相关 unit / integration / api 测试 |

---

## 6. 待讨论项

以下细节可在开始改代码前确认：

1. **参数名 `confirm_no_need_talk`**：是保持 `confirm_no_need_talk`，还是随 `finish_job` 一起简化为 `no_need_talk`？
2. **多 job 时的单行格式**：`- job #31659：处理房间【研发群】的消息：预览...` 是否需要附带 `created_at` 时间？还是保持无时间更紧凑？
3. **预览截断长度**：单行预览默认按约 50 字截断（超出加 `...`）是否合适？
