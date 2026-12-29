# 设计评审 r3：Task 与 Event 附件支持

- 评审人：总架构师（ID 39）
- 日期：2026-12-30
- 评审对象：`docs/design/2026-12-30-task-resource-attachments/`（step1 / step2 / step3，2026-12-30 01:14 修订稿）
- 版本关系：r1（资源 #508）→ r2（资源 #509，并入 Operator 4 条拍板）→ **r3（本版，复核 01:14 修订稿）**

---

## 0. 结论

**通过（可以进入实现）**。r2 的 4 条拍板与 6 条必改项在修订稿里**逐条落实**（§1 有行号核对）；本轮只剩 **4 个实现细节 + 1 处笔误**（§2），都不拦开工，建议顺手补进 step2 / T3 / T4，避免实现时再撞一次。

---

## 1. 已落实确认（对着修订稿逐条核）

| 来源 | 修订稿位置 | 状态 |
|---|---|---|
| 拍板 D1（`resource_ids` 可空，NULL=无附件） | step2 §2.2（`:34-45`）、§3.3.1「空值约定」（`:96`）+ 两模型 `null=True` | ✅ |
| 拍板 D2（纯引用、不做快照，并写了理由） | step2 §1（`:12`）、step1 目标 3（`:20`） | ✅ |
| 拍板 D3（允许删除、不改 `delete_resource`） | step2 §1（`:13`）、step1 目标（`:21`） | ✅ |
| 拍板 D4（`missing` 只覆盖记录不存在，不预检 blob） | step2 §3.3.2 第 3 条（`:122`）、step3 验收（`:42`） | ✅ |
| A1（WS 不能在同步回调里 await） | step2 §3.3.2 第 4 条（`:137`）前移到 taskService 推送出口；step3 T4（`:29`）改成「wsController 保持同步序列化、消费载荷里的 attachments」 | ✅（细节见 §2-R1/R2） |
| A2（7 个 `append_event` 调用点） | step2 §3.3.1（`:105`）逐点列了 `856/952/1240/1406/1868/1940/2052`；step3 T3（`:28`） | ✅ |
| A3（工具层 `given`） | step2 §4.1（`:149`） | ✅ |
| A4（`is_user_writable_path` 名字 / #771 断言 / 4 类用例） | step2 §3.2.1（`:69`、`:71`）；step3 T2（`:27`）、T7（`:32`） | ✅ |
| A5（0034 包 `BEGIN/COMMIT` + 幂等口径） | step2 §2.1（`:23-30`）；step3 验收（`:38`）改成账本口径 | ✅ |
| A6（schema 快照 + digest） | step2 §4.1（`:151`）；step3 T7（`:32`）+ 验收（`:45`） | ✅ |
| 小建议：常量同处 / `_attachment_day()` 改名 / 两处 `build_task_event_line` 调用点 / 终态分支只渲染事件附件 / 空 content 检查 | step2 §3.1（`:51-57`）、§3.2.1（`:70`）、§4.2（`:162-163`）、§3.3.1（`:104`） | ✅ |
| 落单建议：T5 依赖前移到 T3 | step3 依赖图（`:12-17`）、T5 行（`:30`） | ✅ |

---

## 2. r3 剩余 4 条实现细节 + 1 处笔误

### R1. `TASK_CREATED` 的发布点不在 `_publish_task_changed`，会被漏掉
- `create_task` 里是**内联发布**：`_mb.publish(_MBT.TASK_CREATED, task=task, stage_total=len(chain) + 1, stage_done=1)`（`taskService.py:1257`），并没有走 `_publish_task_changed`。
- step2 §3.3.2 第 4 条只点了 `_publish_task_changed` / `_publish_event_appended` ⇒ TASK_CREATED 这条（恰恰是 step1 验收标准 3 与 step3 验收都点名的一条）没有地方挂附件。
- 另：`_publish_event_appended` 目前是**同步 def**（`:627`），7 个调用点（`864 / 962 / 1258 / 1410 / 1874 / 1947 / 2059`）全在 async 上下文里 ⇒ 建议直接定死为「改 async 并 await」，别留「或改为 async」的开放项。

### R2. 推送载荷怎么带 `attachments` 要写清楚，否则会被 wsController 的既有逻辑丢掉
- `TASK_EVENT_APPENDED`：wsController 只在 `task_event` **不是 dict** 时才重新序列化（`wsController.py:265-267`：`if raw_event is not None and not isinstance(raw_event, dict)`）。若 taskService 仍传 ORM 对象 + 另挂一个 `attachments` 键，wsController 会重新 `_serialize_event(event)`，把附件丢掉。
  ⇒ 约定：**taskService 侧传已序列化的 event dict（含 `attachments`）**，靠这个 `isinstance(dict)` 分支原样透传。
- `TASK_CREATED` / `TASK_CHANGED`：wsController 用 `raw_task.to_json()` 重建 task dict（`wsController.py:248-256`），taskService 另挂的字段进不去。
  ⇒ 约定：wsController 消费 `payload["attachments"]`（或 taskService 侧就把 `attachments` 塞进 `task_dict` 再发 dict）。
- 这两条建议直接写进 step2 §3.3.2 第 4 条 / T4，否则 T4 实现时必然要再定一次。

### R3. 「出口统一 `[]`」只覆盖了 `to_json()`，漏了 `model_to_dict` 的 5+2 处
- 现在 step2 §2.2（`:45`）说「`GtAgentTask.to_json()`、`_serialize_event()` 归一为 `[]`」。但 task 的对外回复有**大量**直接用 `model_to_dict(task, recurse=False)` 的地方，不经过 `to_json()`：
  - `get_task`（`taskService.py:2254`）
  - `list_tasks` → `_task_to_dict_with_actor_names`（`:2514`）
  - `update_task` 各动作回执（`:890 / 1420 / 1880 / 1953 / 2068`）
- ⇒ 无附件的任务在这几条路径会出 `resource_ids: null`，与 WS 的 `[]` 不一致，正撞 step1 验收标准 3「接口与推送一致」。
- 两个解法（选一个写进设计）：
  1. **推荐**：`ResourceIdListField.python_value` 对 `NULL` 直接返回 `[]`（DB 仍存 `NULL`，D1 的「落库 NULL」不受影响；既然 D1 已定 `NULL ≡ []`，读模型无需区分），出口天然全一致，一处改动覆盖 7 个调用点；
  2. 抽一个 `_task_dict(task)` 收口，把上面 7 处都换过去并做归一。
- 事件侧没问题：`_serialize_event`（`:586`）覆盖 `get_task` / `get_event` / `list_events` / WS 四处。

### R4. `get_task_event` / `list_task_events` 注入 `attachments` 时别重复查库
- 设计把 `_resolve_attachments_map` 写成一个批量接口（`dict[int, dict]`）。要注意 `list_task_events` 与 `get_task` 里事件列表都是走 `_serialize_events_with_actor`（`:611`），注入应挂在这一步的同一个批量调用上，而不是逐事件查一次；`get_task` 里 task 的 `resource_ids` 与各事件 `resource_ids` 建议合并成**一次** `_resolve_attachments_map` 调用（一个 IN 查询）。写成硬约束（「每个出口最多一次批量查询」）免得实现走成 N+1。

### R5. 笔误：step1 两个「4.」
- step1 `:21`「4. 允许删除与降级」与 `:22`「4. 不限文件类型」重号，后面 5/6 顺延即可。

---

## 3. 仍然成立的前置事实（r2 §3 摘要，供实现自查）

- 迁移号 0034 正确；`_ensure_db_not_ahead_of_code`（`src/db.py:200-215`）拒「库比代码新」。
- `AttachmentListField` 在 `gtRoomMessage.py:13`（不在 `base.py`）；`ResourceIdListField` 放 `base.py` 没问题。
- 任意 MIME 放开安全：`content` 端点危险类型降 `text/plain` + 一律 `Content-Disposition: attachment`（`resourceController.py:68-108`）。
- `list_resources(include_system=False)` 默认排除 `/.system/%`（`resourceService.py:640-648`）⇒ `/.system/task/` 不进资源管理列表。
- `_format_attachment_line`（`promptBuilder.py:144`）格式与设计里写的那行逐字一致；`build_task_event_line`（`:586`）两处调用点（`:428` 的 latest_event、events 列表）。
- `gtResourceManager.get_resources_by_ids(team_id, ids)`（`gtResourceManager.py:219`）自带 team 条件，缺键即「不存在/跨团队」。

---

## 4. 落单

step3 T1→T7 依赖链已按上轮建议把 T5 前移到 T3，其余不变。建议 T3 行补一句 R3/R4（出口归一位置 + 每出口一次批量查询），T4 行补 R1/R2（TASK_CREATED 内联发布点 + 载荷 dict 约定）。补完这几行即可开工。
