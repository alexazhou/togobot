import type { RawAgentTask, RawTaskFolder } from './types/raw';
import { requestJson } from './client';
import { normalizeAgentTask } from './normalizers/task';
import {
  normalizeFolderTaskCounts,
  normalizeStatusCounts,
  normalizeTaskFolder,
  normalizeTaskFolderList,
  summarizeStatusCounts,
} from './normalizers/taskFolder';
import type { AgentTask, TaskFolder, TaskFolderTaskCounts } from '../types';

/**
 * #558 任务目录（`task_folders`）HTTP 封装。
 *
 * 契约以 #557（后端 T1~T4）为准，2026-12-13 与阿张对齐后定为：
 * - `GET  /teams/<id>/task_folders.json`            → `{ folders: [...], count }`（平铺、id ASC）
 * - `POST /teams/<id>/task_folders/create.json`     → `{ success, folder }`
 * - `POST /teams/<id>/task_folders/<fid>/modify.json` → `{ success, folder }`（字段缺席 = 不改）
 * - `POST /teams/<id>/task_folders/<fid>/delete.json` → `{ success, deleted_folder_ids, deleted_task_ids, ... }`
 * - `POST /tasks/<task_id>/folder.json`             → `{ success, task }`（走 `task_changed` 广播）
 * - `GET  /teams/<id>/task_folders/counts.json`     → 每个目录的子树任务数（含终态）与活跃数
 *
 * 约定：这些函数只做「请求 + 归一化」，不写 store、不弹提示——副作用留给调用方（组件 / store）。
 */

export async function getTeamTaskFolders(teamId: number): Promise<TaskFolder[]> {
  const data = await requestJson<{ folders?: unknown; task_folders?: unknown }>(
    `/teams/${teamId}/task_folders.json`,
  );
  // 后端字段名以 `folders` 为准；`task_folders` 是早期草案名，兼容读取一次避免整棵树空掉。
  return normalizeTaskFolderList(data.folders ?? data.task_folders);
}

export interface CreateTaskFolderInput {
  name: string;
  parentId?: number | null;
}

export async function createTeamTaskFolder(
  teamId: number,
  input: CreateTaskFolderInput,
): Promise<TaskFolder | null> {
  const data = await requestJson<{ folder?: RawTaskFolder }>(
    `/teams/${teamId}/task_folders/create.json`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: input.name,
        parent_id: input.parentId ?? null,
      }),
    },
  );
  return normalizeTaskFolder(data.folder);
}

export interface ModifyTaskFolderInput {
  name?: string;
  parentId?: number | null;
}

/**
 * 改名 / 移动目录。
 *
 * **字段缺席 = 不改**（后端按 `model_fields_set` 判定），所以这里只在调用方显式给了
 * key 时才把 key 放进请求体：`parentId: null` 表示「移到根级」，必须与「不传」区分开。
 */
export async function modifyTeamTaskFolder(
  teamId: number,
  folderId: number,
  input: ModifyTaskFolderInput,
): Promise<TaskFolder | null> {
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) {
    body.name = input.name;
  }
  if (input.parentId !== undefined) {
    body.parent_id = input.parentId;
  }
  const data = await requestJson<{ folder?: RawTaskFolder }>(
    `/teams/${teamId}/task_folders/${folderId}/modify.json`,
    { method: 'POST', body: JSON.stringify(body) },
  );
  return normalizeTaskFolder(data.folder);
}

export interface DeleteTaskFolderResult {
  /** 被删除的目录 id（含整棵子树）。 */
  deletedFolderIds: number[];
  /** 一并被删除的任务 id（含终态）。 */
  deletedTaskIds: number[];
  deletedFolderCount: number;
  deletedTaskCount: number;
}

function numberList(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item) && item > 0);
}

function positiveCount(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 删除目录（后端级联删子树 + 任务，单事务）。
 *
 * 返回的被删 id 列表是**服务端权威口径**，用于清本地缓存与卡片；
 * 数量字段供提示文案复核（与删除确认框的预估数不是同一个来源：确认框读 counts 接口）。
 */
export async function deleteTeamTaskFolder(
  teamId: number,
  folderId: number,
): Promise<DeleteTaskFolderResult> {
  const data = await requestJson<{
    deleted_folder_ids?: unknown;
    deleted_task_ids?: unknown;
    deleted_folder_count?: unknown;
    deleted_task_count?: unknown;
  }>(`/teams/${teamId}/task_folders/${folderId}/delete.json`, { method: 'POST' });
  const deletedFolderIds = numberList(data.deleted_folder_ids);
  const deletedTaskIds = numberList(data.deleted_task_ids);
  return {
    deletedFolderIds,
    deletedTaskIds,
    deletedFolderCount: positiveCount(data.deleted_folder_count) || deletedFolderIds.length,
    deletedTaskCount: positiveCount(data.deleted_task_count) || deletedTaskIds.length,
  };
}

/**
 * 把任务归类到某个目录（`folderId: null` = 移到「未归类」）。
 *
 * 后端只改 `folder_id`、不动状态机，并广播 `task_changed`——所以调用方**不需要**
 * 自己往 store 里塞结果，等 WS 事件即可；返回值可用于本地即时反馈。
 */
export async function moveTaskToFolder(taskId: number, folderId: number | null): Promise<AgentTask | null> {
  const data = await requestJson<{ task?: RawAgentTask }>(`/tasks/${taskId}/folder.json`, {
    method: 'POST',
    body: JSON.stringify({ folder_id: folderId }),
  });
  return data.task ? normalizeAgentTask(data.task) : null;
}

/** 目录计数（子树聚合，含终态），用于徽标与删除确认框的准确数字。 */
export async function getTeamTaskFolderCounts(teamId: number): Promise<TaskFolderTaskCounts[]> {
  const data = await requestJson<{ folders?: unknown; counts?: unknown }>(
    `/teams/${teamId}/task_folders/counts.json`,
  );
  return normalizeFolderTaskCounts(data.folders ?? data.counts);
}

/**
 * counts 接口里的「未归类」总量字段（2026-12-13 22:41 与阿张定稿的**真实字段名**）。
 *
 * 后端实际返回：
 * ```
 * { folders: [{folder_id, task_count, active_count}], count,
 *   unfiled_task_count, unfiled_active_count }
 * ```
 * - `unfiled_active_count`：`folder_id IS NULL` 的活跃任务数（徽标口径）；
 * - `unfiled_task_count`：同上但含终态（预留，删除/汇总核对用）。
 *
 * 兼容读取早期草案的 `all` / `unfiled` 两个键（形态未定时的占位），但**以真字段名为主**。
 * 不用 `?? 0` 兜底：0 是「确实没有活跃任务」，与「这个数字不知道」是两件事。
 */
function optionalCount(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export interface TaskFolderCountsBundle {
  /** 每个目录的子树计数（服务端全量口径）。 */
  counts: TaskFolderTaskCounts[];
  /** 未归类任务的活跃数（服务端）；后端未提供时为 null。 */
  unfiledActive: number | null;
  /** 未归类任务总数（含终态，服务端）；后端未提供时为 null。 */
  unfiledTotal: number | null;
  /** 未归类任务中已取消的数量（服务端）；后端未提供时为 null。 */
  unfiledCancelled: number | null;
  /** 未归类任务按状态分组的数量（服务端）；后端未提供时为 null。 */
  unfiledStatusCounts?: Record<string, number> | null;
}

/**
 * counts 接口的完整读取。
 *
 * 注意：后端**不返回**「全部任务的活跃数」这一项 —— 它只给目录子树聚合 + 未归类两个数。
 * 「全部任务」的口径由调用方用「未归类活跃数 + 根目录子树活跃数之和」算出：因为
 * `active_count` 是子树聚合，只把**根目录**的项相加不会重复计数，这仍然是**服务端口径**，
 * 不是客户端按已加载任务估算（后者只在 counts 整个不可用时才用，并要标注降级）。
 */
function optionalStatusCounts(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const result: Record<string, number> = {};
  for (const [key, rawCount] of Object.entries(value as Record<string, unknown>)) {
    const parsed = optionalCount(rawCount);
    if (key && parsed !== null) {
      result[key] = parsed;
    }
  }
  return result;
}

export async function getTeamTaskFolderCountsBundle(teamId: number): Promise<TaskFolderCountsBundle> {
  const data = await requestJson<{
    folders?: unknown;
    counts?: unknown;
    unfiled_active_count?: unknown;
    unfiled_task_count?: unknown;
    unfiled_cancelled_count?: unknown;
    unfiled_status_counts?: unknown;
    unfiled?: unknown;
    all?: unknown;
  }>(`/teams/${teamId}/task_folders/counts.json`);
  const rawList = Array.isArray(data.folders ?? data.counts) ? (data.folders ?? data.counts) as unknown[] : [];
  const noFolderEntry = rawList.find((item) => {
    const raw = (item ?? {}) as Record<string, unknown>;
    return raw.folder_id === null || raw.id === null;
  }) as Record<string, unknown> | undefined;
  const unfiledStatusCounts = noFolderEntry
    ? (normalizeStatusCounts(noFolderEntry.status_counts) ?? {})
    : optionalStatusCounts(data.unfiled_status_counts);
  const unfiledDerived = unfiledStatusCounts ? summarizeStatusCounts(unfiledStatusCounts) : null;
  return {
    counts: normalizeFolderTaskCounts(rawList),
    unfiledActive: optionalCount(data.unfiled_active_count)
      ?? optionalCount(data.unfiled)
      ?? optionalCount(data.all)
      ?? unfiledDerived?.activeCount
      ?? null,
    unfiledTotal: optionalCount(data.unfiled_task_count) ?? unfiledDerived?.taskCount ?? null,
    unfiledCancelled: optionalCount(data.unfiled_cancelled_count) ?? unfiledDerived?.cancelledCount ?? null,
    unfiledStatusCounts,
  };
}
