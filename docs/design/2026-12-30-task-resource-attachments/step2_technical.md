# Task 与 Event 附件支持 - 技术设计文档

**日期**：2026-12-30
**状态**：规划中

---

## 1. 架构概览

遵循仓库四层架构（`controller -> service -> dal -> model -> util`），以**最小存储 + 出口批量解析**为原则：

- **存储层**：`agent_tasks` 与 `agent_task_events` 仅新增 `resource_ids`（JSON 整数数组，可空，`NULL` = 无附件），**纯引用、不做快照**——原因：任务流转中的附件均来自团队内部可控的 `resources` 表且不禁止删除，直接引用 ID 可彻底避免元数据双写不一致，同时展示时直接复用 `GtResource` 完整字段。
- **校验层**：`resourceService` 提供统一的 `resource_ids` 校验函数，确认资源存在且归属当前团队（不做反向引用限制，不改 `delete_resource`）。
- **解析层**：`taskService` 在详情、列表、事件查询及推送出口，按当前涉及的 `resource_ids` 集合批量查询 `gtResourceManager.get_resources_by_ids`，直接复用 `GtResource` 信息组装 `attachments`。
- **渲染层**：`promptBuilder` 与 Jinja2 模板将任务附件和最新事件附件注入 Agent 唤醒通知。

---

## 2. 数据库与 ORM 模型

### 2.1 迁移脚本

新增 `assets/migrate/0034_add_task_and_event_resource_ids.sql`（显式包事务，遵循 0030–0033 规范）：

```sql
BEGIN;
ALTER TABLE agent_tasks ADD COLUMN resource_ids TEXT;
ALTER TABLE agent_task_events ADD COLUMN resource_ids TEXT;
COMMIT;
```

### 2.2 ORM 模型字段

参考 `gtRoomMessage.py` 的 `AttachmentListField`，在 `src/model/dbModel/base.py` 新增 `ResourceIdListField(JsonField)`：
- 读边界：`NULL` 原样返回 `None`；非列表返回 `[]`；过滤非正整数并去重保序。
- **两个模型统一 `null=True`、`NULL` = 无附件**：
  - **`GtAgentTask`**（`src/model/dbModel/gtAgentTask.py`）：
    ```python
    resource_ids: list[int] | None = ResourceIdListField(null=True)
    ```
  - **`GtAgentTaskEvent`**（`src/model/dbModel/gtAgentTaskEvent.py`）：
    ```python
    resource_ids: list[int] | None = ResourceIdListField(null=True)
    ```
- **对外出口统一数组**：`GtAgentTask.to_json()`、`_serialize_event()` 照 `GtRoomMessage.to_json()` 口径，对外序列化时将 `None` 归一为 `[]`。

---

## 3. 常量与 Service 层设计

### 3.1 常量（`src/service/resourceService.py`）

与 `MAX_CHAT_ATTACHMENT_COUNT` 对齐放在 `resourceService.py`：

```python
MAX_TASK_ATTACHMENT_COUNT = 10
```

### 3.2 `resourceUtil.py` 与 `resourceService.py`

#### 3.2.1 路径自动生成：`/.auto/task` 别名

与现有 `/.auto/chat` → `/.system/chat/<yyyyMMdd>/` 保持完全对称：

1. **`src/util/resourceUtil.py`**：
   - 新增 `TASK_ATTACHMENT_PREFIX = "/.system/task/"`（与 `CHAT_ATTACHMENT_PREFIX` 同处于 `SYSTEM_RESERVED_PREFIX` 下，默认不进「设置 → 资源管理」普通资源列表）。
   - 新增 `AUTO_TASK_ALIAS = "/.auto/task"` 与 `is_auto_task_alias(resource_path)`（带不带结尾 `/` 均可）。
2. **`src/service/resourceService.py`**：
   - `is_user_writable_path`（原名，非 `is_uploadable_system_path`）：除 `CHAT_ATTACHMENT_PREFIX` 外，同步放行 `TASK_ATTACHMENT_PREFIX`。
   - `_chat_attachment_day()` 重命名为 `_attachment_day()`，供 chat 与 task 共用（UTC `yyyyMMdd`）。
   - `resolve_auto_resource_path(resource_path)`：新增 `is_auto_task_alias(text)` 分支，展开为 `f"{TASK_ATTACHMENT_PREFIX}{_attachment_day()}/"`；其余 `/.auto/**` 仍拒，提示文案更新为同时说明支持 `/.auto/chat` 与 `/.auto/task`（需同步更新 `tests/unit/service/test_resource_service.py` 中原 `#771` 断言）。
   - **Web 前端直接上传**：在任务创建/详情直接上传附件时，可将 `resource_path` 设为 `/.auto/task`（或 `/.system/task/<yyyyMMdd>/<短随机前缀>_<filename>`，与聊天发图一致避免重名冲突）。

#### 3.2.2 公共 `resource_ids` 校验

抽取公共校验逻辑，消除与 `build_chat_attachments` 的重复代码：

```python
async def validate_resource_ids(
    team_id: int,
    resource_ids: Sequence[int | str] | None,
    *,
    max_count: int,
    mime_allowlist: set[str] | None = None,
) -> list[int]:
    """解析、去重并校验 resource_ids（存在性、团队归属、可选 MIME 白名单）。"""
```

- `build_chat_attachments` 调用 `validate_resource_ids(..., max_count=MAX_CHAT_ATTACHMENT_COUNT, mime_allowlist=CHAT_ATTACHMENT_MIME_ALLOWLIST)`。
- 新增 `validate_task_resource_ids(team_id: int, resource_ids: Sequence[int | str] | None) -> list[int]`，调用 `validate_resource_ids(..., max_count=MAX_TASK_ATTACHMENT_COUNT, mime_allowlist=None)`（不限制 MIME 类型）。

### 3.3 `taskService.py`

#### 3.3.1 写入逻辑

- **空值约定**：`resource_ids` 缺省或为空列表 `[]` 时，写入 `None`（即 DB 存 `NULL` = 无附件）。
- **`create_task(..., resource_ids: Optional[list[int]] = None)`**：
  - 调用 `await resourceService.validate_task_resource_ids(team_id, resource_ids)`。
  - 若非空则写入 `GtAgentTask.resource_ids`，否则存 `None`。
  - 建单 `CREATED` 事件的 `resource_ids` 置为 `None`，避免与 `task.resource_ids` 重复。
- **`update_task(..., resource_ids: Optional[list[int]] = None)`**：
  - 互斥校验：`resource_ids` 非空时，不能与节点链编排（`append_stages` / `remove_stage_index` / `reassign_stage`）、`depends_on`、`folder_id` 同时传入（复用 `ambiguous_task_update`）。
  - 动作归一：当 `action is None` 且 `note` 为空、但 `resource_ids` 非空时，自动归一为 `action="comment"`（复用 `action_value or "comment"`）。
  - `comment` 动作校验：`note.strip()` 与 `resource_ids` 至少其一非空（支持纯附件评论）；确认 `last_note()` 与 `_truncate_event_content()` 在空 `content` 下返回空串。
  - 校验通过后，写入 `GtAgentTaskEvent.resource_ids`（`gtAgentTaskEventManager.append_event` 在 `taskService.py` 共 7 处调用点：`856 / 952 / 1240 / 1406 / 1868 / 1940 / 2052`，均保持 `resource_ids: list[int] | None = None` 缺省传 `None`，`_transition_with_event` 等按需透传）。

#### 3.3.2 批量解析 `attachments`（直接复用 `GtResource`）

新增内部辅助函数 `_resolve_attachments_map(team_id: int, id_lists: Sequence[Sequence[int] | None]) -> dict[int, dict]`：

1. 收集所有非空 `resource_id`，去重后一次调用 `await gtResourceManager.get_resources_by_ids(team_id, unique_ids)`。
2. 对每个命中的 `GtResource`，直接复用其属性构造字典：
   ```python
   {
       "resource_id": row.id,
       "filename": os.path.basename(row.resource_path or ""),
       "resource_path": row.resource_path,
       "mime_type": row.mime_type,
       "size_bytes": row.size_bytes,
   }
   ```
3. 对未命中的 `resource_id`（仅覆盖「记录不存在/已删除」；**不做磁盘 blob 预检**，读取时由 `open_content` 既有的 `resource_blob_missing` 处理），构造降级项：
   ```python
   {
       "resource_id": rid,
       "filename": "",
       "resource_path": "",
       "mime_type": "",
       "size_bytes": 0,
       "missing": True,
   }
   ```
4. 在以下出口统一注入 `attachments` 字段（同时保留 `resource_ids` 原列表，`None` 归一为 `[]`）：
   - `get_task`：为 `task_dict["attachments"]` 及 `task_dict["events"][i]["attachments"]` 注入。
   - `list_tasks`：批量解析整页任务的 `attachments`。
   - `list_task_events` / `get_task_event`：为事件注入 `attachments`。
   - **WebSocket 推送（`taskService` 推送前解析）**：由于 `wsController._on_event` 是同步回调，无法直接 `await` 查库，因此解析工作前移到 `taskService` 推送出口：`_publish_task_changed`（已 async）、`_publish_event_appended`（在 `taskService` 侧提前构造/传入已解析的 `attachments`，或将推送前组装改为 async），`wsController` 保持纯同步序列化，确保实时消息与 HTTP 查询口径及顺序完全一致。

---

## 4. Agent 工具与唤醒通知

### 4.1 Function Calling 工具（`src/service/funcToolService/tools.py`）

- `upload_resource`：更新 docstring，说明 `resource_path` 支持传 `/.auto/task`，自动展开为 `/.system/task/<yyyyMMdd>/<文件名>`。
- `create_task`：新增参数 `resource_ids: Optional[list[int]] = None`。
- `update_task`：
  - 新增参数 `resource_ids: Optional[list[int]] = None`。
  - 空白变更判断 `given` 同步纳入 `resource_ids`（`not _is_blank_update_value(resource_ids)` 视为有效变更，否则纯附件 `comment` 会被工具层拦截）。
- `get_task_detail` / `get_task_event` / `list_task_events`：自动返回 `resource_ids` 与 `attachments`。
- **Schema 快照**：上述工具签名与 docstring 变更后，需使用 `scripts/tool_schema_snapshot.py` 同步更新 `tests/fixtures/tool_schema_snapshot.json` 与 `tests/unit/service/funcToolService/test_tool_schema_nullable.py` 中的 `BASELINE_TEXT_DIGEST`。

### 4.2 唤醒载荷与模板（`jobModel.py` / `agentTurnRunner.py` / `promptBuilder.py`）

- **`ClaimedJob`**（`src/model/coreModel/jobModel.py`）：
  - 新增 `task_attachments: list[dict] = field(default_factory=list)`。
- **`TaskEventSnapshot`**（`src/model/coreModel/jobModel.py`）：
  - 新增 `attachments: list[dict] = field(default_factory=list)`。
- **`agentTurnRunner._load_claimed_job`** & **`taskService.get_latest_non_claim_task_event`**：
  - 批量解析并填充 `task_attachments` 与 `latest_event.attachments`。
- **模板渲染**（`task_turn.j2` & `task_event_line.j2`）：
  - `task_turn.j2`：进行中分支若 `task_attachments` 非空，在描述后渲染任务附件列表（格式复用 `_format_attachment_line`，并提示可用 `download_resource(resource_id=...)` 读取）；终态分支（`DONE`/`CANCELLED`）仅渲染事件附件。
  - `build_task_event_line`（两处调用点均需传 `attachments`）：若事件有 `attachments`，在事件行中附带附件摘要（如 `[附件: resource_id=23, filename="report.md", mime_type="text/markdown"]`），即使 `body` 为空也能清晰展示（`500` 字截断仅作用于 `content`，不截断附件行）。

---

## 5. HTTP API 与前端适配

### 5.1 HTTP 接口（`src/controller/taskController.py`）

- `CreateTaskRequest`：新增 `resource_ids: list[int] = Field(default_factory=list)`，透传给 `taskService.create_task`。
- `CommentTaskRequest`：`content: str = ""`，新增 `resource_ids: list[int] = Field(default_factory=list)`，校验 `bool(content.strip()) or bool(resource_ids)`。
- `TaskActionRequest`：新增 `resource_ids: list[int] = Field(default_factory=list)`，透传给 `taskService.update_task`。

### 5.2 Web 前端（`frontend/`）与 TUI（`tui/`）

- **前端类型与 Normalizer**（`frontend/src/api/normalizers/task.ts`）：
  - `Task` 与 `TaskEvent` 新增 `resource_ids: number[]` 与 `attachments: TaskAttachment[]`（兼容 `missing?: boolean`）。
- **交互组件**：
  - `AgentTaskCreateModal.vue` / `MobileTaskCreatePage.vue`：支持选择团队已有 Resource 或直接上传新文件后挂载 `resource_ids`。
  - `AgentTaskDetailModal.vue` / `MobileTaskDetailPanel.vue`：展示 `task.attachments`，支持点击预览（复用 `ResourcePreviewModal`）或下载（`/teams/<team_id>/resources/<resource_id>/content`）；评论输入区与状态操作弹窗支持附加 `resource_ids`。
  - `AgentTaskEventTimeline.vue`：在每条事件正文下方渲染 `event.attachments`。
- **TUI**：在任务详情与事件时间线渲染中追加附件行展示 `[#resource_id] filename`。

---

## 6. 测试设计

1. **单元测试**：
   - `ResourceIdListField` 读边界（过滤负数/字符串/脏数据、去重）。
   - `resourceService.validate_task_resource_ids`：任意 MIME 放行、跨团队拒绝、不存在拒绝、超上限拒绝、去重保序。
   - `taskService`：`create_task` / `update_task`（含纯附件 `comment`、节点编排互斥校验）、`_resolve_attachments_map` 批量解析与 `missing: true` 降级。
   - `promptBuilder`：`task_turn.j2` 与 `build_task_event_line` 附件渲染（含空正文带附件）。
2. **集成 / API 测试**：
   - 端到端验证：上传 Resource → 创建带附件 Task → Agent 唤醒通知可见附件 → `update_task(action="advance", resource_ids=[...])` → `GET /tasks/<id>.json` 与 `GET /tasks/<id>/events.json` 返回完整附件。
3. **前端测试**：
   - Normalizer 对 `attachments`（含 `missing` 项）的解析单测。
   - 任务详情与时间线组件渲染附件及纯附件评论的单测。
