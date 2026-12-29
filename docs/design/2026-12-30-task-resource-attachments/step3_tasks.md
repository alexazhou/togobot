# Task 与 Event 附件支持 - 开发任务表

**日期**：2026-12-30
**状态**：规划中

---

## 任务拆解与依赖关系

```text
T1 (DB 迁移与 Model)
  └── T2 (Resource 校验复用)
        └── T3 (TaskService 写入与批量解析)
              ├── T4 (WS 推送与 HTTP Controller)
              ├── T5 (Agent 工具 & 唤醒通知 Prompt)
              └── T6 (前端 & TUI 适配)
                    └── T7 (全量回归测试)
```

---

## 详细任务清单

| 编号 | 模块 | 任务内容 | 复用说明 | 依赖 | 状态 |
|---|---|---|---|---|---|
| T1 | DB / Model | 新增迁移 `0034_add_task_and_event_resource_ids.sql`（显式包 `BEGIN; ... COMMIT;`）；在 `base.py` 新增 `ResourceIdListField`（`NULL` 保持 `None`）；在 `GtAgentTask`、`GtAgentTaskEvent` 添加 `resource_ids` 字段（`null=True`），出口 `to_json()` 统一 `[]` | 参考 `0030–0033` 迁移与 `gtRoomMessage.py` 的 `AttachmentListField` 写法 | 无 | 待开始 |
| T2 | ResourceUtil / Service | 在 `resourceUtil.py` 新增 `TASK_ATTACHMENT_PREFIX`、`AUTO_TASK_ALIAS`（`/.auto/task`）；在 `resourceService.py` 扩展 `resolve_auto_resource_path` 与 `is_user_writable_path`、重命名 `_attachment_day()`、新增 `MAX_TASK_ATTACHMENT_COUNT = 10`；抽取 `validate_resource_ids` 并提供 `validate_task_resource_ids` | 对称复用 `/.auto/chat` 映射逻辑与 `build_chat_attachments` 的 ID 校验 | T1 | 待开始 |
| T3 | TaskService | `create_task`、`update_task`、全量 7 处 `append_event` 调用点支持 `resource_ids`（缺省 `None` 落 `NULL`，支持纯附件 `comment` 与互斥校验）；新增 `_resolve_attachments_map` 并在 `get_task` / `list_tasks` / `list_task_events` / `get_task_event` 及推送出口注入 `attachments` | 参照 `_resolve_actor_names` 的批量解析模式 | T2 | 待开始 |
| T4 | Controller / WS | `taskController.py` 的 `CreateTaskRequest`、`CommentTaskRequest`、`TaskActionRequest` 接入 `resource_ids`；`wsController.py` 保持同步序列化，消费 `taskService` 推送载荷中的 `attachments` | 复用 `taskService._resolve_attachments_map` | T3 | 待开始 |
| T5 | Tools / Prompt | `tools.py` 的 `upload_resource`、`create_task`、`update_task`（含 `given` 空白判定）接入 `resource_ids` 与 `/.auto/task`；`jobModel.py`、`agentTurnRunner.py`、`promptBuilder.py`、`task_turn.j2`、`task_event_line.j2` 渲染任务与事件附件 | 复用 `promptBuilder._format_attachment_line` | T3 | 待开始 |
| T6 | Web / TUI | Web 前端 `task.ts` normalizer、任务创建弹窗、任务详情/时间线/评论区接入附件选择、上传（`/.auto/task`）、预览与下载；TUI 详情与时间线展示附件 | 复用 `ResourcePreviewModal`、`useResourceUpload`、`/resources/<id>/content` | T4 | 待开始 |
| T7 | 测试 | 同步更新 `tool_schema_snapshot.json` 与 `BASELINE_TEXT_DIGEST`；编写后端单测（含 `/.auto/task` 4 类用例、#771 文案断言更新）、端到端 API 测试与前端 normalizer/组件单测，执行全量回归 | 参照 `tests/unit/service/test_resource_service.py` 与 `scripts/tool_schema_snapshot.py` | T1–T6 | 待开始 |

---

## 验收检查清单

- [ ] `0034_add_task_and_event_resource_ids.sql` 迁移通过（`migrate_database` 账本判已应用则不重跑），存量库升级无报错。
- [ ] `create_task` 与 `update_task`（含纯附件 `comment`）可正常挂载并持久化 `resource_ids`（无附件存 `NULL`，对外返回 `[]`）。
- [ ] 非图片类型 Resource（如 `.md`、`.json`、`.pdf`、`.zip`）与 `/.auto/task` 自动路径可正常作为 Task / Event 附件挂载与下载。
- [ ] 跨团队、不存在、超上限的 `resource_id` 被正确拦截并返回业务错误码。
- [ ] 资源被物理删除后，任务详情与事件时间线返回 `missing: true` 降级项而不报错（不做 blob 预检）。
- [ ] Agent 在 `task_turn.j2` 唤醒通知中能看到任务与最新事件的附件信息。
- [ ] WebSocket 推送的 `TASK_CREATED` 与 `TASK_EVENT_APPENDED` 事件结构与 HTTP 查询一致。
- [ ] `tests/fixtures/tool_schema_snapshot.json` 与 `BASELINE_TEXT_DIGEST` 已同步更新。
- [ ] 后端全量测试（`./scripts/run_tests.sh`）与前端测试通过。
