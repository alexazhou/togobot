# Task 与 Event 附件支持 - 产品设计文档

**日期**：2026-12-30
**状态**：规划中

---

## 1. 背景与目标

### 1.1 背景

当前协作任务系统（`agent_tasks` / `agent_task_events`）仅支持通过 Markdown 文本（`description`、`note` / `content`）描述需求与交付物。而在实际多 Agent 协作流转中，任务经常需要传递非纯文本或体积较大的文件（如需求规格书、设计稿、日志、测试报告、数据文件、截图等）。

系统已具备团队级资源服务（`resources` 表，支持上传、查询、下载、预览），且聊天室消息已支持挂载 `resource_id` 附件。但任务系统尚未打通 Resource 附件能力，导致 Agent 与 Operator 只能在任务文本中手写路径或贴 URL，无法在任务创建、接力交棒、打回、评论过程中结构化地传递与查看文件。

### 1.2 目标

1. **Task 本身支持附件**：创建任务时可挂载团队资源作为任务输入材料（需求文档、参考截图、输入文件等）。
2. **Event 支持附件**：任务流转过程中的任何事件（交棒 `advance`、打回 `reject`、暂缓 `hold`、恢复 `resume`、取消 `cancel`、评论 `comment`）均可挂载资源作为过程产出或依据。
3. **极简引用，不做快照**：Task 与 Event 仅保存 `resource_ids` 列表，不冗余存储文件名与文件类型；展示与读取时直接复用 `resources` 表的最新元数据（`resource_path`、文件名、`mime_type`、`size_bytes` 等）。
4. **允许删除与降级**：不拦截 `delete_resource` 对已被 Task/Event 引用资源的删除；资源记录不存在时，详情与时间线将其标记为 `missing: true` 降级展示（不做磁盘 blob 预检）。
4. **不限文件类型**：区别于聊天室消息仅允许图片附件的限制，任务流转中的附件允许团队内任意类型的合法 Resource。
5. **全链路贯通**：Agent 工具（`create_task` / `update_task` / `get_task_detail` / `get_task_event` / `list_task_events`）、任务唤醒通知（`task_turn.j2`）、HTTP API、WebSocket 实时推送、Web 前端与 TUI 均支持展示与流转。

---

## 2. 核心功能与使用场景

### 2.1 场景一：Operator / Agent 创建带附件的任务

- Operator 在 Web 端创建任务时，可通过资源选择器从已有团队资源中挑选，或直接上传文件（自动落到任务附件目录 `/.system/task/<yyyyMMdd>/`，不污染普通资源管理列表）；Agent 调用 `upload_resource(..., resource_path="/.auto/task")` 上传后，将返回的 `resource_id` 传入 `create_task(..., resource_ids=[12, 15])`。
- 任务进入执行者（第 1 棒）的待办时，唤醒通知中会直接列出任务附件的 `resource_id` 与文件名，执行者可直接调用 `download_resource(resource_id=12)` 拉取到工作区阅读。

### 2.2 场景二：多棒接力中的产物传递

- 第 1 棒（如后端研发）完成开发与自测后，将测试报告或接口文档通过 `upload_resource` 上传得到 `resource_id=23`，调用：
  ```
  update_task(task_id=101, action="advance", note="已完成接口实现与自测", resource_ids=[23])
  ```
- 下一棒（审核人）被唤醒时，不仅能看到任务本身的任务附件，还能在最近事件中看到第 1 棒交棒事件附带的 `resource_id=23` 文件，直接下载核验。

### 2.3 场景三：打回 / 暂缓 / 纯附件评论

- **打回（`reject`）**：审核人发现问题时，可附带错误日志或问题截图 `resource_ids=[30]`，明确指出问题依据。
- **评论（`comment`）**：任何团队成员可在评论中补充附件；支持**纯附件评论**（`note` 为空但 `resource_ids` 非空），与聊天室纯附件消息保持一致的直觉体验。

### 2.4 场景四：资源被删除后的降级展示

- 资源被创建者物理删除后，Task 与 Event 中保留原 `resource_id`。
- 详情接口与前端展示时将其标记为「资源已删除 / 不可用」（`missing: true`），不导致整个任务详情或时间线报错崩溃。

---

## 3. 边界与约束

1. **附件来源**：必须为本团队已存在的 Resource（跨团队或不存在的 `resource_id` 一律拒绝）。
2. **文件类型**：不限制 `mime_type`，任意合法 Resource 均可作为 Task / Event 附件。
3. **数量上限**：单个 Task 与单条 Event 各自最多挂载 10 个附件（`MAX_TASK_ATTACHMENT_COUNT = 10`）。
4. **不可变基线**：
   - Task 的 `resource_ids` 在创建时确定，作为任务初始输入基线；
   - 流转过程中新增的补充材料、交付物、审核依据统一挂在对应的 Event 上，保证时间线完整可追溯。
5. **去重保序**：同一列表内重复传入相同的 `resource_id` 自动去重并保留传入顺序。

---

## 4. 验收标准

1. **数据持久化**：`agent_tasks` 与 `agent_task_events` 均正确保存 `resource_ids`，重启后完整保留。
2. **权限与校验**：跨团队资源、非法 ID、超出数量上限时返回明确错误码，且不写入脏数据。
3. **接口与推送一致**：`GET /tasks/<id>.json`、`GET /tasks/<id>/events.json`、列表接口及 WebSocket `TASK_CREATED` / `TASK_EVENT_APPENDED` 返回的附件结构一致，文件名直接来自 `GtResource`。
4. **Agent 流转可用**：
   - Agent 创建/更新任务时可传 `resource_ids`；
   - Agent 在任务唤醒通知与详情查询中能看到 Task 与 Event 的附件信息，并可用 `download_resource` 读取；
   - 支持纯附件 `comment`。
5. **前端展示与交互**：Web 端支持在创建任务、任务详情评论与状态操作时选择/上传附件，并能在任务头与事件时间线中预览或下载附件。
