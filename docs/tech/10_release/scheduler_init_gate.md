# 未初始化场景下的调度闸门方案

本文档用于讨论以下问题：

- 用户首次使用时，后端已经启动，但尚未配置可用的 LLM
- 若不拦截调度，运行时恢复 Team / Room 后会进入调度链路
- 调度继续向下执行后，会在推理阶段因无可用 LLM 配置（`llm_providers` / `default_models` 未配置）而报错
- 用户完成初始化配置后，页面上仍可能看到之前遗留的失败状态

相关现状参考：

- [docs/design/2026-04-12-quick-init-modal/step1_product.md](../../design/2026-04-12-quick-init-modal/step1_product.md)
- `src/backend_main.py`
- `src/service/teamService.py`
- `src/service/schedulerService.py`
- `src/service/llmService.py`
- `src/service/agentService/jobConsumer.py`

## 0. 当前基线

本文档基于当前代码状态讨论，先说明一个已经完成的前置变化：

- `schedulerService` 已不再负责“挂住主进程直到退出”
- `schedulerService` 当前只保留普通 service 职责：`startup()` / `start_schedule()` / `stop_schedule()` / `start_scheduling()` / `shutdown()`
- 主进程退出等待现在由 `backend_main` 自己维护，通过内部 `_shutdown_event` + `request_shutdown()` 实现

也就是说，本文讨论的“调度状态”仅指 `schedulerService` 内部的调度状态，不涉及主进程生命周期管理。

## 1. 问题定义

当前实现中，“未配置 LLM”虽然不会阻止后端启动，但不会阻止调度启动。

现有链路大致如下：

1. 后端启动
2. 恢复 Team runtime
3. `teamService.restore_team()` 恢复运行态后进入房间调度
4. Room 激活后发布调度事件
5. Scheduler 创建 Agent task 并启动 worker 消费
6. 推理阶段读取 `setting.llm_providers` 与 `setting.default_models`
7. 因无可用 LLM 抛错，任务被标记为 `FAILED`，Agent 进入 `FAILED`

这会导致两个问题：

- “未初始化”被错误地表现成“运行失败”
- 用户完成初始化配置后，运行时里已经留下失败任务和失败状态，页面体验很差

## 2. 目标

目标不是阻止后端启动，而是阻止“未初始化时进入调度”。

期望行为：

- 未配置 LLM 时，后端、Web Console、配置接口、状态接口都可以正常工作
- 未配置 LLM 时，不允许房间进入 Agent 调度链路
- 用户完成 Quick Init 后，可以统一开启调度
- 不需要在每个 Agent 上单独做“失败恢复”作为主流程

## 3. 核心思路

为 `schedulerService` 增加一个“全局调度闸门”与调度状态。

这里需要区分两层状态：

- service 生命周期状态
  - 所有 service 统一只有两态：`startup / shutdown`
- scheduler 的调度状态
  - 仅属于 `schedulerService` 自身
  - 表示“当前是否允许进入调度链路”

`ScheduleState` 统一定义在 `src/constants.py` 中（继承 `EnhanceEnum`），由 `schedulerService` 维护当前调度状态：

```python
class ScheduleState(EnhanceEnum):
    """调度闸门状态。"""
    STOPPED = auto()    # 调度未开启或已显式停止
    BLOCKED = auto()    # 前置条件不满足（如未配置 LLM）
    RUNNING = auto()    # 允许房间激活、创建 task、启动 consumer
```

语义如下：

- `STOPPED`
  - 调度未开启，或被显式停止（无阻塞原因）
- `BLOCKED`
  - 前置条件不满足导致调度被阻塞，并伴随可读的 `not_running_reason`
  - 常见原因：未配置可用 LLM（`"未配置大模型服务，请到后台配置大模型服务"`）、演示模式冻结数据（`"演示模式已冻结数据"`）、或禁用最后一个可用 LLM（`"无可用的大模型服务"`）
- `RUNNING`
  - 允许房间激活、允许创建 Agent task、允许 worker 消费

说明：

- 这里不建议叫 `pending`
- 因为当前语义不是“等待某个异步操作自动完成”，而是“被前置条件阻塞”
- `blocked` / `waiting_for_init` 比 `pending` 更准确

基于该设计，`schedulerService` 实际提供以下闸门与调度接口：

| 方法 | 说明 |
|------|------|
| `startup()` | 初始化调度器，订阅 `ROOM_TURN_SCHEDULED` 与 `TASK_EVENT_APPENDED` 事件；**不自动调用 `start_schedule()`**，需由 `backend_main.py` 在恢复完所有 enabled team 后统一调用 |
| `shutdown()` | 关闭 service，退订事件、停止全部调度协程并复位调度状态 |
| `get_schedule_state() -> ScheduleState` | 返回当前调度状态 |
| `get_schedule_not_running_reason() -> str` | 返回调度未运行原因（仅在非 `RUNNING` 状态时可能有值） |
| `start_schedule() -> None` | 执行前置条件检查（演示模式只读 / `configUtil.is_initialized()`）；满足则进入 `RUNNING` 并自动调用 `start_scheduling(team_name=None)`，不满足则进入 `BLOCKED` 并记录原因 |
| `stop_schedule(reason: str = "") -> None` | 显式停止或阻塞调度：传入非空 `reason` 时切到 `BLOCKED`，空字符串时切到 `STOPPED` |
| `start_scheduling(team_name: str \| None = None)` | 统一开始调度入口：仅在 `RUNNING` 时执行，依次调用 `chat_room.activate_rooms(team_name)` 与 `reconcile(team_name)` |

## 4. 状态流转

### 4.1 启动时

- 阶段 1：`schedulerService.startup()` 仅订阅事件总线（此时闸门仍为 `STOPPED`）
- 阶段 4：`backend_main.py` 完成所有 enabled team 的 `teamService.restore_team(...)` 恢复
- 恢复完成后，由 `backend_main.py` 统一开启闸门：
  - 若处于演示模式只读态（`demo_mode.read_only`），调用 `schedulerService.stop_schedule("演示模式已冻结数据")`，进入 `BLOCKED`
  - 否则调用 `await schedulerService.start_schedule()`：若 `configUtil.is_initialized()` 为真，切到 `RUNNING` 并自动触发 `start_scheduling(team_name=None)`；若尚未配置可用 LLM，切到 `BLOCKED`

### 4.2 Quick Init 成功后

- `QuickInitHandler` 保存 `llm_providers` 与 `default_models.primary` 配置成功
- 调用 `await schedulerService.start_schedule()`
- 若存在可用 LLM，调度状态切到 `RUNNING` 并激活全部 team
- 若条件仍不满足，调度状态维持 `BLOCKED`

### 4.3 用户后来又禁用了全部 LLM

- 设置页 `LlmConfigHandler.post()`（`src/controller/settingController.py`）保存配置后检查 `not configUtil.is_initialized()`
- 调用 `schedulerService.stop_schedule("无可用的大模型服务")`
- 因传入了非空 `reason`，调度状态切到 `BLOCKED`（`not_running_reason="无可用的大模型服务"`），拦截新的 worker 拉起

### 4.4 进程退出时

- `schedulerService.shutdown()` 关闭 service
- `backend_main` 仍负责等待退出信号并统一调用各 service 的 shutdown

## 5. 调度闸门拦截位置

为了避免“绕过某个入口仍然进入调度”，闸门在多处同时守卫：

### 5.1 拦截房间激活与对账

位置：

- `backend_main.py`（先完成 `teamService.restore_team()`，最后再调 `start_schedule()`）
- `schedulerService.start_scheduling(team_name)`

机制：

- `restore_team()` 在未初始化时仍恢复 Agent / Room / history，但不直接开启调度
- `start_scheduling()` 入口显式检查 `_schedule_state != ScheduleState.RUNNING`，非 `RUNNING` 时直接跳过房间激活与对账，作为兜底防线

注意：

- 这里不需要恢复 `schedulerService.run()` 一类阻塞入口
- 调度闸门建立在 `startup()` / `start_schedule()` / `start_scheduling()` / `shutdown()` 结构上

### 5.2 拦截事件驱动与 Worker 拉起

位置：

- `schedulerService._on_room_turn_scheduled()`
- `schedulerService._on_task_event_appended()`
- `schedulerService.ensure_job()` / `reconcile()`

机制：

- `_on_room_turn_scheduled()` 与 `_on_task_event_appended()` 在演示只读模式（`demo_mode.read_only`）下直接返回，不产生任何入队写库
- `ensure_job()` 仅在 `_schedule_state == ScheduleState.RUNNING` 时才调用 `start_agent_worker()` 拉起消费协程
- `reconcile()` 在闸门非 `RUNNING` 时同样跳过批量拉起 worker；待 `start_schedule()` 切到 `RUNNING` 后会统一执行 `start_scheduling(team_name=None)`（含 `activate_rooms` + `reconcile`）恢复消费

## 6. 为什么不建议以“逐个 Agent 恢复”为主方案

如果把主逻辑做成：

- 先允许调度报错
- 然后用户初始化成功后，再逐个恢复 FAILED Agent / FAILED task

会有几个问题：

- “未初始化”与“真实运行失败”被混在一起
- 需要识别并清理特定错误文案
- 恢复逻辑会散落到 Agent / Task / 前端多个层面
- 首次进入页面时，用户已经看到了失败态，体验仍然不好

因此更合理的主路径应该是：

- 未初始化时，根本不要进入调度
- 初始化完成后，再统一放开调度

## 7. 对现有运行时恢复流程的影响

建议保留“基础恢复”，只禁止“进入调度”。

也就是说，未初始化时仍然可以做：

- 加载 Team runtime
- 加载 Agent 实例
- 加载房间
- 恢复历史消息
- 恢复房间 read index / turn pos

但不要做：

- 激活房间调度
- 创建 Agent task
- 启动 Agent consumer
- 发起 LLM 推理

这样可以保证：

- 页面仍能展示已有 Team / Room / 历史消息
- Quick Init 完成后，无需重新加载整套基础数据结构
- 只需要统一开启调度即可

## 8. Quick Init 完成后的建议行为

`QuickInitHandler` 不应只负责写 `setting.json`，还应负责把系统从“未初始化阻塞态”切到“可调度态”。

建议在保存成功后追加：

1. 更新内存配置
2. 调用 `schedulerService.start_schedule()`

这样用户在 Quick Init 完成后，不需要手动重启后端，也不需要逐个恢复 Agent。

关于内存配置一致性：

- `configUtil.update_setting(mutator)` 会同时更新磁盘文件和内存中的 `SettingConfig`
- `llmService` 在运行时通过 `configUtil.get_app_config().setting` 动态读取 `llm_providers` 与 `default_models`
- `configUtil.is_initialized()`（底层读取 `SettingConfig.is_llm_configured`）动态检查 `llm_providers` 中是否存在已启用且含可用模型的提供商
- 因此 `update_setting` 完成后，内存中的 LLM 配置立即可用，不需要额外的 `llmService.reload()`

## 9. 前端配合建议

后端修复是主方案，前端只做体验收尾。

建议前端做两件事：

- 首屏优先读取 `/system/status.json`
- Quick Init 成功后，重新 bootstrap 页面状态，并清空旧错误提示

这样可以避免：

- 首屏并行请求留下的错误 toast 继续残留
- 配置完成后页面仍显示旧错误文案

## 10. 落地范围汇总

1. `src/constants.py` 定义 `ScheduleState`：`STOPPED / BLOCKED / RUNNING`
2. `schedulerService.startup()` 仅订阅事件；`backend_main.py` 在恢复完 enabled team 后统一调用 `start_schedule()`（演示只读模式则调用 `stop_schedule("演示模式已冻结数据")`）
3. `start_schedule()` 负责根据演示模式与 `configUtil.is_initialized()` 切换到 `RUNNING` 或 `BLOCKED`，并在成功时自动调用 `start_scheduling(team_name=None)` 激活并全量对账所有已恢复的 team
4. `start_scheduling()` 在调度状态非 `RUNNING` 时直接返回，否则执行房间激活与对账
5. `_on_room_turn_scheduled()` / `_on_task_event_appended()` 拦截演示只读模式，`ensure_job()` / `reconcile()` 仅在 `RUNNING` 时拉起 worker
6. `QuickInitHandler` 成功后调用 `start_schedule()`；`LlmConfigHandler` 禁用最后一个可用 LLM 时调用 `stop_schedule("无可用的大模型服务")` 切入 `BLOCKED`
7. 前端 Quick Init 成功后清理旧错误并重新加载系统状态

补充说明：

- `backend_main` 的退出等待模型已完成，不属于本方案改动范围
- 本方案只处理“允许不允许调度”，不再讨论谁来 `await` scheduler

## 11. 已确认的设计决策

以下问题已在实现中落地确认：

- **`ScheduleState` 与原因暴露给前端**：`/system/status.json` 返回 `schedule_state` 与 `not_running_reason` 字段，前端可据此显示“调度已阻塞”及具体原因 vs “调度运行中”
- **`BLOCKED` 原因以 `not_running_reason` 文本区分**：当前涵盖未配置 LLM（`"未配置大模型服务，请到后台配置大模型服务"`）、演示模式只读（`"演示模式已冻结数据"`）以及禁用全部 LLM（`"无可用的大模型服务"`），不额外引入细分枚举
- **禁用最后一个 LLM 时切入 `BLOCKED`**：`LlmConfigHandler.post()` 检测到 `not configUtil.is_initialized()` 后调用 `stop_schedule("无可用的大模型服务")` 切入 `BLOCKED`（只拦新拉起，已在排空的存量 worker 让其自然结束/失败，不强制 kill）

## 12. 当前建议结论

本问题的主修复方向应是：

- 保持 service 生命周期与调度状态分离
- 为 `schedulerService` 引入 `ScheduleState`
- 未初始化时只恢复基础 runtime，不进入调度
- 初始化完成后统一尝试开启调度，再触发调度

这个方案比“让每个 Agent 在失败后自行恢复”更简单，也更符合系统语义。
