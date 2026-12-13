-- 0030: 任务视图改造（目录树 + 看板）—— 新增 `task_folders` 表，`agent_tasks` 增可空 `folder_id`。
--
-- 编号来历：`assets/migrate/` 当前最后一条是 `0029_add_room_message_attachments.sql`，故取 `0030`。
-- 执行器（`src/db.py::migrate_database`）按文件名排序、按文件名判「是否已应用」，不校验连续性。
--
-- 设计依据：`docs/design/2026-12-13-task-kanban-view/step2_technical.md` §2。
--
-- ── 为什么 `task_folders` 自建表而不是复用房间/部门的树 ──────────────────────
-- 目录是**任务自己的组织维度**（Team 隔离、最大 4 层、任务最多归一个目录），
-- 与 `rooms`（对话）、`depts`（成员汇报关系）语义不相交；复用任何一方都会被迫接受
-- 它自己的约束（dept 必须挂在某个成员下、room 有对话状态机），且反向查询要多一层 JOIN。
--
-- ── `parent_id` 为什么不加外键 ────────────────────────────────────────────
-- 本库全程不用 SQLite 外键约束（其余表皆然），级联与防成环都在 Service 层单事务里做
-- （`taskFolderService`），这样「移入自身/后代」「移动后子树超深」这类跨行校验才有地方写。
--
-- ── 幂等性 ──────────────────────────────────────────────────────────────
-- * `CREATE TABLE/INDEX IF NOT EXISTS` 本身幂等；
-- * `ALTER TABLE ADD COLUMN` 重复执行会报 `duplicate column name`，本仓执行器把它视为
--   可忽略错误并照常记账（0029 已依赖同一行为）。
-- 显式包 BEGIN/COMMIT：SQLite 的 DDL 可回滚，失败不会留下「建了表没建索引」的半截结构。
--
-- ── 存量数据 ────────────────────────────────────────────────────────────
-- `folder_id` 可空且不回填 ⇒ 存量任务天然是「未归类」（`NULL`），前端系统视图「未归类」
-- 直接按 `folder_id IS NULL` 展示，不需要额外迁移。
BEGIN;

CREATE TABLE IF NOT EXISTS task_folders (
  id          INTEGER  PRIMARY KEY AUTOINCREMENT,
  team_id     INTEGER  NOT NULL,
  name        TEXT     NOT NULL,
  parent_id   INTEGER,                                   -- NULL = 根级目录
  created_at  DATETIME NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  DATETIME NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 目录树的唯一高频查询：按团队取全部目录（前端本地构树），以及「某父目录下的子目录」。
CREATE INDEX IF NOT EXISTS idx_task_folders_team_parent
  ON task_folders (team_id, parent_id);

ALTER TABLE agent_tasks ADD COLUMN folder_id INTEGER;   -- NULL = 未归类

-- 看板切目录时按 (team_id, folder_id) 过滤；也用于删除目录前统计其下任务数。
CREATE INDEX IF NOT EXISTS idx_agent_tasks_team_folder
  ON agent_tasks (team_id, folder_id);

COMMIT;
