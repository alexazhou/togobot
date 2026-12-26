# 状态持久化与恢复

本文描述系统如何把运行过程中的关键状态写入数据库，以及在进程重启或 Team runtime 重建后如何恢复。

---

## 总体原则

系统把“配置”和“运行状态”拆开处理：

- 配置：Team / Agent / Room 的定义信息，存放在各自的业务表中
- 运行状态：Agent history、Schedule jobs、Room messages、Room read index、`speaker_index` 等，单独持久化

恢复时按层级处理：

- **Agent 侧**分两步：`load_team_agents` 创建并启动内存 `Agent` 实例 → `restore_team_agents_runtime_state` 灌回 history、处理遗留 RUNNING job 并设置初始状态；
- **Room 侧**已收敛为一步：`load_team_rooms` 内部对每个房间调用 `load_room_with_state`（建壳 + 恢复运行状态 + 置 `_runtime_state_ready = True`），避免出现「未装载运行态的空壳房间被写入或激活」的中间态；
- **Team 侧**通过 `restore_team` 总控编排。

---

## 持久化的状态

当前需要跨进程保存的运行状态如下：

| 对象 | 状态内容 | 存储位置 |
| --- | --- | --- |
| `Agent` | LLM 对话历史 | `agent_histories` |
| `Agent` | 调度任务队列状态 | `schedule_jobs` |
| `ChatRoom` | 房间消息 | `room_messages` |
| `ChatRoom` | `agent_read_index`（含 Agent 游标与 Operator 游标 `"-1"`） | `rooms.agent_read_index` |
| `ChatRoom` | `speaker_index`（DB 列名 `turn_pos`，`NULL` 表示 IDLE） | `rooms.turn_pos` |

说明：

- `Agent` 的 system prompt、driver 配置、工作目录不属于 runtime state，它们来自 Team / Agent / RoleTemplate 配置；执行环境（`exec_env` / 容器会话）仅存在于 Driver 内存，重启后一律回到宿主（`ExecEnv.HOST`）
- `ChatRoom` 的成员列表、房间名、房间类型、初始 topic、`max_rounds`（DB 列名 `max_turns`）属于配置，不属于 runtime state

---

## 写入时机

### Agent history

每当 Agent history 追加或更新消息时，会同步写入 `agent_histories`：

```text
AgentHistoryStore.append_history_message(...) / finalize_history_item(...)
  └── gtAgentHistoryManager.append_agent_history_message(...) / update_agent_history_by_id(...)
```

写入内容包括：`agent_id`、`seq`、`role`、`tool_call_id`、`message`、`status`、`tags`、`usage`、`error_message`。

### Room messages

房间消息统一通过 `ChatRoom.add_message()` → `_append_message()` → `RoomMessageStore.append_and_assign_seq()` 追加：

- 写入前校验 `_runtime_state_ready`（未装载运行态的房间拒绝写入，抛 `room_state_not_ready`）
- 插入即分配单调递增的 `seq` 并落库 `room_messages`，同时裁剪内存列表至最近 `RoomMessageStore.WINDOW_SIZE`（100）条并广播 `ROOM_MSG_ADDED`
- 空房间首次激活时，`activate_scheduling()` 先调用 `_scheduler.enter_idle_from_init()` 静默退出 `INIT`，再写入初始系统消息

### Room read index / speaker_index

房间运行中通过 `RoomScheduler.persist_state()` 把读游标和发言位写回 `rooms` 表（`INIT` 态不写库）：

- `agent_read_index`：合并后的字典，key 为 `str(agent_id)`，其中 `"-1"`（`OPERATOR_READ_INDEX_KEY`）代表人类 Operator 的读游标
- `speaker_index`（落库列 `turn_pos`）：`int | None`，`None` 表示房间当前为 `IDLE`

典型写入路径：

```text
ChatRoom.get_unread_messages(...)
ChatRoom.add_message(...)          # 唤醒房间时
RoomScheduler.handle_finish_request(...)
RoomScheduler.cancel_current_turn() + room.persist_state()
  └── gtRoomManager.update_room_state(room_id, id_keyed, speaker_index)
```

---

## 恢复入口

### 进程启动

进程启动后（`src/backend_main.py` 阶段 4 与调度闸门），当前恢复链路是：

```text
backend_main.py
  ├── for team in gtTeamManager.get_all_teams(enabled=True):
  │     └── teamService.restore_team(
  │           team.id,
  │           workspace_root=...,
  │           running_task_error_message="task interrupted by process restart",
  │         )
  │           ├── _sync_team_agent_status_with_dept_tree(team.id)
  │           ├── agentService.load_team_agents(team.id, ...)
  │           ├── roomService.load_team_rooms(team.id)          # 建壳 + 恢复运行状态一步到位
  │           ├── agentService.restore_team_agents_runtime_state(team.id, ...)
  │           └── schedulerService.start_scheduling(team.name)  # 启动期闸门尚未开启，此处跳过
  │
  └── 调度闸门（全部 Team 恢复完成后统一开启）：
        ├── 若 demo_mode.read_only → schedulerService.stop_schedule("演示模式已冻结数据")
        └── 否则 → schedulerService.start_schedule()
              ├── 检查演示模式 / LLM 初始化前置条件（不满足则切 BLOCKED）
              ├── 切 RUNNING
              └── schedulerService.start_scheduling(team_name=None)
                    ├── roomService.activate_rooms(None)
                    └── schedulerService.reconcile(None)        # 补齐 job 并批量拉起 Worker
```

### Team runtime 重建

Team 热更新（`hot_reload_team`）或 Team 级重启时，走的是同一套 Team runtime 生命周期：

```text
teamService.restart_team_runtime(team_id)
  ├── stop_team_runtime(team_id)
  │     ├── schedulerService.stop_scheduler_team(team_id)
  │     ├── agentService.unload_team(team_id)
  │     └── roomService.close_team_rooms(team_id)
  └── restore_team(team_id)
```

运行期调度闸门已处于 `RUNNING`，因此 `restart_team_runtime` 内部调用 `restore_team` 末尾的 `schedulerService.start_scheduling(team.name)` 会直接激活该 Team 的房间并执行 `reconcile(team.name)`。

两条路径语义一致：

- 应用重启：没有旧内存对象需要停止，逐 Team `restore_team` 后由 `start_schedule()` 统一开闸激活
- Team 热更新：先 `stop_team_runtime` 停旧 runtime，再 `restore_team` 重建并即时恢复调度

---

## Agent 恢复

### load：创建并启动内存 Agent

`agentService.load_team_agents(team_id, workspace_root=...)` 做的事情是：

- 从数据库读取 Team 下在职（`EmployStatus.ON_BOARD`）Agent 配置及 RoleTemplate
- 构建 system prompt、driver config、workdir 与 `prompt_refresh_fn`
- 创建内存 `Agent` 实例并调用 `await agent.startup()`（启动 Driver）

这一步只创建并启动对象，不恢复 history 与 job 状态。

### restore runtime state：恢复 history、job 与初始状态

`agentService.restore_team_agents_runtime_state(team_id, running_task_error_message=...)` 遍历该 Team 已加载的内存 Agent，逐个调用 `_restore_agent_runtime_state(agent, running_task_error_message=...)`：

```text
_restore_agent_runtime_state(agent, running_task_error_message=...)
  ├── persistenceService.load_agent_history_message(agent_id)   # 按最新 COMPACT_SUMMARY 裁剪
  ├── agent.inject_history_messages(items)
  ├── 非 demo_mode.read_only 时：
  │     ├── persistenceService.fail_running_tasks(agent_id, error_message=...)
  │     └── agentActivityService.fail_started_activities(agent_id, error_message=...)
  └── first_job = gtScheduleJobManager.get_first_unfinished_job(agent_id)
      agent._restore_initial_status(
          AgentStatus.FAILED if (first_job and first_job.status == ScheduleJobStatus.FAILED) else AgentStatus.IDLE
      )
```

行为要点：

- history 按最新 `COMPACT_SUMMARY` 裁剪后直接注回内存
- 遗留 `RUNNING` job 会在恢复时统一标记为 `FAILED`，遗留 `STARTED` 活动同步标为 `FAILED`
- 失败原因区分恢复场景：
  - 进程重启：`task interrupted by process restart`
  - Team runtime 重建：`task interrupted by team runtime restart`
  - 单体热重载（`hot_reload_agent`）：`Agent attributes reloaded`
- 初始状态通过包内方法 `agent._restore_initial_status(...)` 无广播回填；随后在调度闸门 `RUNNING` 下，由 `schedulerService.reconcile()` 以 `allow_failed=True` 自动拉起有未完成任务（含 `FAILED`）的 Agent 续跑

---

## Room 恢复

### 一步完成建壳与运行态恢复

`roomService.load_team_rooms(team_id)` 先关闭该 Team 旧的内存房间，再从数据库读取房间配置，逐个调用 `load_room_with_state(gt_team, gt_room)`：

```text
load_room_with_state(gt_team, gt_room)
  ├── _load_room(gt_team, gt_room)              # 建壳：创建 ChatRoom（此时 _runtime_state_ready=False）
  └── _restore_room_runtime_state(room)         # 恢复运行态并置 _runtime_state_ready=True
```

内部 `_restore_room_runtime_state(room)` 的执行步骤：

```text
_restore_room_runtime_state(room)
  ├── gtRoomMessageManager.get_room_messages(room_id, limit=RoomMessageStore.WINDOW_SIZE)
  ├── gtRoomManager.get_room_state(room_id)     # 返回 (agent_read_index, speaker_index)
  ├── 补齐消息的 sender_display_name
  ├── room.inject_runtime_state(messages=..., agent_read_index=..., speaker_index=...)
  ├── room.rebuild_state_from_history(persisted_speaker_index=speaker_index if recovered_from_db else None)
  └── room.mark_runtime_state_ready()
```

要点：

- **内存窗口化加载**：恢复时只加载最近 `RoomMessageStore.WINDOW_SIZE`（默认 `100`）条消息，避免内存随房间历史线性增长；若某 Agent 的读游标早于内存窗口起点，`RoomMessageStore._collect_unread()` 会自动从 DB 补读窗口外未读消息，不会丢消息。
- **读游标拆分**：`inject_runtime_state()` 会把持久化字典中的 `"-1"` 拆分给 `room._operator_read_index`，其余正整数 key 交给 `RoomMessageStore._agent_seq_read`，并将 `operator_read_index` 作为 `_next_seq` 的下界传给 store，防止删除尾部消息重启后 seq 回退撞号。
- **就绪守卫**：`ChatRoom._runtime_state_ready` 必须在恢复完成后置 `True`，否则 `add_message()` 与 `activate_scheduling()` 均会抛出 `room_state_not_ready`，彻底杜绝「空壳房间补写 `seq=0`」的问题。
- **激活时机**：Room 在 `load_team_rooms` 后仍处于 `RoomState.INIT` 冻结态，直到 `schedulerService.start_scheduling()` 调用 `roomService.activate_rooms()` 时才退出 `INIT`（按持久化的 `speaker_index` 还原为 `IDLE` 或 `SCHEDULING`）。
- `roomService.restore_team_rooms_runtime_state` / `restore_all_rooms_runtime_state` 仍保留作为显式重恢复工具函数，但 `teamService.restore_team` 不再重复调用。

---

## 命名规则与生命周期总结

| 命名模式 | 含义 | 典型方法 |
| --- | --- | --- |
| `load_xxx` | 读取配置并创建内存对象（Room 侧同时完成运行态装载） | `agentService.load_team_agents`、`agentService.load_all_team_agents`、`roomService.load_team_rooms`、`roomService.load_all_rooms`、`roomService.load_room_with_state` |
| `restore_xxx_runtime_state` | 恢复已存在内存对象的运行状态 | `agentService.restore_team_agents_runtime_state`、`agentService.restore_all_agents_runtime_state`、`roomService.restore_team_rooms_runtime_state`、`roomService.restore_all_rooms_runtime_state` |
| `stop_xxx_runtime` | 停止某个业务对象的整套 runtime | `teamService.stop_team_runtime`（注：`schedulerService.stop_scheduler_team` 仅停调度协程，不含 Agent/Room 卸载） |
| `restore_team` | Team 级总控恢复入口（同步在岗状态 + load + restore + 触发调度） | `teamService.restore_team` |
| `restart_xxx_runtime` | stop + restore | `teamService.restart_team_runtime` |

```text
Team runtime 生命周期：

  stop_team_runtime(team_id)
    ├── schedulerService.stop_scheduler_team(team_id)
    ├── agentService.unload_team(team_id)
    └── roomService.close_team_rooms(team_id)

  restore_team(team_id)
    ├── _sync_team_agent_status_with_dept_tree(team_id)
    ├── agentService.load_team_agents(team_id)
    ├── roomService.load_team_rooms(team_id)             # 含 _restore_room_runtime_state
    ├── agentService.restore_team_agents_runtime_state(team_id)
    └── schedulerService.start_scheduling(team.name)

  restart_team_runtime(team_id)
    ├── stop_team_runtime(team_id)
    └── restore_team(team_id)
```

---

## 注意事项

- `agent_read_index` 以 `str(agent_id)`（含 `"-1"`）形式写库，恢复时拆回 `int` key 与 `_operator_read_index`
- `GtRoom.speaker_index` 对应 DB 列 `turn_pos`，`GtRoom.max_rounds` 对应 DB 列 `max_turns`
- 进程启动时 `restore_team` 阶段调度闸门尚未打开，必须等待全部 enabled Team 恢复完成后，由 `backend_main.py` 统一调用 `schedulerService.start_schedule()` 开启闸门并激活调度
- 演示只读模式（`demo_mode.read_only`）下跳过 `fail_running_tasks` / `fail_started_activities` 写库操作，且调度闸门保持 `BLOCKED`
