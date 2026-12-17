import type { RawTaskFolder } from '../types/raw';
import type { TaskFolder, TaskFolderTaskCounts } from '../../types';

/**
 * #558 任务目录的归一化。
 *
 * 与任务一样走「原始 JSON → 前端强类型」这一层：后端字段可能是字符串数字、
 * 缺省或 null，组件里不该出现 `typeof x === 'number'` 这种防御。
 */
export function normalizeTaskFolder(raw: RawTaskFolder | null | undefined): TaskFolder | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const id = Number(raw.id ?? 0);
  if (!Number.isFinite(id) || id <= 0) {
    return null;
  }
  const teamId = Number(raw.team_id ?? 0);
  // 根级目录是 null；后端给 0 / 空串 / 缺省也按「根级」处理
  // （不要让 0 变成一个假父目录，否则构树时会多出一层不存在的父节点）。
  const parentId = Number(raw.parent_id ?? 0);
  return {
    id,
    team_id: Number.isFinite(teamId) ? teamId : 0,
    name: typeof raw.name === 'string' ? raw.name.trim() : '',
    parent_id: Number.isFinite(parentId) && parentId > 0 ? parentId : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null,
  };
}

/**
 * 平铺目录列表归一化。
 *
 * 输出顺序固定为 `id ASC`（与后端 `(team_id, parent_id)` + `id ASC` 一致），
 * 同级顺序因此与后端相同；非法项（缺 id）直接丢弃，不让一个坏对象毁掉整棵树。
 */
export function normalizeTaskFolderList(value: unknown): TaskFolder[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => normalizeTaskFolder((item ?? {}) as RawTaskFolder))
    .filter((folder): folder is TaskFolder => folder !== null)
    .sort((left, right) => left.id - right.id);
}

function countValue(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 目录计数归一化（`GET /teams/<id>/task_folders/counts.json`）。
 *
 * 口径（与后端对齐）：`task_count` = 该目录**及其全部子目录**下的任务总数（含 DONE / CANCELLED），
 * `active_count` = 同范围内排除终态的数量。前者给删除确认框（「会一起删掉多少条」），
 * 后者给侧边栏徽标。
 *
 * 说明：**不用它算「子目录数」**——那由前端 `collectFolderSubtreeIds` 从已加载的
 * 目录列表算，避免多一处口径与后端字段语义假设。
 */
export function normalizeStatusCounts(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const normalized: Record<string, number> = {};
  for (const [key, rawCount] of Object.entries(value as Record<string, unknown>)) {
    if (key) {
      normalized[key] = countValue(rawCount);
    }
  }
  return normalized;
}

export function summarizeStatusCounts(statusCounts: Record<string, number>): {
  taskCount: number;
  activeCount: number;
  cancelledCount: number;
} {
  let taskCount = 0;
  let activeCount = 0;
  let cancelledCount = 0;
  for (const [status, cnt] of Object.entries(statusCounts)) {
    taskCount += cnt;
    if (status === 'CANCELLED') {
      cancelledCount += cnt;
    } else if (status !== 'DONE') {
      activeCount += cnt;
    }
  }
  return { taskCount, activeCount, cancelledCount };
}

export function normalizeFolderTaskCounts(value: unknown): TaskFolderTaskCounts[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: TaskFolderTaskCounts[] = [];
  for (const item of value) {
    const raw = (item ?? {}) as Record<string, unknown>;
    const folderId = Number(raw.folder_id ?? raw.id ?? 0);
    if (!Number.isFinite(folderId) || folderId <= 0) {
      continue;
    }
    const statusCounts = normalizeStatusCounts(raw.status_counts);
    const derived = statusCounts ? summarizeStatusCounts(statusCounts) : null;
    result.push({
      folder_id: folderId,
      task_count: raw.task_count !== undefined ? countValue(raw.task_count) : (derived?.taskCount ?? 0),
      active_count: raw.active_count !== undefined ? countValue(raw.active_count) : (derived?.activeCount ?? 0),
      ...(raw.cancelled_count !== undefined
        ? { cancelled_count: countValue(raw.cancelled_count) }
        : derived
          ? { cancelled_count: derived.cancelledCount }
          : {}),
      ...(statusCounts !== undefined ? { status_counts: statusCounts } : {}),
    });
  }
  return result.sort((left, right) => left.folder_id - right.folder_id);
}
