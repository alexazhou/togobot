import type { AgentTask, AgentTaskEvent, AgentTaskStage } from '../../../types';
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

/** 系统内置操作者 id（`SpecialAgent.SYSTEM`）：系统自动置位的事件 actor 是它。 */
const SYSTEM_ACTOR_ID = -2;

/**
 * #703：系统自动认领（`actor_id === -2` 且 `action_type === 'CLAIM'`）的心跳事件，
 * 时间线上应该显示**实际认领人**，而不是「系统」。与 PC `AgentTaskDetailModal.timelineEvents` 同一口径：
 *
 * 1. 取 `to_stage ?? from_stage` 对应节点的 `owner_id`（> 0）；
 * 2. 否则 `to_status === 'REVIEWING'` 用 `reviewer_id`，其余用 `assignee_id`（> 0）；
 * 3. 都拿不到 ⇒ 返回 `null`（调用方保留原事件，「系统」照旧显示）。
 */
export function claimActorId(event: AgentTaskEvent, task: AgentTask): number | null {
  const stageIndex = event.to_stage ?? event.from_stage;
  const stageOwnerId = typeof stageIndex === 'number'
    ? task.stages?.find((stage) => stage.stage_index === stageIndex)?.owner_id
    : undefined;
  if (typeof stageOwnerId === 'number' && stageOwnerId > 0) {
    return stageOwnerId;
  }
  const fallbackOwnerId = event.to_status === 'REVIEWING' ? task.reviewer_id : task.assignee_id;
  return typeof fallbackOwnerId === 'number' && fallbackOwnerId > 0 ? fallbackOwnerId : null;
}

/**
 * #703：把事件列表里的系统 CLAIM 事件换成「实际认领人」（只换 `actor_id`，不改事件本体）。
 * 拿不到认领人时原样返回；非 CLAIM / 非系统事件一律原样。
 */
export function withClaimActors(events: AgentTaskEvent[], task: AgentTask | null | undefined): AgentTaskEvent[] {
  if (!task) {
    return events;
  }
  return events.map((event) => {
    if (event.actor_id !== SYSTEM_ACTOR_ID || event.action_type !== 'CLAIM') {
      return event;
    }
    const claimerId = claimActorId(event, task);
    return claimerId === null ? event : { ...event, actor_id: claimerId };
  });
}

/** 审核人展示名（可能为空：任务可以没有验收节点）。 */
export function taskReviewerName(task: AgentTask, nameById: Map<number, string>): string {
  return resolveAgentName(task.reviewer_id, nameById);
}

/** #691：当前步骤的节点类型（与流程图节点同源，只有执行 / 验收两种）。 */
export type TaskCurrentStageRole = 'EXECUTION' | 'REVIEW';

export interface TaskCurrentStage {
  /** 自定义步骤名（trim 后）；空串 = 该节点没设自定义名，调用方回退节点类型文案。 */
  name: string;
  /** 节点类型，调用方据此选默认文案（`agent.taskStageTypeExecution` / `taskStageTypeReview`）。 */
  role: TaskCurrentStageRole;
}

function currentStageRoleOf(stage: AgentTaskStage): TaskCurrentStageRole {
  return stage.node_type === 'REVIEW' ? 'REVIEW' : 'EXECUTION';
}

function currentStageNameOf(stage: AgentTaskStage): string {
  return typeof stage.name === 'string' ? stage.name.trim() : '';
}

/**
 * #691：任务「当前步骤」——给手机端详情页那一行用（取的是**步骤**，不是持棒人名）。
 *
 * 按序回退，任何一步都不回空、不出现 undefined、不抛错：
 * 1. `stages` 里 `stage_index === current_stage` 的节点（其次按同下标取）—— 正常路径；
 * 2. `current_stage` 缺失 / 越界（老后端或脏数据）⇒ 取 `stage_status === 'ACTIVE'` 的节点；
 * 3. 还没有（例如 DONE 全部 APPROVED、CANCELLED）⇒ 取最后一个节点；
 * 4. `stages` 缺失或为空（老后端）⇒ 只按任务状态判节点类型：
 *    WAIT_REVIEW / REVIEWING（且有验收人）或 DONE（且有验收人）⇒ 验收；其余 ⇒ 执行。
 */
export function taskCurrentStage(task: AgentTask): TaskCurrentStage {
  const stages = Array.isArray(task.stages)
    ? task.stages.filter((stage): stage is AgentTaskStage => !!stage && typeof stage === 'object')
    : [];

  if (stages.length > 0) {
    const cursor = task.current_stage;
    const byCursor =
      typeof cursor === 'number' && Number.isFinite(cursor)
        ? stages.find((stage) => stage.stage_index === cursor) ??
          (cursor >= 0 && cursor < stages.length ? stages[cursor] : undefined)
        : undefined;
    const fallback = stages.find((stage) => stage.stage_status === 'ACTIVE') ?? stages[stages.length - 1];
    const current = byCursor ?? fallback;
    return { name: currentStageNameOf(current), role: currentStageRoleOf(current) };
  }

  const hasReviewer = typeof task.reviewer_id === 'number' && task.reviewer_id > 0;
  const inReview =
    hasReviewer && (task.status === 'WAIT_REVIEW' || task.status === 'REVIEWING' || task.status === 'DONE');
  return { name: '', role: inReview ? 'REVIEW' : 'EXECUTION' };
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
