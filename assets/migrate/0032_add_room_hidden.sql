-- 0032: 房间「不显示」(hide) —— `rooms` 表新增布尔列 `hidden`（#633）。
--
-- 编号来历：`assets/migrate/` 当前最后一条是 `0031_add_room_messages_index.sql`，故取 `0032`。
-- 执行器（`src/db.py::migrate_database`）按文件名排序、按文件名判「是否已应用」。
--
-- ── 语义（Operator 2026-12-19 01:14–01:25 拍板，设计 v4 见资源 #358） ────────
-- 类似微信「不显示该聊天」：设置后房间从会话列表消失，但**房间本身、成员、消息、
-- 未读、置顶全都不动**；只有收到新消息时自动恢复显示。
--   * `hidden = 1` = 已隐藏（不显示）；`hidden = 0` = 显示中。
--   * 收到新消息自动清回 0（`chatRoom._append_message` → `clear_room_hidden_on_new_message`）。
--   * 隐藏 / 恢复都**不动** Operator 读游标与 `operator_unread`（Operator 01:23：
--     「no 这是两个事情，不用混在一起」），也**不动** `pin_order`（01:24 yes）。
--   * 找回：搜索能命中已隐藏房间，从搜索结果进入时前端调 `hide.json` 传 `hidden:false`。
--
-- ── 为什么是独立一列 + NOT NULL DEFAULT 0 ──────────────────────────────────
-- 隐藏是房间自身的展示属性（一个房间只有「隐藏 / 显示」两种状态），加一列即可，
-- 关联表会为读会话列表引入一次 join。布尔列在 SQLite 里就是 INTEGER 0/1。
-- `NOT NULL DEFAULT 0`：存量行天然是「显示中」，**不需要回填**，也不用三态 NULL
-- （`NULL` 方案已废：多一个「没写过」的中间态只会让读侧到处写 `coalesce`）。
--
-- ── 幂等性 ────────────────────────────────────────────────────────────────
-- 与 0027（`rooms.pin_order`）同因：`ALTER TABLE ADD COLUMN` 在 SQLite 里没有
-- `IF NOT EXISTS`，幂等靠执行器（`src/db.py`）把 `duplicate column name` 视为
-- 可忽略错误并照常记账；这里仍显式包一层事务（SQLite 的 DDL 可回滚），失败时不会
-- 留下加了一半的结构。不改任何既有数据行、不改 `updated_at`。
--
-- ── 回滚口径 ──────────────────────────────────────────────────────────────
-- SQLite 不支持 `DROP COLUMN` 的跨版本稳妥写法（旧版本直接不支持），回滚不写
-- 反向 SQL 迁移：
--   * 应用层回滚：把代码回退到不含本列迁移的版本即可 —— 新列有 DEFAULT 0，旧代码
--     不认识它、读写都不碰它，**留在表里无害**（与 0028 加 `avatar` 列同一口径）。
--   * 需要彻底清掉该列：按 SQLite 官方口径重建表（新建 rooms 去掉 hidden →
--     搬数据 → 改名），或直接从备份恢复；本单不提供/不执行。
BEGIN;

ALTER TABLE rooms ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;

COMMIT;
