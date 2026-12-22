-- 0033: `schedule_jobs` 表新增 `ref_id` 列，并将 `task_data` 更名为 `job_data`。
--
-- 1. 新增 `ref_id INTEGER`：按 `job_type` 分别指向 `room_id`（`ROOM_MESSAGE`）或
--    `agent_task_id`（`TODO_TASK`），支持按 `(job_type, ref_id)` / `(agent_id, job_type, ref_id)`
--    直接走索引查询与批量更新。
-- 2. 将历史列名 `task_data` 更名为 `job_data`。
-- 3. 按既有行回填 `ref_id`（使用 `CAST(json_extract(...) AS INTEGER)` 兼容历史字符串数字）。
-- 4. 显式 `BEGIN; ... COMMIT;` 保证 DDL 与回填原子提交或整体回滚。

BEGIN;

ALTER TABLE schedule_jobs ADD COLUMN ref_id INTEGER;
ALTER TABLE schedule_jobs RENAME COLUMN task_data TO job_data;

UPDATE schedule_jobs
SET ref_id = CASE
    WHEN job_type = 'ROOM_MESSAGE' THEN CAST(json_extract(job_data, '$.room_id') AS INTEGER)
    WHEN job_type = 'TODO_TASK' THEN CAST(json_extract(job_data, '$.agent_task_id') AS INTEGER)
    ELSE ref_id
END
WHERE ref_id IS NULL AND job_data IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_schedule_jobs_agent_type_ref ON schedule_jobs(agent_id, job_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_schedule_jobs_type_ref ON schedule_jobs(job_type, ref_id);

COMMIT;
