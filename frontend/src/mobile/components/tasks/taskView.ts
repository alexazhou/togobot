import type { AgentTask } from '../../../types';
import {
  TASK_BOARD_COLUMNS,
  TASK_BOARD_CANCELLED_COLUMN,
  groupTasksByColumn,
  sortColumnTasks,
  type TaskBoardColumn,
  type TaskBoardColumnKey,
} from '../../../utils/taskBoard';

/**
 * 手机端任务页的纯数据派生（#502）。
 *
 * 只放「与渲染无关」的判定，便于单测直接覆盖边界：分组、分批、名字解析。
 * 文案一律由组件层用既有 i18n key 渲染，这里不出现任何中文。
 */

/** 每次「显示更多」追加的条数。一屏约 8 行，30 行足够滑几屏再加载。 */
export const PAGE_STEP = 30;

/**
 * 顶部分组 chips 的档位（与 PC 任务看板同一套列）：
 *
 * - `all`：全部任务；
 * - 其余五项 = PC 看板列 `todo` / `inProgress` / `review` / `done` / `cancelled`
 *   （待开始 / 进行中 / 验收中 / 已完成 / 已取消）。
 *
 * 分组只放**上面**（chips），下面就是平铺列表，不再按组分段。
 */
export type TaskScopeFilter = 'all' | TaskBoardColumnKey;

export const TASK_SCOPE_FILTERS: TaskScopeFilter[] = ['all', 'todo', 'inProgress', 'review', 'done', 'cancelled'];

const SCOPE_COLUMNS: TaskBoardColumn[] = [...TASK_BOARD_COLUMNS, TASK_BOARD_CANCELLED_COLUMN];

function columnOfScope(filter: Exclude<TaskScopeFilter, 'all'>): TaskBoardColumn | undefined {
  return SCOPE_COLUMNS.find((column) => column.key === filter);
}

/** 路由 query 的 `filter` 可能是任何串（含已废的 `open` / `in_progress`），一律收敛到六档之一（兜底 `all`）。 */
export function normalizeTaskScopeFilter(raw: unknown): TaskScopeFilter {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return TASK_SCOPE_FILTERS.includes(value as TaskScopeFilter) ? (value as TaskScopeFilter) : 'all';
}

/** 按分组过滤；`all` 返回浅拷贝，调用方不会顺手改到入参数组。 */
export function filterTasksByScope(tasks: AgentTask[], filter: TaskScopeFilter): AgentTask[] {
  if (filter === 'all') {
    return tasks.slice();
  }
  const statuses = columnOfScope(filter)?.statuses ?? [];
  return tasks.filter((task) => statuses.includes(task.status));
}

/**
 * 排序：列分组内用 PC 的 `sortColumnTasks`（待开始按优先级 + 创建时间，其余按更新时间倒序）；
 * 「全部任务」按 PC 列序（待开始 → 进行中 → 验收中 → 已完成 → 已取消）拼接。
 */
export function sortTasksByScope(tasks: AgentTask[], filter: TaskScopeFilter): AgentTask[] {
  if (filter === 'all') {
    return groupTasksByColumn(tasks, true).flatMap((group) => group.tasks);
  }
  const column = columnOfScope(filter);
  return column ? sortColumnTasks(column, tasks) : tasks.slice();
}

/** 各档计数：与过滤同一处判定，chip 上的数字等于点开后列表的条数。 */
export function taskScopeCounts(tasks: AgentTask[]): Record<TaskScopeFilter, number> {
  const counts = {} as Record<TaskScopeFilter, number>;
  for (const filter of TASK_SCOPE_FILTERS) {
    counts[filter] = filterTasksByScope(tasks, filter).length;
  }
  return counts;
}

/**
 * 行末状态指示的语义档（#508）。
 *
 * #624：判定与图形数据已搬到共享组件侧（`components/ui/taskStatusRing.ts`）——
 * 手机端任务行与 PC 看板卡片现在画**同一个环**，定义只能有一份，否则会出现
 * 「同一任务手机 3 段、PC 4 段」。这里保留**同一入口**再导出，老调用方与老用例不受影响。
 */
export { taskStatusTone } from '../../../components/ui/taskStatusRing';
export type { TaskStatusTone } from '../../../components/ui/taskStatusRing';

/** 一次拉取的条数上限（后端 `limit` 夹在 [1, 1000]）。 */
export const FETCH_LIMIT = 1000;

/** 分批渲染：只取前 `count` 条，其余靠「显示更多」追加。 */
export function visibleSlice(list: AgentTask[], count: number): AgentTask[] {
  if (!Number.isFinite(count) || count <= 0) {
    return [];
  }
  return list.slice(0, count);
}

/** 追加一批，但不超过 total。 */
export function nextVisibleCount(current: number, total: number, step = PAGE_STEP): number {
  return Math.min(Math.max(current, 0) + Math.max(step, 1), Math.max(total, 0));
}

/** 分组内还没显示出来的条数，用于「显示更多（还有 N 条）」。 */
export function remainingCount(list: AgentTask[], count: number): number {
  return Math.max(list.length - Math.min(count, list.length), 0);
}

/** 把 agent_id 解析成展示名；查不到就回空串（调用方决定回退文案）。 */
export function resolveAgentName(id: number | null | undefined, nameById: Map<number, string>): string {
  if (typeof id !== 'number' || !Number.isFinite(id) || id <= 0) {
    return '';
  }
  return nameById.get(id) ?? '';
}

/**
 * 任务当前的「负责人」：优先后端给的 `current_owner_name`（持棒人），
 * 其次按 `current_owner_id`、`assignee_id` 查成员表。
 *
 * 列表接口不带 `current_owner_name`（只有详情带），所以列表上通常落到执行人。
 */
export function taskOwnerName(task: AgentTask, nameById: Map<number, string>): string {
  const explicit = (task.current_owner_name ?? '').trim();
  if (explicit) {
    return explicit;
  }
  return resolveAgentName(task.current_owner_id, nameById) || resolveAgentName(task.assignee_id, nameById);
}

/** 审核人展示名（可能为空：任务可以没有验收节点）。 */
export function taskReviewerName(task: AgentTask, nameById: Map<number, string>): string {
  return resolveAgentName(task.reviewer_id, nameById);
}

/** 列表接口是否疑似被截断：拿满 `FETCH_LIMIT` 就当作「可能还有更早的任务」。 */
export function maybeTruncated(fetched: number, limit = FETCH_LIMIT): boolean {
  return fetched >= limit;
}

/**
 * 任务说明在库里是 Markdown 源文（PC 用 `MarkdownContent` 富文本渲染）。
 *
 * 手机端详情页不引入富文本渲染器（避免把 PC 的主题样式搬进来），只做**符号清洗**：
 * 去掉标题井号、加粗/反引号标记，列表项统一成圆点，保留换行与段落。
 * 宁可显示朴素但可读的正文，也不把 `## 现状` 这种源码直接丢给用户。
 */
export function stripMarkdownSymbols(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .trim();
}
