import { describe, expect, it } from 'vitest';
import type { AgentTask, AgentTaskStatus, TaskFolder } from '../../types';
import {
  TASK_BOARD_CANCELLED_COLUMN,
  TASK_BOARD_COLUMNS,
  applyTaskBoardFilters,
  buildChildProgressMap,
  buildFolderForest,
  buildTaskBoardView,
  collectFolderSubtreeIds,
  countActiveTasksByFolder,
  countActiveTasksInFolder,
  filterTasksByScope,
  folderPath,
  groupTasksByColumn,
  hasActiveFilters,
  isActiveTask,
  isTerminalStatus,
  normalizeFilters,
  sortColumnTasks,
  summarizeTasks,
  taskBoardColumns,
} from '../taskBoard';

const ALL_STATUSES: AgentTaskStatus[] = [
  'TODO',
  'PENDING',
  'IN_PROGRESS',
  'ON_HOLD',
  'WAIT_REVIEW',
  'REVIEWING',
  'DONE',
  'CANCELLED',
];

function createTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 1,
    team_id: 1,
    title: 'task',
    description: '',
    assignee_id: 7,
    creator_id: 7,
    reviewer_id: null,
    status: 'TODO',
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-11-01 00:00:00.000000',
    updated_at: '2026-11-01 00:00:00.000000',
    ...overrides,
  };
}

function createFolder(id: number, name: string, parentId: number | null = null): TaskFolder {
  return {
    id,
    team_id: 1,
    name,
    parent_id: parentId,
    created_at: null,
    updated_at: null,
  };
}

describe('列定义与状态映射（step1 §4.1）', () => {
  it('默认 4 列，顺序是 待开始 → 进行中 → 检查中 → 已完成', () => {
    expect(TASK_BOARD_COLUMNS.map((column) => column.key)).toEqual([
      'todo',
      'inProgress',
      'review',
      'done',
    ]);
  });

  it('8 个状态各自恰好落在一列里（不漏状态、不重叠）', () => {
    const columns = taskBoardColumns(true);
    const seen = new Map<AgentTaskStatus, string>();
    for (const column of columns) {
      for (const status of column.statuses) {
        expect(seen.has(status), `状态 ${status} 被多列同时认领`).toBe(false);
        seen.set(status, column.key);
      }
    }
    expect([...seen.keys()].sort()).toEqual([...ALL_STATUSES].sort());
    expect(seen.get('TODO')).toBe('todo');
    expect(seen.get('PENDING')).toBe('todo');
    expect(seen.get('IN_PROGRESS')).toBe('inProgress');
    expect(seen.get('ON_HOLD')).toBe('inProgress');
    expect(seen.get('WAIT_REVIEW')).toBe('review');
    expect(seen.get('REVIEWING')).toBe('review');
    expect(seen.get('DONE')).toBe('done');
    expect(seen.get('CANCELLED')).toBe('cancelled');
  });

  it('「显示已取消」开关：关 → 4 列；开 → 第 5 列追加在最右侧', () => {
    expect(taskBoardColumns(false).map((column) => column.key)).toEqual([
      'todo',
      'inProgress',
      'review',
      'done',
    ]);
    const withCancelled = taskBoardColumns(true);
    expect(withCancelled).toHaveLength(5);
    expect(withCancelled[4].key).toBe('cancelled');
    expect(withCancelled[4].statuses).toEqual(TASK_BOARD_CANCELLED_COLUMN.statuses);
  });

  it('终态判定：DONE / CANCELLED 是终态，其余活跃', () => {
    expect(isTerminalStatus('DONE')).toBe(true);
    expect(isTerminalStatus('CANCELLED')).toBe(true);
    expect(isTerminalStatus('REVIEWING')).toBe(false);
    expect(isActiveTask(createTask({ status: 'ON_HOLD' }))).toBe(true);
    expect(isActiveTask(createTask({ status: 'CANCELLED' }))).toBe(false);
  });
});

describe('分列（groupTasksByColumn）', () => {
  it('按状态把任务分到对应列，且空列照样返回（列结构稳定）', () => {
    const tasks = [
      createTask({ id: 1, status: 'TODO' }),
      createTask({ id: 2, status: 'PENDING' }),
      createTask({ id: 3, status: 'IN_PROGRESS' }),
      createTask({ id: 4, status: 'ON_HOLD' }),
      createTask({ id: 5, status: 'WAIT_REVIEW' }),
      createTask({ id: 6, status: 'REVIEWING' }),
      createTask({ id: 7, status: 'DONE' }),
      createTask({ id: 8, status: 'CANCELLED' }),
    ];
    const grouped = groupTasksByColumn(tasks, false);
    const byKey = new Map(grouped.map((item) => [item.column.key, item.tasks.map((task) => task.id)]));
    expect(grouped.map((item) => item.column.key)).toEqual(['todo', 'inProgress', 'review', 'done']);
    expect([...byKey.get('todo')!].sort()).toEqual([1, 2]);
    expect([...byKey.get('inProgress')!].sort()).toEqual([3, 4]);
    expect([...byKey.get('review')!].sort()).toEqual([5, 6]);
    expect(byKey.get('done')).toEqual([7]);
    // 关闭开关时「已取消」任务不出现在任何列里
    expect(grouped.flatMap((item) => item.tasks.map((task) => task.id))).not.toContain(8);
  });

  it('打开开关后出现第 5 列且只装 CANCELLED', () => {
    const grouped = groupTasksByColumn(
      [createTask({ id: 8, status: 'CANCELLED' }), createTask({ id: 9, status: 'DONE' })],
      true,
    );
    expect(grouped).toHaveLength(5);
    expect(grouped[4].column.key).toBe('cancelled');
    expect(grouped[4].tasks.map((task) => task.id)).toEqual([8]);
  });
});

describe('列内排序（每列均按创建时间倒序）', () => {
  const todoColumn = TASK_BOARD_COLUMNS[0];
  const inProgressColumn = TASK_BOARD_COLUMNS[1];
  const reviewColumn = TASK_BOARD_COLUMNS[2];
  const doneColumn = TASK_BOARD_COLUMNS[3];

  it('待开始：不区分 TODO/PENDING 与优先级，统一按创建时间倒序', () => {
    const tasks = [
      createTask({ id: 1, status: 'PENDING', priority: 'HIGH', created_at: '2026-11-05 00:00:00.000000' }),
      createTask({ id: 2, status: 'TODO', priority: 'LOW', created_at: '2026-11-09 00:00:00.000000' }),
      createTask({ id: 3, status: 'TODO', priority: 'HIGH', created_at: '2026-11-01 00:00:00.000000' }),
      createTask({ id: 4, status: 'TODO', priority: 'HIGH', created_at: '2026-11-07 00:00:00.000000' }),
    ];
    expect(sortColumnTasks(todoColumn, tasks).map((task) => task.id)).toEqual([2, 4, 1, 3]);
  });

  it('进行中：不区分 IN_PROGRESS/ON_HOLD 与更新时间，统一按创建时间倒序', () => {
    const tasks = [
      createTask({
        id: 1, status: 'ON_HOLD', priority: 'HIGH', created_at: '2026-11-08 00:00:00.000000', updated_at: '2026-11-09 00:00:00.000000',
      }),
      createTask({
        id: 2, status: 'IN_PROGRESS', priority: 'LOW', created_at: '2026-11-09 00:00:00.000000', updated_at: '2026-11-02 00:00:00.000000',
      }),
      createTask({
        id: 3, status: 'IN_PROGRESS', priority: 'HIGH', created_at: '2026-11-05 00:00:00.000000', updated_at: '2026-11-10 00:00:00.000000',
      }),
    ];
    expect(sortColumnTasks(inProgressColumn, tasks).map((task) => task.id)).toEqual([2, 1, 3]);
  });

  it('检查中：按创建时间倒序（不区分 WAIT_REVIEW/REVIEWING）', () => {
    const tasks = [
      createTask({ id: 1, status: 'REVIEWING', created_at: '2026-11-09 00:00:00.000000' }),
      createTask({ id: 2, status: 'WAIT_REVIEW', created_at: '2026-11-01 00:00:00.000000' }),
    ];
    expect(sortColumnTasks(reviewColumn, tasks).map((task) => task.id)).toEqual([1, 2]);
  });

  it('已完成：按创建时间倒序', () => {
    const tasks = [
      createTask({ id: 1, status: 'DONE', created_at: '2026-11-01 00:00:00.000000', updated_at: '2026-11-10 00:00:00.000000' }),
      createTask({ id: 2, status: 'DONE', created_at: '2026-11-08 00:00:00.000000', updated_at: '2026-11-08 00:00:00.000000' }),
    ];
    expect(sortColumnTasks(doneColumn, tasks).map((task) => task.id)).toEqual([2, 1]);
  });

  it('同一时间戳用 id 倒序兜底：排序结果与输入顺序无关', () => {
    const same = '2026-11-01 00:00:00.000000';
    const forward = [
      createTask({ id: 11, status: 'DONE', created_at: same }),
      createTask({ id: 12, status: 'DONE', created_at: same }),
    ];
    const backward = [...forward].reverse();
    expect(sortColumnTasks(doneColumn, forward).map((task) => task.id)).toEqual([12, 11]);
    expect(sortColumnTasks(doneColumn, backward).map((task) => task.id)).toEqual([12, 11]);
  });

  it('排序不修改入参数组的顺序（纯函数）', () => {
    const tasks = [
      createTask({ id: 1, status: 'DONE', updated_at: '2026-11-01 00:00:00.000000' }),
      createTask({ id: 2, status: 'DONE', updated_at: '2026-11-08 00:00:00.000000' }),
    ];
    const before = tasks.map((task) => task.id);
    sortColumnTasks(doneColumn, tasks);
    expect(tasks.map((task) => task.id)).toEqual(before);
  });
});

describe('目录树（buildFolderForest）', () => {
  it('按 parent_id 组成树，同级按 id 升序，depth 逐层递增', () => {
    const forest = buildFolderForest([
      createFolder(3, '前端优化', 1),
      createFolder(1, 'v0.8 迭代'),
      createFolder(2, '日常维护'),
      createFolder(4, '后端重构', 1),
      createFolder(5, '深层', 3),
    ]);
    expect(forest.map((node) => node.folder.id)).toEqual([1, 2]);
    expect(forest[0].depth).toBe(0);
    expect(forest[0].children.map((node) => node.folder.id)).toEqual([3, 4]);
    expect(forest[0].children[0].depth).toBe(1);
    expect(forest[0].children[0].children.map((node) => node.folder.id)).toEqual([5]);
    expect(forest[0].children[0].children[0].depth).toBe(2);
  });

  it('父目录不存在的孤儿目录当作根级（不让整棵树消失）', () => {
    const forest = buildFolderForest([createFolder(9, '孤儿', 404)]);
    expect(forest.map((node) => node.folder.id)).toEqual([9]);
  });

  it('自指与成环不会无限递归', () => {
    const selfRef = buildFolderForest([createFolder(1, '自指', 1)]);
    expect(selfRef.map((node) => node.folder.id)).toEqual([1]);

    // 互挂成环（A 的父是 B、B 的父是 A）：一个根都挂不上，必须兜底成「A 作根、B 作子、断掉 B→A 那条边」，
    // 关键判据是**两个目录都不能丢**（丢目录比多一层更严重）。
    const cycle = buildFolderForest([
      createFolder(1, 'A', 2),
      createFolder(2, 'B', 1),
    ]);
    expect(cycle).toHaveLength(1);
    expect(cycle[0].folder.id).toBe(1);
    expect(cycle[0].children.map((node) => node.folder.id)).toEqual([2]);
    expect(cycle[0].children[0].children).toHaveLength(0);
    expect(cycle[0].children[0].depth).toBe(1);
  });

  it('重复 id 只保留一份', () => {
    const forest = buildFolderForest([
      createFolder(1, '原名'),
      createFolder(1, '重复'),
    ]);
    expect(forest).toHaveLength(1);
    expect(forest[0].folder.name).toBe('原名');
  });
});

describe('目录子树与面包屑', () => {
  const folders = [
    createFolder(1, 'v0.8 迭代'),
    createFolder(2, '前端优化', 1),
    createFolder(3, '深层', 2),
    createFolder(4, '日常维护'),
  ];

  it('子树 ID 含自身与全部后代', () => {
    expect([...collectFolderSubtreeIds(folders, 1)].sort()).toEqual([1, 2, 3]);
    expect([...collectFolderSubtreeIds(folders, 2)].sort()).toEqual([2, 3]);
    expect([...collectFolderSubtreeIds(folders, 4)]).toEqual([4]);
  });

  it('目录不存在时子树为空', () => {
    expect(collectFolderSubtreeIds(folders, 999).size).toBe(0);
  });

  it('面包屑从根到目标；未选目录时为空', () => {
    expect(folderPath(folders, 3).map((folder) => folder.name)).toEqual([
      'v0.8 迭代', '前端优化', '深层',
    ]);
    expect(folderPath(folders, null)).toEqual([]);
    expect(folderPath(folders, 999)).toEqual([]);
  });
});

describe('任务范围（全部 / 未归类 / 目录）', () => {
  const folders = [
    createFolder(1, 'v0.8 迭代'),
    createFolder(2, '前端优化', 1),
    createFolder(3, '日常维护'),
  ];
  const tasks = [
    createTask({ id: 1, folder_id: 1 }),
    createTask({ id: 2, folder_id: 2 }),
    createTask({ id: 3, folder_id: 3 }),
    createTask({ id: 4, folder_id: null }),
    createTask({ id: 5, folder_id: 999 }),
  ];

  it('全部任务：不看目录，包含未归类与孤儿目录任务', () => {
    expect(filterTasksByScope(tasks, folders, 'all').map((task) => task.id).sort()).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });

  it('未归类：folder_id 为空，或指向已不存在的目录（被删目录的残留不能丢）', () => {
    expect(filterTasksByScope(tasks, folders, 'unfiled').map((task) => task.id).sort()).toEqual([
      4, 5,
    ]);
  });

  it('选中父目录：聚合全部子目录任务', () => {
    expect(filterTasksByScope(tasks, folders, 1).map((task) => task.id).sort()).toEqual([1, 2]);
  });

  it('选中子目录：只含该目录', () => {
    expect(filterTasksByScope(tasks, folders, 2).map((task) => task.id)).toEqual([2]);
  });

  it('汇总：总数为可见任务数，活跃数排除 DONE / CANCELLED', () => {
    const scoped = [
      createTask({ id: 1, status: 'TODO' }),
      createTask({ id: 2, status: 'DONE' }),
      createTask({ id: 3, status: 'CANCELLED' }),
    ];
    expect(summarizeTasks(scoped)).toEqual({ total: 3, active: 1 });
  });
});

describe('目录活跃计数（子树累计徽标）', () => {
  const folders = [
    createFolder(1, 'v0.8 迭代'),
    createFolder(2, '前端优化', 1),
    createFolder(3, '后端重构', 1),
    createFolder(4, '日常维护'),
  ];
  const tasks = [
    createTask({ id: 1, folder_id: 2, status: 'IN_PROGRESS' }),
    createTask({ id: 2, folder_id: 2, status: 'DONE' }),
    createTask({ id: 3, folder_id: 3, status: 'WAIT_REVIEW' }),
    createTask({ id: 4, folder_id: 1, status: 'TODO' }),
    createTask({ id: 5, folder_id: 4, status: 'CANCELLED' }),
    createTask({ id: 6, folder_id: null, status: 'ON_HOLD' }),
  ];

  it('父目录拿到「自身 + 后代」的活跃累计，终态不算', () => {
    const counts = countActiveTasksByFolder(tasks, folders);
    expect(counts.byFolder.get(2)).toBe(1);
    expect(counts.byFolder.get(3)).toBe(1);
    expect(counts.byFolder.get(1)).toBe(3);
    expect(counts.byFolder.get(4)).toBeUndefined();
  });

  it('全部 / 未归类计数：孤儿目录任务算未归类', () => {
    const counts = countActiveTasksByFolder(
      [...tasks, createTask({ id: 7, folder_id: 999, status: 'TODO' })],
      folders,
    );
    expect(counts.all).toBe(5);
    expect(counts.unfiled).toBe(2);
  });

  it('单目录查询与整表一致；目录不存在返回 0', () => {
    expect(countActiveTasksInFolder(tasks, folders, 1)).toBe(3);
    expect(countActiveTasksInFolder(tasks, folders, 999)).toBe(0);
  });
});

describe('筛选（关键词 / 成员 / 优先级）', () => {
  const tasks = [
    createTask({ id: 560, title: '任务视图改造', assignee_id: 7, status: 'TODO', priority: 'HIGH' }),
    createTask({
      id: 561,
      title: 'Pin Hover Fix',
      assignee_id: 9,
      current_owner_id: 7,
      status: 'IN_PROGRESS',
      priority: 'LOW',
    }),
    createTask({ id: 562, title: '后端目录服务', assignee_id: 7, status: 'REVIEWING', priority: 'NORMAL' }),
  ];

  it('关键词匹配标题（英文大小写不敏感）', () => {
    expect(applyTaskBoardFilters(tasks, { keyword: 'pin' }).map((task) => task.id)).toEqual([561]);
    expect(applyTaskBoardFilters(tasks, { keyword: '任务' }).map((task) => task.id)).toEqual([560]);
  });

  it('关键词支持 #编号 与纯数字', () => {
    expect(applyTaskBoardFilters(tasks, { keyword: '#561' }).map((task) => task.id)).toEqual([561]);
    expect(applyTaskBoardFilters(tasks, { keyword: '561' }).map((task) => task.id)).toEqual([561]);
  });

  it('成员筛选同时看处理人与当前持棒人', () => {
    expect(applyTaskBoardFilters(tasks, { memberId: 7 }).map((task) => task.id).sort()).toEqual([
      560, 561, 562,
    ]);
    expect(applyTaskBoardFilters(tasks, { memberId: 9 }).map((task) => task.id)).toEqual([561]);
  });

  it('优先级筛选与「全部」', () => {
    expect(applyTaskBoardFilters(tasks, { priority: 'HIGH' }).map((task) => task.id)).toEqual([560]);
    expect(applyTaskBoardFilters(tasks, { priority: 'ALL' })).toHaveLength(3);
    expect(applyTaskBoardFilters(tasks, {})).toHaveLength(3);
  });

  it('三个条件同时生效（交集）', () => {
    expect(
      applyTaskBoardFilters(tasks, { keyword: 'pin', memberId: 9, priority: 'LOW' })
        .map((task) => task.id),
    ).toEqual([561]);
    expect(applyTaskBoardFilters(tasks, { keyword: 'pin', memberId: 9, priority: 'HIGH' })).toEqual([]);
  });

  it('条件归一化与「是否有生效筛选」', () => {
    expect(normalizeFilters({ keyword: '  pin  ' })).toEqual({
      keyword: 'pin',
      memberId: null,
      priority: 'ALL',
    });
    expect(hasActiveFilters({})).toBe(false);
    expect(hasActiveFilters({ keyword: '   ' })).toBe(false);
    expect(hasActiveFilters({ priority: 'ALL' })).toBe(false);
    expect(hasActiveFilters({ memberId: 7 })).toBe(true);
    expect(hasActiveFilters({ priority: 'LOW' })).toBe(true);
  });
});

describe('父子进度（卡片角标）', () => {
  it('主任务拿到子任务总数与完成数；已取消子任务单独计数、不进分母', () => {
    const map = buildChildProgressMap([
      createTask({ id: 1, status: 'IN_PROGRESS' }),
      createTask({ id: 2, parent_id: 1, status: 'DONE' }),
      createTask({ id: 3, parent_id: 1, status: 'TODO' }),
      createTask({ id: 4, parent_id: 1, status: 'CANCELLED' }),
      createTask({ id: 5, status: 'DONE' }),
    ]);
    expect(map.get(1)).toEqual({ total: 2, done: 1, cancelled: 1 });
    expect(map.has(5)).toBe(false);
  });

  it('没有子任务的主任务不在表里（组件据此不显示角标）', () => {
    const map = buildChildProgressMap([createTask({ id: 1 })]);
    expect(map.size).toBe(0);
  });
});

describe('看板视图组合（buildTaskBoardView）', () => {
  const folders = [createFolder(1, 'v0.8 迭代'), createFolder(2, '前端优化', 1)];
  const tasks = [
    createTask({ id: 1, title: '前端任务', folder_id: 2, status: 'TODO', priority: 'HIGH' }),
    createTask({ id: 2, title: '前端任务二', folder_id: 2, status: 'DONE' }),
    createTask({ id: 3, title: '后端任务', folder_id: null, status: 'IN_PROGRESS' }),
    createTask({ id: 4, title: '取消掉的', folder_id: 1, status: 'CANCELLED' }),
  ];

  it('先按范围过滤、再按筛选过滤，最后分列：列头数字与卡片数一致', () => {
    const view = buildTaskBoardView({
      tasks,
      folders,
      scope: 1,
      filters: {},
      showCancelled: false,
    });
    expect(view.scopedTasks.map((task) => task.id).sort()).toEqual([1, 2, 4]);
    expect(view.summary).toEqual({ total: 3, active: 1 });
    const counts = view.columns.map((item) => item.tasks.length);
    expect(counts).toEqual([1, 0, 0, 1]);
    // 第 5 列关闭时，CANCELLED 只出现在 scopedTasks，不落在任何列
    expect(view.columns.flatMap((item) => item.tasks.map((task) => task.id))).not.toContain(4);
  });

  it('打开「显示已取消」后第 5 列接住 CANCELLED', () => {
    const view = buildTaskBoardView({
      tasks,
      folders,
      scope: 'all',
      filters: {},
      showCancelled: true,
    });
    expect(view.columns.map((item) => item.column.key)).toEqual([
      'todo', 'inProgress', 'review', 'done', 'cancelled',
    ]);
    expect(view.columns[4].tasks.map((task) => task.id)).toEqual([4]);
  });

  it('筛选会让列头数字跟着变化（不是拿全量算列头）', () => {
    const view = buildTaskBoardView({
      tasks,
      folders,
      scope: 'all',
      filters: { keyword: '前端' },
      showCancelled: false,
    });
    expect(view.summary.total).toBe(2);
    expect(view.columns.map((item) => item.tasks.length)).toEqual([1, 0, 0, 1]);
  });
});
