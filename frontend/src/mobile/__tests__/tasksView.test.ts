import { describe, expect, it } from 'vitest';
import type { AgentTask, AgentTaskStatus } from '../../types';
import {
  FETCH_LIMIT,
  PAGE_STEP,
  TASK_SCOPE_FILTERS,
  filterTasksByScope,
  maybeTruncated,
  nextVisibleCount,
  normalizeTaskScopeFilter,
  remainingCount,
  resolveAgentName,
  sortTasksByScope,
  stripMarkdownSymbols,
  taskOwnerName,
  taskReviewerName,
  taskScopeCounts,
  taskStatusTone,
  visibleSlice,
} from '../components/tasks/taskView';

/**
 * #502 标准 1（列表不丢不重、进行中/已结束可区分）与标准 2（负责人解析）的纯函数判据。
 * 只测派生逻辑，不挂组件——组件只负责把结果画出来。
 */
function task(overrides: Partial<AgentTask> & Pick<AgentTask, 'id' | 'status'>): AgentTask {
  return {
    team_id: 2,
    title: `任务 ${overrides.id}`,
    description: '',
    assignee_id: 0,
    creator_id: 0,
    reviewer_id: null,
    priority: 'NORMAL',
    parent_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-06T10:00:00',
    updated_at: '2026-12-06T10:00:00',
    ...overrides,
  } as AgentTask;
}

describe('mobile 任务页 · 分组与分批', () => {
  it('分组与 PC 看板同一套列：8 个状态各自落进 todo / inProgress / review / done / cancelled', () => {
    const list = [
      task({ id: 1, status: 'TODO' }),
      task({ id: 2, status: 'PENDING' }),
      task({ id: 3, status: 'IN_PROGRESS' }),
      task({ id: 4, status: 'ON_HOLD' }),
      task({ id: 5, status: 'WAIT_REVIEW' }),
      task({ id: 6, status: 'REVIEWING' }),
      task({ id: 7, status: 'DONE' }),
      task({ id: 8, status: 'CANCELLED' }),
    ];
    expect(filterTasksByScope(list, 'todo').map((item) => item.id)).toEqual([1, 2]);
    expect(filterTasksByScope(list, 'inProgress').map((item) => item.id)).toEqual([3, 4]);
    expect(filterTasksByScope(list, 'review').map((item) => item.id)).toEqual([5, 6]);
    expect(filterTasksByScope(list, 'done').map((item) => item.id)).toEqual([7]);
    expect(filterTasksByScope(list, 'cancelled').map((item) => item.id)).toEqual([8]);
    // 五列 + 全部 恰好覆盖全部任务，不重不漏
    const covered = TASK_SCOPE_FILTERS
      .filter((filter) => filter !== 'all')
      .flatMap((filter) => filterTasksByScope(list, filter))
      .map((item) => item.id)
      .sort((left, right) => left - right);
    expect(covered).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(filterTasksByScope(list, 'all')).toHaveLength(8);
  });

  it('「全部任务」按 PC 列序拼接（待开始 → 进行中 → 验收中 → 已完成 → 已取消）', () => {
    const list = [
      task({ id: 1, status: 'DONE' }),
      task({ id: 2, status: 'TODO' }),
      task({ id: 3, status: 'WAIT_REVIEW' }),
      task({ id: 4, status: 'CANCELLED' }),
      task({ id: 5, status: 'IN_PROGRESS' }),
    ];
    expect(sortTasksByScope(list, 'all').map((item) => item.id)).toEqual([2, 5, 3, 1, 4]);
  });

  it('列内排序用 PC 的 sortColumnTasks：各列统一按创建时间倒序', () => {
    const list = [
      task({ id: 1, status: 'TODO', priority: 'LOW', created_at: '2026-12-06T12:00:00' }),
      task({ id: 2, status: 'TODO', priority: 'HIGH', created_at: '2026-12-06T09:00:00' }),
      task({ id: 3, status: 'DONE', created_at: '2026-12-06T09:00:00', updated_at: '2026-12-06T12:00:00' }),
      task({ id: 4, status: 'DONE', created_at: '2026-12-06T11:00:00', updated_at: '2026-12-06T11:00:00' }),
    ];
    expect(sortTasksByScope(filterTasksByScope(list, 'todo'), 'todo').map((item) => item.id)).toEqual([1, 2]);
    expect(sortTasksByScope(filterTasksByScope(list, 'done'), 'done').map((item) => item.id)).toEqual([4, 3]);
  });

  it('分批渲染不丢不重：逐批点到底，拼起来的 id 序列恰好等于全量', () => {
    const list = Array.from({ length: 75 }, (_, index) => task({ id: index + 1, status: 'IN_PROGRESS' }));

    let shown = PAGE_STEP;
    const collected: number[] = [];
    for (;;) {
      const visible = visibleSlice(list, shown);
      collected.length = 0;
      collected.push(...visible.map((item) => item.id));
      const remaining = remainingCount(list, shown);
      if (remaining === 0) break;
      shown = nextVisibleCount(shown, list.length);
    }

    expect(collected).toHaveLength(list.length);
    expect(new Set(collected).size).toBe(list.length);
    expect(collected).toEqual(list.map((item) => item.id));
  });

  it('「显示更多」不会越过总数（最后一跳严格夹到 total）', () => {
    expect(nextVisibleCount(0, 5)).toBe(Math.min(PAGE_STEP, 5));
    expect(nextVisibleCount(PAGE_STEP, 32)).toBe(32);
    expect(nextVisibleCount(999, 999)).toBe(999);
    expect(remainingCount([], 30)).toBe(0);
  });

  it('取满后端上限视为可能被截断，没取满则不是', () => {
    expect(maybeTruncated(FETCH_LIMIT)).toBe(true);
    expect(maybeTruncated(FETCH_LIMIT - 1)).toBe(false);
    expect(FETCH_LIMIT).toBe(1000); // 后端 `limit` 夹在 [1, 1000]
  });
});

describe('mobile 任务页 · 负责人解析', () => {
  const nameById = new Map<number, string>([
    [7, 'alice'],
    [8, 'bob'],
  ]);

  it('有 current_owner_name（详情接口才给）时优先用它', () => {
    const item = task({ id: 1, status: 'IN_PROGRESS', assignee_id: 7, current_owner_id: 8, current_owner_name: '李哥' });
    expect(taskOwnerName(item, nameById)).toBe('李哥');
  });

  it('没有 current_owner_name 时按 current_owner_id → assignee_id 依次回落', () => {
    const withOwnerId = task({ id: 2, status: 'IN_PROGRESS', assignee_id: 7, current_owner_id: 8 });
    expect(taskOwnerName(withOwnerId, nameById)).toBe('bob');

    const onlyAssignee = task({ id: 3, status: 'IN_PROGRESS', assignee_id: 7 });
    expect(taskOwnerName(onlyAssignee, nameById)).toBe('alice');
  });

  it('成员表查不到 / id 非法时返回空串（由调用方决定显示什么，不编造名字）', () => {
    expect(taskOwnerName(task({ id: 4, status: 'TODO', assignee_id: 999 }), nameById)).toBe('');
    expect(taskOwnerName(task({ id: 5, status: 'TODO', assignee_id: 0 }), nameById)).toBe('');
    expect(resolveAgentName(-1, nameById)).toBe('');
    expect(resolveAgentName(null, nameById)).toBe('');
  });

  it('审核人为 null 时返回空串（任务可以没有验收节点）', () => {
    expect(taskReviewerName(task({ id: 6, status: 'TODO', reviewer_id: null }), nameById)).toBe('');
    expect(taskReviewerName(task({ id: 7, status: 'TODO', reviewer_id: 8 }), nameById)).toBe('bob');
  });
});

describe('mobile 任务页 · 任务说明的符号清洗', () => {
  it('标题井号、加粗、反引号不会原样丢给用户（标准 2：详情要看得懂）', () => {
    const raw = '## 现状\n手机端只有 **只读列表**，没有 `详情`。\n\n## 要交付\n1. 列表可区分';
    const clean = stripMarkdownSymbols(raw);
    expect(clean).not.toContain('##');
    expect(clean).not.toContain('**');
    expect(clean).not.toContain('`');
    expect(clean).toContain('现状');
    expect(clean).toContain('只读列表');
    expect(clean).toContain('要交付');
    // 段落与换行保留（说明是多行正文，不是一行摘要）
    expect(clean.split('\n').length).toBeGreaterThan(3);
  });

  it('无序列表标记统一成圆点，正文里的普通字符不受影响', () => {
    expect(stripMarkdownSymbols('- 第一条\n- 第二条')).toBe('· 第一条\n· 第二条');
    expect(stripMarkdownSymbols('正常的一段话，含 a*b 与 a#b')).toBe('正常的一段话，含 a*b 与 a#b');
    expect(stripMarkdownSymbols('')).toBe('');
  });
});

describe('mobile 任务页 · 分组档（与 PC 看板列同一套）', () => {
  const sample: AgentTask[] = [
    task({ id: 1, status: 'IN_PROGRESS' }),
    task({ id: 2, status: 'IN_PROGRESS' }),
    task({ id: 3, status: 'WAIT_REVIEW' }),
    task({ id: 4, status: 'REVIEWING' }),
    task({ id: 5, status: 'TODO' }),
    task({ id: 6, status: 'PENDING' }),
    task({ id: 7, status: 'ON_HOLD' }),
    task({ id: 8, status: 'DONE' }),
    task({ id: 9, status: 'CANCELLED' }),
  ];

  it('六档固定：全部任务 + PC 看板五列（todo / inProgress / review / done / cancelled）', () => {
    expect(TASK_SCOPE_FILTERS).toEqual(['all', 'todo', 'inProgress', 'review', 'done', 'cancelled']);
  });

  it('各档命中自己的状态：todo=TODO/PENDING、inProgress=IN_PROGRESS/ON_HOLD、review=验收两态、done / cancelled 各一态', () => {
    expect(filterTasksByScope(sample, 'todo').map((item) => item.id)).toEqual([5, 6]);
    expect(filterTasksByScope(sample, 'inProgress').map((item) => item.id)).toEqual([1, 2, 7]);
    expect(filterTasksByScope(sample, 'review').map((item) => item.id)).toEqual([3, 4]);
    expect(filterTasksByScope(sample, 'done').map((item) => item.id)).toEqual([8]);
    expect(filterTasksByScope(sample, 'cancelled').map((item) => item.id)).toEqual([9]);
    expect(filterTasksByScope(sample, 'all')).toHaveLength(sample.length);
  });

  it('chip 上的数字与点开后的列表条数一致（同一处判定，不会各算一套）', () => {
    const counts = taskScopeCounts(sample);
    for (const filter of TASK_SCOPE_FILTERS) {
      expect(counts[filter], filter).toBe(filterTasksByScope(sample, filter).length);
    }
    expect(counts).toEqual({ all: 9, todo: 2, inProgress: 3, review: 2, done: 1, cancelled: 1 });
  });

  it('all 返回浅拷贝：过滤结果被就地排序/裁剪也不会改到入参顺序', () => {
    const original = sample.map((item) => item.id);
    const copy = filterTasksByScope(sample, 'all');
    copy.reverse();
    expect(sample.map((item) => item.id)).toEqual(original);
  });

  it('空列表时六档都是 0，不出现负值或 NaN', () => {
    expect(taskScopeCounts([])).toEqual({ all: 0, todo: 0, inProgress: 0, review: 0, done: 0, cancelled: 0 });
    for (const filter of TASK_SCOPE_FILTERS) {
      expect(filterTasksByScope([], filter)).toEqual([]);
      expect(sortTasksByScope([], filter)).toEqual([]);
    }
  });

  it('query 里的脏值收敛到 all；已废的旧档名（open / in_progress）也回落 all', () => {
    expect(normalizeTaskScopeFilter(undefined)).toBe('all');
    expect(normalizeTaskScopeFilter('')).toBe('all');
    expect(normalizeTaskScopeFilter('done')).toBe('done');
    expect(normalizeTaskScopeFilter('cancelled')).toBe('cancelled');
    expect(normalizeTaskScopeFilter(['review', 'all'])).toBe('review');
    expect(normalizeTaskScopeFilter('open')).toBe('all');
    expect(normalizeTaskScopeFilter('in_progress')).toBe('all');
  });

  it('状态 → 视觉档：8 个状态都有档，且颜色语义不共用错档（验收两态同档但文案不同）', () => {
    const tones: Record<AgentTaskStatus, string> = {
      TODO: 'todo',
      PENDING: 'todo',
      IN_PROGRESS: 'running',
      WAIT_REVIEW: 'review',
      REVIEWING: 'review',
      ON_HOLD: 'paused',
      DONE: 'done',
      CANCELLED: 'cancelled',
    };
    for (const [status, tone] of Object.entries(tones)) {
      expect(taskStatusTone(status as AgentTaskStatus), status).toBe(tone);
    }
  });
});
