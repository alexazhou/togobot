-- 0034: 协作任务（`agent_tasks`）与任务事件（`agent_task_events`）支持附件引用 `resource_ids`。
--
-- 编号来历：`assets/migrate/` 当前最后一条是 `0033_schedule_jobs_ref_id_and_job_data.sql`，故取 `0034`。
-- 执行器（`src/db.py::migrate_database`）按文件名排序、按文件名判「是否已应用」。
--
-- ── 语义（设计 `docs/design/2026-12-30-task-resource-attachments/`，2026-12-30） ───
-- 两表各加一列 `resource_ids TEXT`，存 **JSON 整数数组**（如 `[12,34]`），纯引用、不做快照：
--   * `NULL` = 无附件（与 `[]` 同义：读模型把 NULL 归一成 `[]`，见
--     `src/model/dbModel/base.py::ResourceIdListField`）；DB 里「无附件」仍落 NULL。
--   * 引用的是本团队 `resources` 表的 `id`，**不禁止删除资源**：记录删掉后读取侧返回
--     `missing: true` 降级项，不报错、不做磁盘 blob 预检。
--   * 单个 Task / 单条 Event 各自最多 10 个（服务层 `MAX_TASK_ATTACHMENT_COUNT` 校验）。
--
-- ── 为什么是 `TEXT` 而不是关联表 ────────────────────────────────────────────
-- 附件的语义就是「这条任务 / 这条事件带了哪几个资源」，按设计 D2 是纯引用、无元数据；
-- 为它建关联表只为排序引入一次 join，而这列只在详情/列表出口按整行读取。与
-- `agent_tasks.depends_on`（同样 JSON 数组列）保持同一形态。
--
-- ── 幂等性 ────────────────────────────────────────────────────────────────
-- 与 0027 / 0032 同因：`ALTER TABLE ADD COLUMN` 在 SQLite 里没有 `IF NOT EXISTS`，
-- 幂等靠执行器把 `duplicate column name` 视为可忽略错误并照常记账；这里仍显式包一层
-- 事务（SQLite 的 DDL 可回滚），失败时不会留下「只加了一半」的结构。
-- 不改任何既有数据行、不设 DEFAULT（存量行天然是 NULL = 无附件，不需要回填）。
--
-- ── 回滚口径 ──────────────────────────────────────────────────────────────
-- 不写反向 SQL 迁移（与 0028 / 0032 同口径）：SQLite 不支持 `DROP COLUMN` 的跨版本
-- 稳妥写法；应用层回滚 = 把代码回退到不认识该列的版本，新列留在表里无害。
BEGIN;

ALTER TABLE agent_tasks ADD COLUMN resource_ids TEXT;
ALTER TABLE agent_task_events ADD COLUMN resource_ids TEXT;

COMMIT;
