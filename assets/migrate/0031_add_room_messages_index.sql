-- 0031: 给 `room_messages` 补复合索引 `(room_id, seq, id)`（#599）。
--
-- 编号来历：`assets/migrate/` 当前最后一条是 `0030_add_task_folders.sql`，故取 `0031`。
-- 执行器（`src/db.py::migrate_database`）按文件名排序、按文件名判「是否已应用」。
--
-- ── 问题（Operator 给的实测事实） ─────────────────────────────────────────
-- `room_messages` 此前**一个索引都没有**（除主键 rowid 外）：`sqlite_master` 里该表
-- 无任何 index。按 room_id / seq 取消息列表、算未读数、取每个房间最后一条消息这三类
-- 最高频读路径全部 `SCAN room_messages` 全表扫；dev 库 20285 行，高负载下 4~15s，
-- 且默认 DELETE 日志模式下还会连带把工具调用落库与其它只读接口锁死。
--
-- ── 为什么是 (room_id, seq, id) 这个列序 ───────────────────────────────────
-- 1. `room_id` 等值在前：所有这三类查询都先按房间过滤（`room_id = ?` / `IN (?,…,?)`
--    / 带 OR 的 `(room_id = ? AND seq >= ?)`）；
-- 2. `seq` 紧随：房间内的显示顺序就是 `seq`（`get_room_messages` 的
--    `ORDER BY seq DESC, id DESC`、`seq >= ?` 的游标下界都是它）——等值列之后接
--    排序列，SQLite 才能顺着索引走、省掉 `USE TEMP B-TREE FOR ORDER BY`；
-- 3. `id` 兜底：`seq` 可空（immediately 消息注入前为 NULL，见 `gtRoomMessage.py`）
--    且不保证唯一，排序/游标用的 tiebreaker 是 `id`，所以它也在索引里，让
--    `ORDER BY seq, id` 与 `id < ?` 的翻页条件也能被同一条索引覆盖。
--    （`seq` 允许 NULL：SQLite 的索引里 NULL 参与排序、在最前，索引照常可用。）
--
-- ── 幂等性与存量数据 ───────────────────────────────────────────────────────
-- `CREATE INDEX IF NOT EXISTS` 幂等；建索引不改任何行、不回填、不锁语义。
-- 显式包 BEGIN/COMMIT：DDL 可回滚，失败不会留下半截结构。
-- 模型侧 `GtRoomMessage.Meta.indexes` 同步声明了同一条（新库 `create_tables` 路径）。
BEGIN;

CREATE INDEX IF NOT EXISTS idx_room_messages_room_seq_id
  ON room_messages (room_id, seq, id);

-- ── 顺带（#606）：把历史垫高的 `sqlite_sequence` 归一化回「不超过实际 max(id)」 ──
--
-- 背景（#595）：`role_templates` 的旧 upsert 路径每次导入都白耗一格自增号
-- （dev 库 `seq=4933` 而 `max(id)` 只有 292）。#595 修掉了**成因**（不再涨），
-- 但已经垫高的 `sqlite_sequence` 不会自己回落 ⇒ 在这里一次性回拨，随正常迁移
-- 自动生效，不需要额外人工运维。**不动任何数据行**，只动 `sqlite_sequence` 的计数。
--
-- 语义：SQLite 给 AUTOINCREMENT 表发号是 `max(max(rowid), sqlite_sequence.seq) + 1`。
-- 计数清零后，下一号自动落回「该表实际 `max(id)` + 1」，插入一行后 SQLite 自己把
-- 计数写回 `seq = max(id)` —— 与「回拨到实际 max(id)」同一效果。
-- 为什么不是逐表 `UPDATE … SET seq = (SELECT max(id) FROM <表>)`：纯 SQL 没有动态
-- 表名（不能按 `sqlite_sequence.name` 现拼 `SELECT max(id) FROM <表>`），而写死表名
-- 会在「没有这些表的库」上报 `no such table`（本文件已有 `CREATE INDEX … ON
-- room_messages` 这条硬依赖，不再加更多）。清零这条通用路径对所有出现在
-- `sqlite_sequence` 里的表生效；空表的计数也一并归 0（下一号 = 1）。
--
-- 健壮性：`sqlite_sequence` 只在库里存在 AUTOINCREMENT 表时才存在。先建一个临时
-- AUTOINCREMENT 表触发 SQLite 自动建它，随后立刻删掉（SQLite 会连它的计数行一起
-- 清掉），所以「库里没有 `sqlite_sequence` 表」时不报错。
--
-- 幂等：清的是计数不是结构；重复执行仍是清零，下一次插入照样是 `max(id) + 1`。
CREATE TABLE IF NOT EXISTS __seq_norm_probe_0031 (id INTEGER PRIMARY KEY AUTOINCREMENT);
DROP TABLE __seq_norm_probe_0031;
UPDATE sqlite_sequence SET seq = 0;

COMMIT;
