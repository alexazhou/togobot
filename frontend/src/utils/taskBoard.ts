import type { AgentTask, AgentTaskPriority, AgentTaskStatus, TaskFolder } from '../types';
import { taskTimeValue } from './taskOrder';

/**
 * #558 任务看板（目录树 + 4+1 列看板）的**纯逻辑层**。
 *
 * 这一层只做数据派生，不碰 DOM、不碰 store、不发请求：
 * - 目录：平铺列表 → 树、子树集合、面包屑路径；
 * - 范围：`全部任务` / `未归类` / 某目录（含其全部子目录）；
 * - 计数：目录活跃任务数（子树累计，用于徽标）；
 * - 看板：8 个状态 → 4 列（+ 开关控制的第 5 列「已取消」）、列内排序、多维筛选；
 * - 父子：主任务的子任务完成进度（卡片角标 `子任务 2/3`）。
 *
 * T6（目录侧边栏）与 T7（看板）都只消费这里导出的函数与常量，**不要在组件里另写一份**，
 * 否则列口径、计数口径会和单测验过的实现分叉。
 */

/** 看板列标识（第 5 列 `cancelled` 由开关控制显隐）。 */
export type TaskBoardColumnKey = 'todo' | 'inProgress' | 'review' | 'done' | 'cancelled';

export interface TaskBoardColumn {
  key: TaskBoardColumnKey;
  /** 该列包含的细分状态；**数组顺序 = 列内状态优先级**（靠前者排在上面）。 */
  statuses: readonly AgentTaskStatus[];
  /** 终态列：历史任务可能数百条，需要分批渲染（每批 30 条）。 */
  terminal: boolean;
  /** 列内排序是否先按优先级（step1 §4.1：只有「待开始」要求高优先级优先）。 */
  sortByPriority: boolean;
  /** 列内次级排序用的时间字段：待开始看创建时间（新任务靠前），其余看更新时间。 */
  timeField: 'created_at' | 'updated_at';
}

/** 默认常驻的 4 列（step1 §4.1 / §7.4 的映射）。 */
export const TASK_BOARD_COLUMNS: readonly TaskBoardColumn[] = [
  {
    key: 'todo',
    statuses: ['TODO', 'PENDING'],
    terminal: false,
    sortByPriority: true,
    timeField: 'created_at',
  },
  {
    key: 'inProgress',
    statuses: ['IN_PROGRESS', 'ON_HOLD'],
    terminal: false,
    sortByPriority: false,
    timeField: 'updated_at',
  },
  {
    key: 'review',
    statuses: ['WAIT_REVIEW', 'REVIEWING'],
    terminal: false,
    sortByPriority: false,
    timeField: 'updated_at',
  },
  {
    key: 'done',
    statuses: ['DONE'],
    terminal: true,
    sortByPriority: false,
    timeField: 'updated_at',
  },
];

/** 第 5 列「已取消」：默认隐藏，顶栏开关打开后追加在最右侧。 */
export const TASK_BOARD_CANCELLED_COLUMN: TaskBoardColumn = {
  key: 'cancelled',
  statuses: ['CANCELLED'],
  terminal: true,
  sortByPriority: false,
  timeField: 'updated_at',
};

/** 按「显示已取消」开关取当前列定义（关闭 = 4 列，开启 = 4+1 列）。 */
export function taskBoardColumns(showCancelled: boolean): TaskBoardColumn[] {
  return showCancelled
    ? [...TASK_BOARD_COLUMNS, TASK_BOARD_CANCELLED_COLUMN]
    : [...TASK_BOARD_COLUMNS];
}

/** 终态状态：不再推进，也不计入「活跃」。 */
export function isTerminalStatus(status: AgentTaskStatus): boolean {
  return status === 'DONE' || status === 'CANCELLED';
}

/** 活跃任务 = 未完成且未取消（step1 §3.2 徽标口径）。 */
export function isActiveTask(task: AgentTask): boolean {
  return !isTerminalStatus(task.status);
}

// ---------------------------------------------------------------------------
// 目录树
// ---------------------------------------------------------------------------

export interface TaskFolderNode {
  folder: TaskFolder;
  children: TaskFolderNode[];
  /** 根级为 0，逐层 +1（用于侧边栏缩进）。 */
  depth: number;
}

/** 同级目录按 id 升序（step2 §2.1：`(team_id, parent_id)` 索引 + `id ASC`）。 */
function compareFolderId(left: TaskFolder, right: TaskFolder): number {
  return left.id - right.id;
}

/**
 * 平铺目录列表 → 树。
 *
 * 容错（都不能让侧边栏整棵树消失）：
 * - 父目录不在列表里（跨团队残留、被删目录的孤儿）→ 当作根级；
 * - 自指或成环 → 该节点当作根级，且不再向下递归；
 * - 同一 id 重复出现 → 只保留第一份。
 */
export function buildFolderForest(folders: TaskFolder[]): TaskFolderNode[] {
  const unique = new Map<number, TaskFolder>();
  for (const folder of folders) {
    if (!unique.has(folder.id)) {
      unique.set(folder.id, folder);
    }
  }
  const sorted = [...unique.values()].sort(compareFolderId);
  const nodes = new Map<number, TaskFolderNode>(
    sorted.map((folder) => [folder.id, { folder, children: [], depth: 0 }]),
  );

  const roots: TaskFolderNode[] = [];
  for (const folder of sorted) {
    const node = nodes.get(folder.id);
    if (!node) {
      continue;
    }
    const parent = folder.parent_id === null ? undefined : nodes.get(folder.parent_id);
    if (!parent || parent === node) {
      roots.push(node);
      continue;
    }
    parent.children.push(node);
  }

  const visited = new Set<number>();
  const assignDepth = (node: TaskFolderNode, depth: number, path: Set<number>): void => {
    if (visited.has(node.folder.id)) {
      return;
    }
    visited.add(node.folder.id);
    node.depth = depth;
    const nextPath = new Set(path);
    nextPath.add(node.folder.id);
    // 成环保护：子节点若指回当前路径上的任何节点，就地摘掉，避免无限递归。
    node.children = node.children.filter((child) => !nextPath.has(child.folder.id));
    for (const child of node.children) {
      assignDepth(child, depth + 1, nextPath);
    }
  };
  for (const root of roots) {
    assignDepth(root, 0, new Set());
  }

  // 兜底：两个目录互挂（A 的父是 B、B 的父是 A）时谁都到不了根，上面一步会一个都挂不上。
  // 这时按 id 升序把「仍未被访问」的节点提为根，并先把它从父节点的 children 里摘掉
  // （避免同一个目录既当根又当子重复渲染）。宁可断一条边多显示一层，也不能让目录从侧边栏消失。
  for (const folder of sorted) {
    if (visited.has(folder.id)) {
      continue;
    }
    const node = nodes.get(folder.id);
    if (!node) {
      continue;
    }
    if (folder.parent_id !== null) {
      const parent = nodes.get(folder.parent_id);
      const index = parent ? parent.children.indexOf(node) : -1;
      if (parent && index >= 0) {
        parent.children.splice(index, 1);
      }
    }
    roots.push(node);
    assignDepth(node, 0, new Set());
  }

  // 兜底提上来的根打乱了顺序，统一按 id 升序，保证侧边栏顺序稳定。
  roots.sort((left, right) => compareFolderId(left.folder, right.folder));
  return roots;
}

/** 目录子树 ID 集合（**含自身**）。用于「选中父目录时聚合其全部子目录任务」。 */
export function collectFolderSubtreeIds(folders: TaskFolder[], rootId: number): Set<number> {
  const childrenOf = new Map<number, number[]>();
  const known = new Set<number>();
  for (const folder of folders) {
    known.add(folder.id);
    const parentKey = folder.parent_id ?? -1;
    const bucket = childrenOf.get(parentKey);
    if (bucket) {
      bucket.push(folder.id);
    } else {
      childrenOf.set(parentKey, [folder.id]);
    }
  }
  const result = new Set<number>();
  if (!known.has(rootId)) {
    return result;
  }
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    if (result.has(current)) {
      continue;
    }
    result.add(current);
    for (const child of childrenOf.get(current) ?? []) {
      if (!result.has(child)) {
        queue.push(child);
      }
    }
  }
  return result;
}

/** 面包屑路径：从根目录到目标目录（含目标）；找不到时返回空数组。 */
export function folderPath(folders: TaskFolder[], folderId: number | null): TaskFolder[] {
  if (folderId === null) {
    return [];
  }
  const byId = new Map<number, TaskFolder>(folders.map((folder) => [folder.id, folder]));
  const path: TaskFolder[] = [];
  const seen = new Set<number>();
  let current: number | null = folderId;
  while (current !== null && !seen.has(current)) {
    const folder = byId.get(current);
    if (!folder) {
      break;
    }
    seen.add(current);
    path.push(folder);
    current = folder.parent_id;
  }
  return path.reverse();
}

// ---------------------------------------------------------------------------
// 任务范围（全部任务 / 未归类 / 某目录）
// ---------------------------------------------------------------------------

/**
 * 当前选中的任务范围：
 * - `'all'` 全部任务（step1 §3.1：不论是否归入目录）；
 * - `'unfiled'` 未归类（`folder_id` 为空**或指向已不存在的目录**——被删目录的残留不能丢）；
 * - `number` 目录 id（含其全部子目录）。
 */
export type TaskScope = 'all' | 'unfiled' | number;

/** 任务是否属于「未归类」：没有目录，或目录已不存在（前端容错，安全侧归入未归类）。 */
export function isUnfiledTask(task: AgentTask, knownFolderIds: Set<number>): boolean {
  return task.folder_id === null || !knownFolderIds.has(task.folder_id);
}

export function filterTasksByScope(
  tasks: AgentTask[],
  folders: TaskFolder[],
  scope: TaskScope,
): AgentTask[] {
  if (scope === 'all') {
    return [...tasks];
  }
  const knownFolderIds = new Set(folders.map((folder) => folder.id));
  if (scope === 'unfiled') {
    return tasks.filter((task) => isUnfiledTask(task, knownFolderIds));
  }
  const subtree = collectFolderSubtreeIds(folders, scope);
  return tasks.filter((task) => task.folder_id !== null && subtree.has(task.folder_id));
}

/** 范围汇总：`共 N 个 · 未完成 M 个`（step1 §4.2 顶栏汇总）。 */
export function summarizeTasks(tasks: AgentTask[]): { total: number; active: number } {
  let active = 0;
  for (const task of tasks) {
    if (isActiveTask(task)) {
      active += 1;
    }
  }
  return { total: tasks.length, active };
}

// ---------------------------------------------------------------------------
// 目录活跃计数（徽标）
// ---------------------------------------------------------------------------

export interface FolderActiveCounts {
  /** 目录 id → 该目录**及其全部子目录**下的活跃任务数。 */
  byFolder: Map<number, number>;
  /** 全部任务的活跃数（「全部任务」徽标）。 */
  all: number;
  /** 未归类任务的活跃数（「未归类」徽标）。 */
  unfiled: number;
}

/**
 * 一次遍历把所有目录的子树活跃数算出来。
 *
 * 做法：对每个活跃任务沿 `parent_id` 链向上累加（目录深度 ≤4，代价可忽略），
 * 这样每个目录自然拿到「自身 + 后代」的累计值，不需要对每个目录单独收集子树。
 * 顺带防环（`seen`），避免脏数据把计数打成无限循环。
 */
export function countActiveTasksByFolder(
  tasks: AgentTask[],
  folders: TaskFolder[],
): FolderActiveCounts {
  const parentOf = new Map<number, number | null>();
  for (const folder of folders) {
    parentOf.set(folder.id, folder.parent_id);
  }
  const byFolder = new Map<number, number>();
  let all = 0;
  let unfiled = 0;

  for (const task of tasks) {
    if (!isActiveTask(task)) {
      continue;
    }
    all += 1;
    const folderId = task.folder_id;
    if (folderId === null || !parentOf.has(folderId)) {
      unfiled += 1;
      continue;
    }
    const seen = new Set<number>();
    let current: number | null = folderId;
    while (current !== null && parentOf.has(current) && !seen.has(current)) {
      seen.add(current);
      byFolder.set(current, (byFolder.get(current) ?? 0) + 1);
      current = parentOf.get(current) ?? null;
    }
  }

  return { byFolder, all, unfiled };
}

/** 单个目录（含子树）的活跃任务数；目录不存在时为 0。 */
export function countActiveTasksInFolder(
  tasks: AgentTask[],
  folders: TaskFolder[],
  folderId: number,
): number {
  return countActiveTasksByFolder(tasks, folders).byFolder.get(folderId) ?? 0;
}

// ---------------------------------------------------------------------------
// 分列与列内排序
// ---------------------------------------------------------------------------

const PRIORITY_WEIGHT: Record<AgentTaskPriority, number> = { HIGH: 0, NORMAL: 1, LOW: 2 };

function statusIndexIn(column: TaskBoardColumn, status: AgentTaskStatus): number {
  const index = column.statuses.indexOf(status);
  // 兜底：状态不在本列定义里时排最后（正常不会发生，列由本文件定义）。
  return index >= 0 ? index : column.statuses.length;
}

/**
 * 列内排序（step1 §4.1）：
 * 1. 细分状态优先级（如 `TODO` 在 `PENDING` 前、`WAIT_REVIEW` 在 `REVIEWING` 前）；
 * 2. 若该列要求优先级排序（仅「待开始」），高优先级靠前；
 * 3. 时间倒序（待开始看 `created_at`，其余列看 `updated_at`）；
 * 4. 同一时间戳用 id 倒序兜底，保证顺序稳定（不受数组输入顺序影响）。
 */
export function sortColumnTasks(column: TaskBoardColumn, tasks: AgentTask[]): AgentTask[] {
  return [...tasks].sort((left, right) => {
    const statusDiff = statusIndexIn(column, left.status) - statusIndexIn(column, right.status);
    if (statusDiff !== 0) {
      return statusDiff;
    }
    if (column.sortByPriority) {
      const priorityDiff = PRIORITY_WEIGHT[left.priority] - PRIORITY_WEIGHT[right.priority];
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
    }
    const leftTime = taskTimeValue(column.timeField === 'created_at' ? left.created_at : left.updated_at);
    const rightTime = taskTimeValue(column.timeField === 'created_at' ? right.created_at : right.updated_at);
    if (leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    return right.id - left.id;
  });
}

/**
 * 任务分列：返回**当前应显示的每一列**及其排序后的卡片。
 *
 * 列始终全部返回（空列也返回，保持列结构稳定，step1 §4.3「空态不隐藏列」），
 * 调用方按返回顺序渲染即可。
 */
export function groupTasksByColumn(
  tasks: AgentTask[],
  showCancelled: boolean,
): Array<{ column: TaskBoardColumn; tasks: AgentTask[] }> {
  const columns = taskBoardColumns(showCancelled);
  return columns.map((column) => ({
    column,
    tasks: sortColumnTasks(
      column,
      tasks.filter((task) => column.statuses.includes(task.status)),
    ),
  }));
}

// ---------------------------------------------------------------------------
// 筛选
// ---------------------------------------------------------------------------

export interface TaskBoardFilters {
  /** 关键词：匹配标题（大小写不敏感）或 `#编号` / 纯数字编号。 */
  keyword?: string;
  /** 成员：处理人（`assignee_id`）或当前持棒人（`current_owner_id`）。`null` = 不限。 */
  memberId?: number | null;
  /** 优先级；`'ALL'` = 不限（默认）。 */
  priority?: AgentTaskPriority | 'ALL';
}

/** 归一化后的筛选条件（组件与测试都读这个形状，字段一定有值）。 */
export interface NormalizedTaskBoardFilters {
  keyword: string;
  memberId: number | null;
  priority: AgentTaskPriority | 'ALL';
}

/** 归一化筛选条件（去空白、`priority` 缺省补 `'ALL'`、`memberId` 缺省补 `null`）。 */
export function normalizeFilters(filters: TaskBoardFilters = {}): NormalizedTaskBoardFilters {
  return {
    keyword: filters.keyword?.trim() ?? '',
    memberId: filters.memberId ?? null,
    priority: filters.priority ?? 'ALL',
  };
}

/** 是否至少有一个生效中的筛选条件（用于「清空筛选」按钮与空态文案）。 */
export function hasActiveFilters(filters: TaskBoardFilters = {}): boolean {
  const normalized = normalizeFilters(filters);
  return normalized.keyword !== ''
    || normalized.memberId !== null
    || normalized.priority !== 'ALL';
}

/**
 * 组合筛选：关键词 ∧ 成员 ∧ 优先级（三者同时生效）。
 *
 * 关键词口径（step1 §4.2「按任务标题或 #编号」）：
 * - 去掉前导 `#` 后若是纯数字 → 同时匹配 `#id`（也允许输入 `560` 直接命中）；
 * - 同时做标题子串匹配（`toLowerCase`，英文大小写不敏感）。
 */
export function applyTaskBoardFilters(
  tasks: AgentTask[],
  filters: TaskBoardFilters = {},
): AgentTask[] {
  const normalized = normalizeFilters(filters);
  const keyword = normalized.keyword.toLowerCase();
  const idQuery = keyword.startsWith('#') ? keyword.slice(1) : keyword;
  const numericQuery = /^\d+$/.test(idQuery) ? Number(idQuery) : null;

  return tasks.filter((task) => {
    if (numericQuery !== null && task.id === numericQuery) {
      // 编号精确命中，不看标题
    } else if (keyword !== '') {
      if (!task.title.toLowerCase().includes(keyword)) {
        return false;
      }
    }

    if (normalized.memberId !== null) {
      const matchedMember = task.assignee_id === normalized.memberId
        || task.current_owner_id === normalized.memberId;
      if (!matchedMember) {
        return false;
      }
    }

    if (normalized.priority !== 'ALL' && task.priority !== normalized.priority) {
      return false;
    }

    return true;
  });
}

// ---------------------------------------------------------------------------
// 父子进度（卡片角标）
// ---------------------------------------------------------------------------

export interface ChildProgress {
  /** 子任务总数。 */
  total: number;
  /** 已完成的子任务数（`DONE`）。 */
  done: number;
  /** 已取消的子任务数（`CANCELLED`，不计入完成但要在分母外说明）。 */
  cancelled: number;
}

/**
 * 主任务 id → 子任务进度。
 *
 * 只统计「子任务」相对其直接父任务（`parent_id`）的关系；主任务卡片显示 `子任务 done/total`，
 * 子任务卡片显示 `父 #parentId`（后者直接用 `task.parent_id`，不需要这张表）。
 * 分母不含已取消的子任务（`total` 只算未取消的），`cancelled` 单独给出，避免
 * 「3 个子任务里 1 个取消」被读成「完成 0/3」。
 */
export function buildChildProgressMap(tasks: AgentTask[]): Map<number, ChildProgress> {
  const map = new Map<number, ChildProgress>();
  for (const task of tasks) {
    const parentId = task.parent_id;
    if (parentId === null) {
      continue;
    }
    const current = map.get(parentId) ?? { total: 0, done: 0, cancelled: 0 };
    if (task.status === 'CANCELLED') {
      current.cancelled += 1;
    } else {
      current.total += 1;
      if (task.status === 'DONE') {
        current.done += 1;
      }
    }
    map.set(parentId, current);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 高层组合（看板区域一次算完）
// ---------------------------------------------------------------------------

export interface TaskBoardViewInput {
  tasks: AgentTask[];
  folders: TaskFolder[];
  scope: TaskScope;
  filters?: TaskBoardFilters;
  showCancelled: boolean;
}

export interface TaskBoardView {
  /** 范围 + 筛选后的任务（未分列）。 */
  scopedTasks: AgentTask[];
  /** 按显示顺序排列的列与卡片。 */
  columns: Array<{ column: TaskBoardColumn; tasks: AgentTask[] }>;
  /** 顶栏汇总（基于范围 + 筛选后的任务）。 */
  summary: { total: number; active: number };
}

/**
 * 看板视图的唯一入口：范围过滤 → 组合筛选 → 汇总 → 分列排序。
 *
 * 顺序很重要：**先过滤再分列**，否则列头数字会和可见卡片数对不上（step1 §1.3 / §7.4 要求一致）。
 */
export function buildTaskBoardView(input: TaskBoardViewInput): TaskBoardView {
  const scoped = filterTasksByScope(input.tasks, input.folders, input.scope);
  const filtered = applyTaskBoardFilters(scoped, input.filters);
  return {
    scopedTasks: filtered,
    columns: groupTasksByColumn(filtered, input.showCancelled),
    summary: summarizeTasks(filtered),
  };
}
