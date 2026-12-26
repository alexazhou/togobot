# Token Compaction（当前实现）

本文档描述仓库当前已落地的 token compact 机制。若代码与文档冲突，以代码为准。

涉及核心文件：

- `src/service/agentService/agentInferEngine.py`（主入口与执行编排，由 `agentTurnRunner.py` 委托调用）
- `src/service/agentService/compact.py`
- `src/service/agentService/agentHistoryStore.py`
- `src/util/configUtil/configTypes.py`
- `src/model/dbModel/historyUsage.py`
- `src/service/persistenceService.py`

## 1. 目标

当前实现解决三类问题：

1. 在发起 LLM 请求前，基于估算 / 锚点 token 提前触发 compact。
2. 在 assistant 成功返回后，基于实际 `usage.prompt_tokens` 再做一次 post-check compact。
3. 当模型实际返回 context overflow 类错误时，自动 compact 后重试一次。

此外还支持通过 `Agent.compact_context()` → `AgentTurnRunner.compact_context()` → `AgentInferEngine.compact_context()` 手动触发压缩（内部通过 `_compact_idle_event` 与正常 turn 互斥）。

范围限定：

- 支持 `DriverType.TSP`
- 支持 `DriverType.NATIVE`
- 不处理 `DriverType.CLAUDE_SDK`（SDK 驱动不走 `AgentInferEngine`）

## 2. 配置

上下文与压缩配置由 `LlmContextConfig`（定义在 `src/util/configUtil/configTypes.py`）承载，挂在两个层级：

- **全局级**：`setting.context_config`
- **模型级**：`setting.llm_providers[*].models[*].context_config`（`LlmModelConfig.context_config`）

当前字段及默认值：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `context_window_tokens` | `262144` | 上下文窗口大小 |
| `reserve_output_tokens` | `24576` | 为模型输出预留的 token 数 |
| `compact_trigger_ratio` | `0.85` | compact 触发比例（`0.0 ~ 1.0`） |
| `compact_summary_max_tokens` | `6144` | 保留配置字段；**当前 compact 执行路径实际未读取该值**，`AgentInferEngine._execute_compact()` 按 `max(1, int(context_window_tokens * 0.1))` 动态计算摘要上限 |

字段生效优先级（由 `LlmContextConfig.resolve_with_global` 逐字段合并）：

```text
模型级配置 > 全局配置 > 代码默认值
```

- 模型级 `context_config` 中，字段值等于代码默认值的项视为未显式设置，继承全局值；全局也未设置时使用代码默认值。
- 不再维护系统内置模型窗口表，模型名不参与窗口解析。

触发阈值（定义在 `compact.py`）：

```text
hard_limit = context_window_tokens - reserve_output_tokens
trigger_tokens = floor(hard_limit * compact_trigger_ratio)
```

其中：

- `trigger_tokens` 用于决定是否执行 compact
- `hard_limit` 用于决定 compact 后是否仍然超限，同时作为上下文占用率的分母

## 3. 主流程

主入口在 `AgentInferEngine.infer_to_item()`（由 `AgentTurnRunner._infer_to_item()` 传入当前 `task_room_id` 与 `exec_env` 委托调用）。

执行顺序：

1. 调用 `_check_compact(check_stage="pre-check")`，内部通过 `_token_snapshot()` 取 token 口径
2. 构造当前 `messages = history.build_infer_messages()`（compact 可能已裁剪历史，必须在之后重建）
3. 如主模型不支持视觉且开启了自动视觉兜底，执行 `_vision_fallback_recognize(...)`
4. 经 `_run_single_infer_attempt(...)` 发起流式推理 `llmService.infer_stream(...)`
5. 若返回失败且属于 context overflow，同时本轮未触发 `pre-check compact`，则执行一次 overflow compact retry
6. 正常响应时，先把 assistant 结果写入 history（`finalize_history_item`），并记录 `HistoryUsage`（含 `model`），广播上下文用量
7. assistant 写入成功后，再调用 `_check_compact(check_stage="post-check")`
8. 若 post-check 触发 compact 且原 `compact_stage == "none"`，则把同一条 assistant history 的 `usage.compact_stage` 回写为 `"post"`

### 3.1 token 口径：`HistoryTokenSnapshot`

token 长度**只有一个来源**：`AgentHistoryStore.token_snapshot(model, system_prompt, tools)`。
调用方（compact 判定、活动记录、上下文占用、手动压缩）都经 `AgentInferEngine._token_snapshot()` 获取，不再各自拼消息列表去 tokenize。

快照字段：

| 字段 | 含义 |
| --- | --- |
| `estimated_tokens` | 全量本地估算：system prompt + tools + 全部未压缩消息（不含 pending 占位） |
| `current_tokens` | 当前上下文长度口径（下详） |
| `accurate_usage` | 最近一次上游返回的真实 usage（从 history 还原，`prompt_cache_usage` 恒为 `None`） |
| `accurate_anchor_seq` | 该 usage 对应的锚点行 `seq` |

`current_tokens` 计算规则：

```text
无可用锚点：current_tokens = estimated_tokens
有可用锚点：current_tokens = anchor.usage.prompt_tokens + estimate(锚点行自身及其后消息)
```

tail **从锚点行自身开始**：真值只覆盖锚点之前的输入，锚点的 assistant 回复也要计入当前上下文。
`tools` 参与全量估算（`litellm.token_counter(..., tools=...)`），保证新会话 / compact 后没有真值锚点时估算不漏掉工具定义。

### 3.2 真值锚点与会话边界

从 `_items` 尾部向前找满足以下条件的最近一行：

- `item.usage is not None` 且 `item.usage.prompt_tokens is not None`；
- 该行属于当前 session：`item.id > summary.id`，`summary` 是尾部向前第一条 `COMPACT_SUMMARY` 行。

第二条**不能退化成「列表顺序在 summary 之后」**：`insert_compact_summary()` 会保留一段尾部旧行，它们顺序上排在 summary 之后，但 id 更小、`usage` 描述的是压缩前的上下文：

```text
_items = [COMPACT_SUMMARY(id=100), ASSISTANT(id=50, usage=压缩前), USER(id=51), ...]
                                        ^ 列表在 summary 之后，但 id=50 < 100，不能当锚点
```

### 3.3 快照缓存

缓存 key = `(model, system_prompt, tools_fingerprint, self._revision)`，只保留最后一份。
七个写操作会递增 `_revision` 使缓存失效：

- `append_history_message`
- `add_history_tag`
- `finalize_history_item`
- `insert_compact_summary`
- `replace`
- `reload_from_db`
- `invalidate_token_cache`（视觉兜底回填 recognition 等原地修改）

## 4. `_check_compact` 与 `_execute_compact`

`_check_compact(check_stage=...)` 是统一的 compact 检测入口，长度口径由 `_token_snapshot()` 现取。

行为：

1. 取快照；若 `snapshot.current_tokens < trigger_tokens`，直接返回 `(snapshot, False)`
2. 否则执行一次 `_execute_compact(pre_snapshot=snapshot, ...)`
3. compact 失败时，抛出异常（无可压缩历史时抛 `NoCompactableHistoryError`）
4. compact 成功后，重建 infer 视图（日志用）并检查压缩后的新快照
5. 若压缩后 `post_snapshot.current_tokens >= hard_limit_tokens`，抛出带阶段名的 `RuntimeError`
6. 广播压缩后的用量（复用同一份快照，不重复跑 tokenizer）
7. 返回 `(post_snapshot, True)`

`_execute_compact()` 内部流程：

1. 记录 `COMPACT` 活动（附 `context_tokens_before`）
2. 调用 `self._history.build_compact_plan()`；返回 `None` 则抛出 `NoCompactableHistoryError`
3. 按 `max(1, int(context_window_tokens * 0.1))` 计算 `compact_max_tokens`
4. 调用 `compact.compact_messages(...)`（内部走 `llmService.infer_stream(..., tool_choice="none")`，附流式进度回调）
5. 调用 `self._history.insert_compact_summary(...)` 插入 `COMPACT_SUMMARY` 并裁剪旧前缀
6. 调用 `_refresh_system_prompt()` 重建包含最新星标记忆快照的 System Prompt
7. 计算 `post_snapshot`，收尾 `COMPACT` 活动（附 `context_tokens_after`）并返回 `post_snapshot`

阶段说明：

- `pre-check`：基于请求前的快照触发
- `post-check`：assistant 已落库，history 里自然有最新真值锚点，因此 post-check 与 pre-check 走完全相同的口径

## 5. Overflow Retry

overflow retry 是 compact 的兜底路径，只执行一次。

触发条件：

- `llmService.infer_stream(...)` 返回失败
- 错误被 `compact.is_context_overflow_error(...)` 判定为上下文超长
- 本轮没有触发 `pre-check compact`（`compact_stage != "pre"`）

处理流程：

1. 将首次失败的 `LLM_INFER` 活动标记为 `FAILED`（附 `error_kind="context_overflow"`）
2. 执行一次 `_execute_compact(pre_snapshot=snapshot, ...)`
3. 重建 `messages = history.build_infer_messages()`
4. 若压缩后 `current_tokens >= hard_limit_tokens`，直接抛异常失败
5. 否则经 `_run_single_infer_attempt(..., overflow_retry=True)` 重试一次 `llmService.infer_stream(...)`

## 6. History 形状

当前实现中，compact 的运行时形状为一条 `COMPACT_SUMMARY` 加保留尾部：

```text
[COMPACT_SUMMARY(user), 保留的尾部消息..., 当前 assistant/tool/user ...]
```

其中：

- `COMPACT_SUMMARY` 是一条带 `AgentHistoryTag.COMPACT_SUMMARY` 的 `USER` 消息
- 消息内容已由 `promptBuilder.build_compact_resume_prompt(summary)` 包裹恢复引导语
- `insert_compact_summary(...)` 完成后立即裁剪内存窗口，保证不变量 `_items[0]` 为最新 `COMPACT_SUMMARY`

## 7. Compact 源消息与插入位置

`AgentHistoryStore.build_compact_plan()` 负责决定两件事：

- 哪些消息需要被压缩（`source_messages`）
- `COMPACT_SUMMARY` 应该插到哪里（`insert_seq`）

规则：

- 若尾部存在 pending infer 占位，先排除占位
- 从尾部向前跳过连续的 `USER` 消息；这些最新用户输入属于保留区，不进入 compact source
- 在“去掉末尾 `USER`”后的视图上，若尾部存在未完成的 tool call 链，则从对应的 `ASSISTANT(tool_calls...)` 起整体保留，不进入 compact source
- 这里的“未完成”指 assistant 声明的 `tool_calls` 尚未全部在后续 `TOOL(tool_result)` 消息中闭合
- 若某段 `ASSISTANT(tool_calls...) -> TOOL(tool_result)...` 已完整闭合，则它属于稳定历史，可以被 compact
- 若压缩前缀为空，则返回 `None`

`insert_seq` 指向第一条保留消息的 `seq`；若全部消息都可压缩（无保留尾部），则 `insert_seq = items[-1].seq + 1`。

## 8. Usage 记录

`agent_histories.usage` 对应 `HistoryUsage`（`src/model/dbModel/historyUsage.py`），当前字段包括：

- `estimated_prompt_tokens`
- `prompt_tokens`
- `completion_tokens`
- `total_tokens`
- `compact_stage`
- `overflow_retry`
- `model`（本次推理实际使用的模型标识 `model@provider`，历史行可能为 `None`）

`compact_stage` 取值：

- `none`：本轮未触发 compact
- `pre`：请求发出前触发了 compact
- `post`：assistant 已成功写入 history，随后触发了 post-check compact

口径说明：

- `estimated_prompt_tokens` 存的是**本次请求发出前**的 `snapshot.current_tokens`；
- `prompt_tokens` / `completion_tokens` / `total_tokens` 是本次请求的上游真值；
- 活动 metadata 的 `estimated_prompt_tokens` 与 history 同源。

注意：

- post-check 发生在 assistant 已成功落盘之后
- 因此若 post-check compact 失败，history 中仍保留该 assistant 的 `SUCCESS` 状态（且满足 `usage.prompt_tokens >= trigger_tokens` 时仍会回写 `compact_stage="post"`），同时异常会继续抛给上层

## 9. 启动恢复

`persistenceService.load_agent_history_message()` 在恢复 history 时调用 `gtAgentHistoryManager.get_agent_history_after_compact(agent_id)`，按最新 `COMPACT_SUMMARY` 裁剪加载范围：

- 若存在 `COMPACT_SUMMARY`，只保留最新 `COMPACT_SUMMARY` 及其之后的消息
- 若不存在 `COMPACT_SUMMARY`，则保留全部消息

保证运行时内存窗口与重启后的恢复窗口一致，compact 前的旧前缀不会重新回到运行时 history。

## 10. 已知时序特征

1. `pre-check` 与 `post-check` 都可能触发 compact，但 `compact_stage` 只记录本轮最终发生的阶段语义：`none / pre / post`（若 `pre` 已触发，后续 `post` 不会覆盖为 `post`）。
2. 若本轮已经触发 `pre-check compact`，则 overflow retry 不会再次走 compact。
3. post-check 在 assistant 已写入 history 后执行，因此调用方需要接受“history 中已有成功回复，但当前调用仍抛异常”的时序。
