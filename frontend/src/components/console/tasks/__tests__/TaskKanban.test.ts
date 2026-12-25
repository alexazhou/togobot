import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import i18n from '../../../../i18n';
import type { AgentInfo, AgentTask, TaskFolder } from '../../../../types';
import { TASK_BOARD_CANCELLED_COLUMN, TASK_BOARD_COLUMNS } from '../../../../utils/taskBoard';
import TaskKanbanBoard from '../TaskKanbanBoard.vue';
import TaskKanbanCard from '../TaskKanbanCard.vue';
import TaskKanbanColumn from '../TaskKanbanColumn.vue';
import TaskKanbanToolbar from '../TaskKanbanToolbar.vue';

const COLUMN_BY_KEY = {
  todo: TASK_BOARD_COLUMNS[0],
  inProgress: TASK_BOARD_COLUMNS[1],
  review: TASK_BOARD_COLUMNS[2],
  done: TASK_BOARD_COLUMNS[3],
  cancelled: TASK_BOARD_CANCELLED_COLUMN,
} as const;

function createTask(overrides: Partial<AgentTask> & Pick<AgentTask, 'id'>): AgentTask {
  return {
    id: overrides.id,
    team_id: 1,
    title: overrides.title ?? `任务 ${overrides.id}`,
    description: '',
    assignee_id: overrides.assignee_id ?? 7,
    creator_id: 1,
    reviewer_id: overrides.reviewer_id ?? null,
    status: overrides.status ?? 'TODO',
    priority: overrides.priority ?? 'NORMAL',
    parent_id: overrides.parent_id ?? null,
    folder_id: overrides.folder_id ?? null,
    depends_on: [],
    room_id: null,
    current_owner_id: overrides.current_owner_id ?? null,
    created_at: overrides.created_at ?? null,
    updated_at: overrides.updated_at ?? null,
    // #624：状态环的进度数据（列表接口的只读派生字段，可缺省）
    stage_total: overrides.stage_total,
    stage_done: overrides.stage_done,
  };
}

/** 容器统一做的 id → 显示名 / 头像映射（组件本身不碰 store）。 */
const AGENT_LABELS: Record<number, string> = { 7: '小美', 9: '阿张' };
const AGENT_AVATARS: Record<number, string> = {
  7: '/avatars/007.png',
  9: '/avatars/009.png',
};

function mountCard(task: AgentTask, options: {
  childProgress?: { total: number; done: number; cancelled: number } | null;
  emphasizeReviewer?: boolean;
} = {}) {
  return mount(TaskKanbanCard, {
    props: {
      task,
      agentLabels: AGENT_LABELS,
      agentAvatars: AGENT_AVATARS,
      childProgress: options.childProgress ?? null,
      emphasizeReviewer: options.emphasizeReviewer ?? false,
    },
    global: { plugins: [i18n] },
  });
}

describe('TaskKanbanCard（#558 T7 卡片）', () => {
  it('渲染标题、#编号、当前处理人显示名与头像、优先级短标签与状态环', () => {
    const wrapper = mountCard(createTask({
      id: 560, title: '任务视图改造', priority: 'HIGH', status: 'IN_PROGRESS',
    }));
    const text = wrapper.text();
    expect(text).toContain('任务视图改造');
    expect(text).toContain('#560');
    expect(wrapper.find('[data-testid="card-handler"]').text()).toBe('小美');
    expect(wrapper.find('[data-testid="card-handler-avatar"]').attributes('src')).toBe('/avatars/007.png');
    expect(text).toContain('高');
    // #624：文字状态徽标 → 手机端同款圆环，状态含义改由 aria-label/title 承载
    const ring = wrapper.find('[data-testid="card-status-ring"]');
    expect(ring.exists()).toBe(true);
    expect(ring.attributes('aria-label')).toBe('进行中');
    expect(ring.attributes('title')).toBe('进行中');
    expect(ring.classes()).toContain('task-status-ring--running');
    expect(text).not.toContain('进行中');
  });

  it('只显示当前处理人：有 current_owner_id 时显示当前持棒人并切对应头像，否则回退到 assignee_id', () => {
    const withOwner = mountCard(createTask({
      id: 1, assignee_id: 7, current_owner_id: 9, reviewer_id: 7,
    }));
    expect(withOwner.find('[data-testid="card-handler"]').text()).toBe('阿张');
    expect(withOwner.find('[data-testid="card-handler-avatar"]').attributes('src')).toBe('/avatars/009.png');
    expect(withOwner.text()).not.toContain('小美');
    expect(withOwner.text()).not.toContain('处理人：');
    expect(withOwner.text()).not.toContain('验收：');

    const fallback = mountCard(createTask({ id: 2, assignee_id: 7, current_owner_id: null }));
    expect(fallback.find('[data-testid="card-handler"]').text()).toBe('小美');
    expect(fallback.find('[data-testid="card-handler-avatar"]').attributes('src')).toBe('/avatars/007.png');
  });

  it('点头像只打开处理人的活动弹窗（不触发卡片详情）；hover 浮起复用全局 .avatar-lift', async () => {
    const wrapper = mountCard(createTask({ id: 3, assignee_id: 7, current_owner_id: 9 }));
    const avatarBtn = wrapper.find('[data-testid="card-handler-avatar-btn"]');
    expect(avatarBtn.classes()).toContain('avatar-lift');

    await avatarBtn.trigger('click');
    expect(wrapper.emitted('open-agent')).toEqual([[9]]);
    expect(wrapper.emitted('open')).toBeUndefined();
  });

  it('验收中列（emphasizeReviewer）高亮当前处理人', () => {
    const plain = mountCard(createTask({ id: 1, status: 'IN_PROGRESS', current_owner_id: 9 }));
    expect(plain.find('[data-testid="card-handler"]').classes()).not.toContain('is-emphasized');

    const review = mountCard(
      createTask({ id: 2, status: 'WAIT_REVIEW', current_owner_id: 9, reviewer_id: 9 }),
      { emphasizeReviewer: true },
    );
    expect(review.find('[data-testid="card-handler"]').classes()).toContain('is-emphasized');
  });

  it('主任务有子任务进度时显示「子任务 done/total」', () => {
    const wrapper = mountCard(createTask({ id: 10 }), {
      childProgress: { total: 3, done: 2, cancelled: 0 },
    });
    expect(wrapper.find('[data-testid="card-child-progress"]').text()).toBe('子任务 2/3');
  });

  it('子任务显示「父 #id」角标；主任务不显示', () => {
    const child = mountCard(createTask({ id: 11, parent_id: 120 }));
    expect(child.find('[data-testid="card-parent-ref"]').text()).toBe('父 #120');

    const root = mountCard(createTask({ id: 12 }));
    expect(root.find('[data-testid="card-parent-ref"]').exists()).toBe(false);
  });

  it('已取消加删除线类；已完成加 is-done 类且不显示勾选', () => {
    const cancelled = mountCard(createTask({ id: 1, status: 'CANCELLED' }));
    expect(cancelled.find('.task-kanban-card').classes()).toContain('is-cancelled');

    const done = mountCard(createTask({ id: 2, status: 'DONE' }));
    expect(done.find('.task-kanban-card').classes()).toContain('is-done');
    expect(done.find('.task-kanban-card__check').exists()).toBe(false);
  });

  it('点击 / 回车都 emit open，载荷是整条任务', async () => {
    const task = createTask({ id: 77 });
    const wrapper = mountCard(task);
    await wrapper.find('article').trigger('click');
    await wrapper.find('article').trigger('keydown.enter');
    expect(wrapper.emitted('open')).toEqual([[task], [task]]);
  });

  it('拖拽把任务 id 写进 dataTransfer 的 text/plain，并声明 move', async () => {
    const wrapper = mountCard(createTask({ id: 88 }));
    const store: Record<string, string> = {};
    const dataTransfer = {
      setData: (type: string, value: string) => { store[type] = value; },
      effectAllowed: '',
    };
    await wrapper.find('article').trigger('dragstart', { dataTransfer });
    expect(store['text/plain']).toBe('88');
    expect(dataTransfer.effectAllowed).toBe('move');
  });
});

function mountColumn(tasks: AgentTask[], columnKey: keyof typeof COLUMN_BY_KEY = 'done') {
  return mount(TaskKanbanColumn, {
    props: {
      column: COLUMN_BY_KEY[columnKey],
      tasks,
      agentLabels: AGENT_LABELS,
      childProgress: new Map(),
    },
    global: { plugins: [i18n] },
  });
}

describe('TaskKanbanColumn（#558 T7 列）', () => {
  it('列头显示列名与真实总数', () => {
    const tasks = Array.from({ length: 5 }, (_, index) => createTask({ id: index + 1, status: 'DONE' }));
    const wrapper = mountColumn(tasks, 'done');
    expect(wrapper.find('.task-kanban-column__title').text()).toBe('已完成');
    expect(wrapper.find('[data-testid="column-count"]').text()).toBe('5');
  });

  it('终态列默认渲染 30 条 + 「加载更多」提示剩余数；点一次补齐', async () => {
    const tasks = Array.from({ length: 35 }, (_, index) => createTask({ id: index + 1, status: 'DONE' }));
    const wrapper = mountColumn(tasks, 'done');
    expect(wrapper.findAll('[data-task-id]')).toHaveLength(30);
    // 列头数字是**总数**，不是本批渲染数
    expect(wrapper.find('[data-testid="column-count"]').text()).toBe('35');

    const more = wrapper.find('[data-testid="column-load-more"]');
    expect(more.text()).toContain('5');
    await more.trigger('click');
    expect(wrapper.findAll('[data-task-id]')).toHaveLength(35);
    expect(wrapper.find('[data-testid="column-load-more"]').exists()).toBe(false);
  });

  it('终态列滚动接近底部时自动加载更多', async () => {
    const tasks = Array.from({ length: 55 }, (_, index) => createTask({ id: index + 1, status: 'DONE' }));
    const wrapper = mountColumn(tasks, 'done');
    expect(wrapper.findAll('[data-task-id]')).toHaveLength(30);

    const body = wrapper.get('.task-kanban-column__body');
    const el = body.element as HTMLElement;
    let scrollTop = 100;
    Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollTop', { get: () => scrollTop, configurable: true });

    // 未接近底部（100 + 600 < 1000 - 120）：不加载
    await body.trigger('scroll');
    expect(wrapper.findAll('[data-task-id]')).toHaveLength(30);

    // 接近底部（320 + 600 >= 1000 - 120）：自动加载下一批
    scrollTop = 320;
    await body.trigger('scroll');
    expect(wrapper.findAll('[data-task-id]')).toHaveLength(55);
    expect(wrapper.find('[data-testid="column-load-more"]').exists()).toBe(false);
  });

  it('非终态列不做分批，也没有加载更多按钮', () => {
    const tasks = Array.from({ length: 35 }, (_, index) => createTask({ id: index + 1, status: 'TODO' }));
    const wrapper = mountColumn(tasks, 'todo');
    expect(wrapper.findAll('[data-task-id]')).toHaveLength(35);
    expect(wrapper.find('[data-testid="column-load-more"]').exists()).toBe(false);
  });

  it('空列保留结构并显示对应空态文案', () => {
    const wrapper = mountColumn([], 'review');
    expect(wrapper.find('[data-column="review"]').exists()).toBe(true);
    expect(wrapper.find('.task-kanban-column__empty').text()).toBe('暂无验收中任务');
  });

  it('列内点卡片把 open 往上传', async () => {
    const wrapper = mountColumn([createTask({ id: 5, status: 'DONE' })], 'done');
    await wrapper.find('[data-task-id="5"]').trigger('click');
    expect(wrapper.emitted('open')?.[0]).toEqual([expect.objectContaining({ id: 5 })]);
  });
});

describe('TaskKanbanBoard（#558 T7 看板）', () => {
  const four = [
    { column: COLUMN_BY_KEY.todo, tasks: [createTask({ id: 1 })] },
    { column: COLUMN_BY_KEY.inProgress, tasks: [] },
    { column: COLUMN_BY_KEY.review, tasks: [] },
    { column: COLUMN_BY_KEY.done, tasks: [] },
  ];

  it('按传入顺序渲染 4 列', () => {
    const wrapper = mount(TaskKanbanBoard, {
      props: { columns: four, agentLabels: AGENT_LABELS, childProgress: new Map() },
      global: { plugins: [i18n] },
    });
    expect(wrapper.findAll('.task-kanban-column').map((el) => el.attributes('data-column'))).toEqual([
      'todo', 'inProgress', 'review', 'done',
    ]);
  });

  it('开启「显示已取消」后第 5 列出现在最右侧', () => {
    const five = [...four, { column: COLUMN_BY_KEY.cancelled, tasks: [] }];
    const wrapper = mount(TaskKanbanBoard, {
      props: { columns: five, agentLabels: AGENT_LABELS, childProgress: new Map() },
      global: { plugins: [i18n] },
    });
    const columns = wrapper.findAll('.task-kanban-column');
    expect(columns).toHaveLength(5);
    expect(columns[4]?.attributes('data-column')).toBe('cancelled');
  });

  it('列保底宽度通过 style 下发（窄屏横向滚动而不是压窄列）', () => {
    const wrapper = mount(TaskKanbanBoard, {
      props: { columns: four, agentLabels: AGENT_LABELS, childProgress: new Map(), columnMinWidth: 268 },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find('.task-kanban-column').attributes('style')).toContain('268px');
  });
});

function createFolder(id: number, name: string, parentId: number | null = null): TaskFolder {
  return { id, team_id: 1, name, parent_id: parentId, created_at: null, updated_at: null };
}

const AGENTS: AgentInfo[] = [
  { id: 7, name: 'xiao_mei', i18n: {}, status: 'idle' } as unknown as AgentInfo,
  { id: 9, name: 'a_zhang', i18n: {}, status: 'idle' } as unknown as AgentInfo,
];

function mountToolbar(overrides: Record<string, unknown> = {}) {
  return mount(TaskKanbanToolbar, {
    props: {
      breadcrumb: [createFolder(1, 'v0.8 迭代'), createFolder(2, '前端优化', 1)],
      scope: 2,
      summary: { total: 55, active: 7 },
      filters: {},
      agents: AGENTS,
      showCancelled: false,
      ...overrides,
    },
    global: { plugins: [i18n] },
  });
}

describe('TaskKanbanToolbar（#558 T7 工具栏）', () => {
  it('面包屑渲染根 + 各级目录，汇总显示总数与未完成数', () => {
    const wrapper = mountToolbar();
    const text = wrapper.text();
    expect(text).toContain('全部任务');
    expect(text).toContain('v0.8 迭代');
    expect(text).toContain('前端优化');
    expect(text).toContain('55');
    expect(text).toContain('7');
  });

  it('点面包屑 emit select-folder：根 → null，某级 → 该目录 id', async () => {
    const wrapper = mountToolbar();
    await wrapper.find('[data-testid="task-kanban-crumb-all"]').trigger('click');
    await wrapper.find('[data-testid="task-kanban-crumb-1"]').trigger('click');
    expect(wrapper.emitted('select-folder')).toEqual([[null], [1]]);
  });

  it('系统视图（全部任务 / 未归类）不渲染面包屑层级，只显示范围名', () => {
    const all = mountToolbar({ breadcrumb: [], scope: 'all' });
    expect(all.find('[data-testid="task-kanban-crumb-all"]').exists()).toBe(false);
    expect(all.find('.task-kanban-toolbar__crumb.is-current').text()).toBe('全部任务');

    const unfiled = mountToolbar({ breadcrumb: [], scope: 'unfiled' });
    expect(unfiled.find('.task-kanban-toolbar__crumb.is-current').text()).toBe('未归类');
  });

  it('搜索框输入 emit update:filters，并保留其它筛选条件', async () => {
    const wrapper = mountToolbar({ filters: { memberId: 9, priority: 'HIGH' } });
    await wrapper.find('[data-testid="task-kanban-search"]').setValue('登录');
    expect(wrapper.emitted('update:filters')?.[0]).toEqual([
      { keyword: '登录', memberId: 9, priority: 'HIGH' },
    ]);
  });

  it('成员筛选：选具体成员 → memberId；选「全部成员」→ null', async () => {
    const wrapper = mountToolbar();
    await wrapper.find('[data-testid="task-kanban-member-filter"]').setValue('9');
    await wrapper.find('[data-testid="task-kanban-member-filter"]').setValue('');
    expect(wrapper.emitted('update:filters')).toEqual([[{ memberId: 9 }], [{ memberId: null }]]);
  });

  it('优先级筛选 emit 对应值', async () => {
    const wrapper = mountToolbar();
    await wrapper.find('[data-testid="task-kanban-priority-filter"]').setValue('LOW');
    expect(wrapper.emitted('update:filters')?.[0]).toEqual([{ priority: 'LOW' }]);
  });

  it('「显示已取消」开关 emit update:showCancelled', async () => {
    const wrapper = mountToolbar();
    await wrapper.find('[data-testid="task-kanban-show-cancelled"]').setValue(true);
    expect(wrapper.emitted('update:showCancelled')?.[0]).toEqual([true]);
  });
});

// #624：PC 卡片的文字状态徽标 → 手机端同款圆形状态进度环（`TaskStatusRing`）。
describe('#624 卡片状态环（取代文字标签）', () => {
  const CIRC = 2 * Math.PI * 9.6;
  const ringCircles = (wrapper: ReturnType<typeof mountCard>) => (
    wrapper.findAll('[data-testid="card-status-ring"] svg > circle')
  );
  const dashNumbers = (dash: string | undefined) => (dash ?? '').split(' ').map(Number);

  it('8 个状态：每个都画出环，读屏/悬停文案就是原来的状态文字（含义不丢）', () => {
    const cases: Array<[AgentTask['status'], string, string]> = [
      ['TODO', 'todo', '待开始'],
      ['PENDING', 'todo', '等待依赖'],
      ['IN_PROGRESS', 'running', '进行中'],
      ['WAIT_REVIEW', 'review', '待验收'],
      ['REVIEWING', 'review', '验收中'],
      ['ON_HOLD', 'paused', '暂停'],
      ['DONE', 'done', '已完成'],
      ['CANCELLED', 'cancelled', '已取消'],
    ];
    for (const [status, tone, label] of cases) {
      const wrapper = mountCard(createTask({ id: 1, status }));
      const ring = wrapper.find('[data-testid="card-status-ring"]');
      expect(ring.exists(), status).toBe(true);
      expect(ring.classes(), status).toContain(`task-status-ring--${tone}`);
      expect(ring.attributes('role'), status).toBe('img');
      expect(ring.attributes('aria-label'), status).toBe(label);
      expect(ring.attributes('title'), status).toBe(label);
      // 原来的文字徽标确实不在了（不是「圆环 + 文字」两个都留）
      expect(wrapper.text(), status).not.toContain(label);
    }
  });

  it('等待依赖（PENDING）卡片显示等待图标，其他状态不显示', () => {
    const pendingCard = mountCard(createTask({ id: 10, status: 'PENDING' }));
    const icon = pendingCard.find('[data-testid="card-pending-icon"]');
    expect(icon.exists()).toBe(true);
    expect(icon.attributes('title')).toBe('等待依赖');

    const todoCard = mountCard(createTask({ id: 11, status: 'TODO' }));
    expect(todoCard.find('[data-testid="card-pending-icon"]').exists()).toBe(false);
    expect(todoCard.find('[data-testid="card-paused-icon"]').exists()).toBe(false);
  });

  it('暂停（ON_HOLD）卡片同时显示暂停图标与进度环', () => {
    const pausedCard = mountCard(createTask({ id: 12, status: 'ON_HOLD', stage_total: 4, stage_done: 2 }));
    const pausedIcon = pausedCard.find('[data-testid="card-paused-icon"]');
    expect(pausedIcon.exists()).toBe(true);
    expect(pausedIcon.attributes('title')).toBe('暂停');

    const ring = pausedCard.find('[data-testid="card-status-ring"]');
    expect(ring.exists()).toBe(true);
    expect(ring.classes()).toContain('task-status-ring--paused');
    expect(ring.attributes('aria-label')).toBe('暂停');
    // 同时保留进度分段环
    const ringSvgCircles = ring.findAll('svg circle');
    expect(ringSvgCircles).toHaveLength(2);
    expect(ringSvgCircles[0].attributes('stroke-dasharray')).toBeTruthy();
    expect(ringSvgCircles[1].attributes('stroke')).toBe('#16a34a');
  });

  it('进行中：分段进度环（总段数=步骤数，已完成绿色，进行中蓝色）', () => {
    const half = mountCard(createTask({ id: 2, status: 'IN_PROGRESS', stage_total: 4, stage_done: 2 }));
    const circles = ringCircles(half);
    expect(circles).toHaveLength(3);
    expect(circles[1].attributes('stroke')).toBe('#4ade80');
    expect(circles[2].attributes('stroke')).toBe('#16a34a');

    const zero = mountCard(createTask({ id: 3, status: 'IN_PROGRESS', stage_total: 4, stage_done: 0 }));
    expect(ringCircles(zero)).toHaveLength(2);
  });

  it('待开始：段数 = 节点数；拿不到节点数则回退旧虚线圆（不画空环）', () => {
    const three = mountCard(createTask({ id: 4, status: 'TODO', stage_total: 3, stage_done: 0 }));
    const [seg, gap] = dashNumbers(ringCircles(three)[0].attributes('stroke-dasharray'));
    expect(gap).toBeGreaterThan(0);
    expect(Math.round(CIRC / (seg + gap))).toBe(3);

    const legacy = mountCard(createTask({ id: 5, status: 'TODO' }));
    expect(ringCircles(legacy)[0].attributes('stroke-dasharray')).toBe('3.4 3.2');
  });

  it('待验收 / 验收中：卡片分段留间隔 + 深灰底轨，已完成段深绿、进行中段浅绿', () => {
    for (const status of ['WAIT_REVIEW', 'REVIEWING'] as const) {
      const card = mountCard(createTask({ id: 6, status, stage_total: 3, stage_done: 2 }));
      const circles = ringCircles(card);
      expect(circles, status).toHaveLength(3);
      const [seg, gap] = dashNumbers(circles[0].attributes('stroke-dasharray'));
      expect(gap, status).toBeGreaterThan(0);
      expect(Math.round(CIRC / (seg + gap)), status).toBe(3);
      expect(circles[0].attributes('opacity'), status).toBeUndefined();
      expect(circles[1].attributes('stroke'), status).toBe('#4ade80');
      expect(circles[2].attributes('stroke'), status).toBe('#16a34a');
      expect(dashNumbers(circles[2].attributes('stroke-dasharray')), status).toHaveLength(4);
    }

    const legacy = mountCard(createTask({ id: 7, status: 'WAIT_REVIEW' }));
    expect(ringCircles(legacy).map((c) => c.attributes('stroke-dasharray')).filter(Boolean)).toEqual([]);
  });
});
