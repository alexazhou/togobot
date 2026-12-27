import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { ref } from 'vue';
import zhCN from '../../locales/zh-CN.json';
import type { AgentTask } from '../../types';
import { useMobileTheme } from '../composables/useMobileTheme';

/**
 * #502 标准 1–5 的页面级判据（挂真页面，只把网络/运行时依赖替换掉）：
 * 分组可区分、分批不丢不重、空态/失败态可读、详情经路由直达、详情失败回退列表快照。
 *
 * 判据刻意避开「实现细节」：断言用户看得见的东西（行数、文案、路由、调用参数），
 * 不断言内部 ref 名。
 */

const getTeamTasks = vi.fn();
const getTaskDetail = vi.fn();
const createTask = vi.fn();

vi.mock('../../api', () => ({
  getTeamTasks: (...args: unknown[]) => getTeamTasks(...args),
  getTaskDetail: (...args: unknown[]) => getTaskDetail(...args),
  // #764：新建任务独立页提交走 PC 同一个 `createTask`（本文件只在「建完回到列表/详情」那条链路里用它）。
  createTask: (...args: unknown[]) => createTask(...args),
  // #613：任务详情会另拉事件时间线首屏；这里给个空页，避免测试去打真网络。
  getTaskEventsPage: () => Promise.resolve({ events: [], total: 0 }),
}));

/** #764：新建任务页会顺带拉一次团队目录（store 为空时）；详情页也走这条，统一给空目录。 */
vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: () => Promise.resolve([]),
  moveTaskToFolder: () => Promise.resolve(null),
}));

/**
 * 运行时状态做成**同一份且可改**：`teamId` 是 ref，可以在用例里直接改它来模拟
 * 「团队在别处被切换」——只有这样才验得出「任务列表跟着新团队重拉」，
 * 若 mock 成固定 ref，这类判据就永远恒绿。每条用例前由 `beforeEach` 复位成团队 2。
 */
vi.mock('../composables/useMobileRuntime', async () => {
  const { ref } = await import('vue');
  const state = {
    teamId: ref<number | null>(2),
    switchTeam: vi.fn(async (next: number) => {
      state.teamId.value = next;
    }),
  };
  return {
    useMobileRuntime: () => ({
      teamId: state.teamId,
      ready: ref(true),
      error: ref(''),
      switchTeam: state.switchTeam,
    }),
  };
});

vi.mock('../../realtime/selectors', () => ({
  useTeamAgents: () => ref([
    { id: 7, name: 'alice', i18n: {}, model: 'test-model', status: 'idle' },
    { id: 8, name: 'bob', i18n: {}, model: 'test-model', status: 'idle' },
  ]),
  // #764：新建任务页的负责人选择器用角色名做副标题（store 空则退化成只显示名字）。
  useRoleTemplates: () => ref([]),
}));

// eslint-disable-next-line import/first
import MobileTasksPage from '../pages/MobileTasksPage.vue';
// eslint-disable-next-line import/first
import { useMobileRuntime } from '../composables/useMobileRuntime';

/** 拿到被 mock 的同一份运行时状态（`useMobileRuntime()` 每次返回同一个 teamId ref）。 */
const runtime = useMobileRuntime() as unknown as {
  teamId: { value: number | null };
  switchTeam: ReturnType<typeof vi.fn>;
};

function makeTask(overrides: Partial<AgentTask> & Pick<AgentTask, 'id' | 'status' | 'title'>): AgentTask {
  return {
    team_id: 2,
    description: '',
    assignee_id: 7,
    creator_id: 7,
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

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

const mountedWrappers: Array<ReturnType<typeof mount>> = [];

async function mountPage(initialLocation = '/tasks', props: { taskId?: number } = {}) {
  const i18n = makeI18n();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/tasks', name: 'mobile-tasks', component: { template: '<div />' } },
      { path: '/tasks/:taskId(\\d+)', name: 'mobile-task-detail', component: { template: '<div />' } },
      { path: '/rooms', name: 'mobile-rooms', component: { template: '<div />' } },
    ],
  });
  await router.push(initialLocation);
  await router.isReady();

  const wrapper = mount(MobileTasksPage, {
    props,
    global: { plugins: [i18n, router] },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return { wrapper, router, t: i18n.global.t };
}

afterEach(() => {
  while (mountedWrappers.length > 0) {
    mountedWrappers.pop()?.unmount();
  }
});

beforeEach(() => {
  getTeamTasks.mockReset();
  getTaskDetail.mockReset();
  createTask.mockReset();
  runtime.teamId.value = 2;
  runtime.switchTeam.mockClear();
  // 主题是模块级状态，别的用例可能留下暗色；顶栏主题按钮的文案随它变，
  // 逐条用例先钉回亮色，断言才不会看别人的脸色。
  useMobileTheme().setMode('light');
});

describe('mobile 任务页 · 列表', () => {
  it('拉的是「含已结束」的全量：includeClosed=true、limit=后端上限（否则已结束分组永远是空的）', async () => {
    getTeamTasks.mockResolvedValue([]);
    await mountPage();
    expect(getTeamTasks).toHaveBeenCalledWith(2, true, 1000);
  });

  it('顶部分组 chips = 全部任务 + PC 看板五列（taskBoard.column.* 文案、真实条数），列表平铺不再分段', async () => {
    getTeamTasks.mockResolvedValue([
      makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做的事' }),
      makeTask({ id: 2, status: 'WAIT_REVIEW', title: '等验收的事' }),
      makeTask({ id: 3, status: 'DONE', title: '做完的事' }),
      makeTask({ id: 4, status: 'CANCELLED', title: '取消的事' }),
    ]);
    const { wrapper, t } = await mountPage();

    const chips = wrapper.findAll('.mx-filters__chip').map((chip) => chip.text().replace(/\s+/g, ''));
    expect(chips).toEqual([
      `${t('agent.taskFilterAll')}(4)`,
      `${t('taskBoard.column.todo')}(0)`,
      `${t('taskBoard.column.inProgress')}(1)`,
      `${t('taskBoard.column.review')}(1)`,
      `${t('taskBoard.column.done')}(1)`,
      `${t('taskBoard.column.cancelled')}(1)`,
    ]);
    // 分组只在上面这一排：下面平铺列表，不再有分组标题 / 组内空态
    expect(wrapper.find('.mx-tasks__group').exists()).toBe(false);
    const text = wrapper.text();
    expect(text).toContain(t('console.taskSummary', { count: 4 }));
    expect(text).toContain('在做的事');
    expect(text).toContain('等验收的事');
    expect(text).toContain('做完的事');
    expect(text).toContain('取消的事');
  });

  it('条数多时能翻到底，且不丢项不重复（55 条：先 30，点一次「显示更多」后 55）', async () => {
    const list = Array.from({ length: 55 }, (_, index) => makeTask({
      id: index + 1,
      status: 'IN_PROGRESS',
      title: `任务-${index + 1}`,
    }));
    getTeamTasks.mockResolvedValue(list);
    const { wrapper } = await mountPage();

    expect(wrapper.findAll('.mx-task-row')).toHaveLength(30);

    const more = wrapper.find('.mx-tasks__more');
    expect(more.exists()).toBe(true);
    await more.trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-task-row');
    expect(rows).toHaveLength(55);
    const titles = rows.map((row) => row.find('.mx-task-row__title').text());
    expect(new Set(titles).size).toBe(55);
    expect(wrapper.find('.mx-tasks__more').exists()).toBe(false);
  });

  it('滚动接近底部时自动加载更多（55 条：先 30，滚到底部附近自动变成 55）', async () => {
    getTeamTasks.mockResolvedValue(
      Array.from({ length: 55 }, (_, index) => makeTask({ id: index + 1, status: 'IN_PROGRESS', title: `任务-${index + 1}` })),
    );
    const { wrapper } = await mountPage();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(30);

    const body = wrapper.get('.mx-page__body');
    const el = body.element as HTMLElement;
    Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: 320, configurable: true });
    await body.trigger('scroll');

    expect(wrapper.findAll('.mx-task-row')).toHaveLength(55);
    expect(wrapper.find('.mx-tasks__more').exists()).toBe(false);
  });

  it('空态：没有任务时给明确提示，不白屏', async () => {
    getTeamTasks.mockResolvedValue([]);
    const { wrapper, t } = await mountPage();
    expect(wrapper.text()).toContain(t('console.noTasks'));
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(0);
  });

  it('失败态：接口失败有可读提示，并给出可点的重试（重试成功后正常渲染）', async () => {
    getTeamTasks.mockRejectedValueOnce(new Error('boom'));
    getTeamTasks.mockResolvedValueOnce([makeTask({ id: 1, status: 'IN_PROGRESS', title: '恢复后的任务' })]);

    const { wrapper, t } = await mountPage();
    expect(wrapper.text()).toContain(t('console.tasksLoadFailed'));

    const retry = wrapper.find('.mx-tasks__retry');
    expect(retry.exists()).toBe(true);
    await retry.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('恢复后的任务');
    expect(wrapper.text()).not.toContain(t('console.tasksLoadFailed'));
  });
});

describe('mobile 任务页 · 详情（路由级）', () => {
  it('深链 `/tasks/:id` 直达详情：拉详情接口并渲染标题/状态/执行人（标准 2、3）', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 5, status: 'IN_PROGRESS', title: '被深链的任务' })]);
    getTaskDetail.mockResolvedValue(makeTask({
      id: 5,
      status: 'IN_PROGRESS',
      title: '被深链的任务',
      description: '## 说明标题\n详细说明正文',
      reviewer_id: 8,
      current_owner_name: '李哥',
    }));

    const { wrapper, t } = await mountPage('/tasks/5', { taskId: 5 });

    expect(getTaskDetail).toHaveBeenCalledWith(5);
    expect(wrapper.find('.mx-page--detail').exists()).toBe(true);
    const text = wrapper.text();
    expect(text).toContain('被深链的任务');
    expect(text).toContain(t('agent.taskStatus.IN_PROGRESS'));
    expect(text).toContain('alice'); // 执行人（assignee_id=7）
    expect(text).toContain('bob'); // 验收人（reviewer_id=8）
    expect(text).toContain('详细说明正文');
    expect(text).not.toContain('## 说明标题'); // Markdown 符号不透传
    expect(text).toContain(t('agent.taskCreatedAtLabel'));
  });

  it('点列表行会跳到详情路由并带上正确的 taskId', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 42, status: 'IN_PROGRESS', title: '点进来的任务' })]);

    const { wrapper, router } = await mountPage();
    await wrapper.find('.mx-task-row').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('mobile-task-detail');
    expect(router.currentRoute.value.params.taskId).toBe('42');
  });

  it('路由参数变化（列表 → 详情）时会重新拉详情，不留上一次的内容', async () => {
    getTeamTasks.mockResolvedValue([
      makeTask({ id: 6, status: 'WAIT_REVIEW', title: '任务六' }),
      makeTask({ id: 9, status: 'DONE', title: '任务九' }),
    ]);
    getTaskDetail.mockImplementation(async (id: number) => makeTask({
      id,
      status: id === 9 ? 'DONE' : 'WAIT_REVIEW',
      title: `任务 ${id} 的详情`,
    }));

    const { wrapper } = await mountPage();
    await wrapper.setProps({ taskId: 6 });
    await flushPromises();
    expect(getTaskDetail).toHaveBeenLastCalledWith(6);
    expect(wrapper.text()).toContain('任务 6 的详情');

    await wrapper.setProps({ taskId: 9 });
    await flushPromises();
    expect(getTaskDetail).toHaveBeenLastCalledWith(9);
    expect(wrapper.text()).toContain('任务 9 的详情');
    expect(wrapper.text()).not.toContain('任务 6 的详情');
  });

  it('详情接口失败时回退到列表快照并给提示，不出现空白页或永久 loading（标准 2、4）', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 6, status: 'WAIT_REVIEW', title: '详情会挂的任务' })]);
    getTaskDetail.mockRejectedValue(new Error('detail down'));

    const { wrapper, t } = await mountPage('/tasks/6', { taskId: 6 });

    expect(wrapper.find('.mx-page--detail').exists()).toBe(true);
    const text = wrapper.text();
    expect(text).toContain('详情会挂的任务'); // 列表快照垫屏
    expect(text).toContain(t('agent.taskDetailLoadFailed')); // 明确提示
    expect(text).not.toContain(t('common.loading')); // 不是一直 loading
  });
});

describe('mobile 任务页 · 顶部分组 chips（与 PC 看板列同一套）', () => {
  const mixed = [
    makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做一' }),
    makeTask({ id: 2, status: 'IN_PROGRESS', title: '在做二' }),
    makeTask({ id: 3, status: 'WAIT_REVIEW', title: '等验收' }),
    makeTask({ id: 4, status: 'DONE', title: '做完了' }),
    makeTask({ id: 5, status: 'ON_HOLD', title: '暂停中' }),
  ];

  it('六档 chip 都渲染，括号里是该档真实条数（不是写死的数字）', async () => {
    getTeamTasks.mockResolvedValue(mixed);
    const { wrapper, t } = await mountPage();

    const chips = wrapper.findAll('.mx-filters__chip');
    // mixed：全部 5、待开始 0、进行中 3（2 进行中 + 1 暂停）、验收中 1、已完成 1、已取消 0
    expect(chips.map((chip) => chip.text().replace(/\s+/g, ''))).toEqual([
      `${t('agent.taskFilterAll')}(5)`,
      `${t('taskBoard.column.todo')}(0)`,
      `${t('taskBoard.column.inProgress')}(3)`,
      `${t('taskBoard.column.review')}(1)`,
      `${t('taskBoard.column.done')}(1)`,
      `${t('taskBoard.column.cancelled')}(0)`,
    ]);
    // 默认落在 all
    expect(chips[0].attributes('aria-pressed')).toBe('true');
  });

  it('点「进行中」：只显示该列的行（含暂停），条数与 chip 上的数字一致', async () => {
    getTeamTasks.mockResolvedValue(mixed);
    const { wrapper, router } = await mountPage();

    await wrapper.findAll('.mx-filters__chip')[2].trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-task-row');
    expect(rows).toHaveLength(3);
    // 列内排序 = PC sortColumnTasks（按创建时间倒序，同时间戳按 id 倒序）
    expect(rows.map((row) => row.find('.mx-task-row__title').text()))
      .toEqual(['暂停中', '在做二', '在做一']);
    expect(router.currentRoute.value.query.filter).toBe('inProgress');
  });

  it('点「验收中」：命中待验收/验收中两态（含 REVIEWING），不含其他状态', async () => {
    getTeamTasks.mockResolvedValue([...mixed, makeTask({ id: 6, status: 'REVIEWING', title: '验收中' })]);
    const { wrapper } = await mountPage();

    await wrapper.findAll('.mx-filters__chip')[3].trigger('click');
    await flushPromises();

    const titles = wrapper.findAll('.mx-task-row').map((row) => row.find('.mx-task-row__title').text());
    expect(titles).toEqual(['验收中', '等验收']);
  });

  it('带 ?filter=review 直达：进页面就是筛好的（深链/返回都能恢复）', async () => {
    getTeamTasks.mockResolvedValue(mixed);
    const { wrapper } = await mountPage('/tasks?filter=review');

    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);
    expect(wrapper.findAll('.mx-filters__chip')[3].attributes('aria-pressed')).toBe('true');
  });

  it('脏 query 与已废的旧档名（?filter=open / in_progress）都收敛到 all，不清空列表', async () => {
    getTeamTasks.mockResolvedValue(mixed);
    const { wrapper } = await mountPage('/tasks?filter=in_progress');
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(5);
    expect(wrapper.findAll('.mx-filters__chip')[0].attributes('aria-pressed')).toBe('true');

    const second = await mountPage('/tasks?filter=open');
    expect(second.wrapper.findAll('.mx-task-row')).toHaveLength(5);
  });

  it('分组为空要给「该分组下暂无任务」，不能复用「暂无任务」（那是真没数据）', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 1, status: 'DONE', title: '只有已完成' })]);
    const { wrapper, t } = await mountPage('/tasks?filter=todo');

    expect(wrapper.findAll('.mx-task-row')).toHaveLength(0);
    expect(wrapper.text()).toContain(t('agent.taskFilterEmpty'));
    expect(wrapper.text()).not.toContain(t('console.noTasks'));
    // chip 仍然在（用户能切回去），且数字是真实 0
    expect(wrapper.findAll('.mx-filters__chip')[1].text()).toContain('(0)');
  });

  it('只有 ON_HOLD 时：它落在「进行中」(1)，点开有 1 行（与 PC 看板列同口径）', async () => {
    getTeamTasks.mockResolvedValue([
      makeTask({ id: 446, status: 'ON_HOLD', title: '挂起的任务' }),
      makeTask({ id: 447, status: 'DONE', title: '已完成的任务' }),
    ]);
    const { wrapper, t } = await mountPage();

    const chips = wrapper.findAll('.mx-filters__chip');
    expect(chips[2].text()).toBe(`${t('taskBoard.column.inProgress')} (1)`);
    expect(chips[4].text()).toBe(`${t('taskBoard.column.done')} (1)`);

    await chips[2].trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);
    expect(wrapper.find('.mx-task-row__title').text()).toBe('挂起的任务');
  });

  it('真的没有任务时：不给筛选 chip（一排 0 会让人误以为筛掉了数据），照旧给「暂无任务」', async () => {
    getTeamTasks.mockResolvedValue([]);
    const { wrapper, t } = await mountPage();
    expect(wrapper.find('.mx-filters').exists()).toBe(false);
    expect(wrapper.text()).toContain(t('console.noTasks'));
  });

  it('加载中/失败时不渲染 chip（失败时一排 0 会掩盖真实错误）', async () => {
    getTeamTasks.mockRejectedValueOnce(new Error('boom'));
    const { wrapper, t } = await mountPage();
    expect(wrapper.text()).toContain(t('console.tasksLoadFailed'));
    expect(wrapper.find('.mx-filters').exists()).toBe(false);
  });

  it('进详情再返回，筛选条件不丢（返回后仍是 Review 档，行数仍是 1）', async () => {
    getTeamTasks.mockResolvedValue(mixed);
    getTaskDetail.mockImplementation(async (id: number) => makeTask({
      id,
      status: 'WAIT_REVIEW',
      title: '等验收',
    }));

    const { wrapper, router } = await mountPage('/tasks?filter=review');
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);

    await wrapper.find('.mx-task-row').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('mobile-task-detail');

    router.back();
    await flushPromises();
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('mobile-tasks');
    expect(router.currentRoute.value.query.filter).toBe('review');
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);
    expect(wrapper.findAll('.mx-filters__chip')[3].attributes('aria-pressed')).toBe('true');
  });

  it('切档会把分批游标归零（否则新档超过一屏时会沿用上一档的「显示更多」进度）', async () => {
    // 40 条里 35 条进行中、5 条已完成；「全部任务」首屏 30、点一次到 40，
    // 切到「进行中」必须回到 30 行（而不是沿用上一档已展开的 40）。
    const many = Array.from({ length: 40 }, (_, index) => makeTask({
      id: index + 1,
      status: index < 35 ? 'IN_PROGRESS' : 'DONE',
      title: `任务-${index + 1}`,
    }));
    getTeamTasks.mockResolvedValue(many);
    const { wrapper } = await mountPage();

    expect(wrapper.findAll('.mx-task-row')).toHaveLength(30);
    await wrapper.find('.mx-tasks__more').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(40);

    await wrapper.findAll('.mx-filters__chip')[2].trigger('click');
    await flushPromises();
    await flushPromises();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(30);
    expect(wrapper.find('.mx-tasks__more').text()).toContain('5');
  });
});

describe('mobile 任务页 · 分组只在顶上（列表平铺）', () => {
  it('当前分组为空：给「该分组下暂无任务」，不能复用「暂无任务」（那是真没数据）', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 1, status: 'DONE', title: '做完的事' })]);
    const { wrapper, t } = await mountPage('/tasks?filter=review');

    expect(wrapper.text()).toContain(t('agent.taskFilterEmpty'));
    expect(wrapper.text()).not.toContain(t('console.noTasks'));
    expect(wrapper.find('.mx-tasks__group').exists()).toBe(false);
    expect(wrapper.find('.mx-tasks').exists()).toBe(false);
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(0);
  });

  it('不再有上下两套分组：列表里没有分组标题 / 组内空态，只有上面那排 chips', async () => {
    getTeamTasks.mockResolvedValue([
      makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做的事' }),
      makeTask({ id: 2, status: 'DONE', title: '做完的事' }),
    ]);
    const { wrapper } = await mountPage();

    expect(wrapper.findAll('.mx-tasks__group')).toHaveLength(0);
    expect(wrapper.findAll('.mx-tasks__group-title')).toHaveLength(0);
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(2);
  });

  it('i18n：两侧语言包都带 PC 列分组的列名（taskBoard.column.*）', async () => {
    const zh = (await import('../../locales/zh-CN.json')).default as Record<string, Record<string, unknown>>;
    const en = (await import('../../locales/en.json')).default as Record<string, Record<string, unknown>>;
    const zhColumn = (zh.taskBoard as { column: Record<string, string> }).column;
    const enColumn = (en.taskBoard as { column: Record<string, string> }).column;
    for (const key of ['todo', 'inProgress', 'review', 'done', 'cancelled']) {
      expect(typeof zhColumn[key], key).toBe('string');
      expect(typeof enColumn[key], key).toBe('string');
    }
    expect(typeof zh.agent.taskFilterAll).toBe('string');
    expect(typeof en.agent.taskFilterAll).toBe('string');
  });

  it('i18n 收敛：#509 之后不再存在 taskListActiveCount 这个键（两侧语言包同源）', async () => {
    const zh = (await import('../../locales/zh-CN.json')).default as Record<string, Record<string, unknown>>;
    const en = (await import('../../locales/en.json')).default as Record<string, Record<string, unknown>>;
    expect(zh.agent.taskListActiveCount).toBeUndefined();
    expect(en.agent.taskListActiveCount).toBeUndefined();
    expect(typeof zh.agent.taskListOpenCount).toBe('string');
    expect(typeof en.agent.taskListOpenCount).toBe('string');
    // #515 新增的 chip 文案键：两侧都必须有，否则英文界面会掉回 key 名
    expect(typeof zh.agent.taskFilterOpen).toBe('string');
    expect(typeof en.agent.taskFilterOpen).toBe('string');
  });
});

describe('mobile 任务页 · 合并头部（#510）', () => {
  it('标题、条数、筛选 chips、新建任务与搜索入口收在同一个 header 里；没有团队切换，也没有主题切换按钮', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做的事' })]);
    const { wrapper, t } = await mountPage();

    // 不再有独立的顶栏：只剩一个头部。
    expect(wrapper.find('.mx-topbar').exists()).toBe(false);
    const header = wrapper.find('.mx-tasks__header');
    expect(header.exists()).toBe(true);

    // 合并后的头部：标题 + 条数 + 筛选 chips + 主题按钮都在这一个元素里。
    expect(header.find('.mx-page__title').text()).toBe(t('console.taskListTitle'));
    expect(header.find('.mx-page__subtitle').text()).toBe(t('console.taskSummary', { count: 1 }));
    expect(header.find('.mx-filters').exists()).toBe(true);
    expect(header.findAll('.mx-filters__chip')).toHaveLength(6);

    const labels = header.findAll('button').map((button) => button.attributes('aria-label'));
    // #775：头部的主题切换按钮已去掉（主题切换只在消息页顶栏那颗与设置页「主题」项）。
    expect(labels).not.toContain(t('topbar.switchToDark'));
    expect(wrapper.find('.mx-theme-btn').exists()).toBe(false);
    // #764：新建任务入口就在这一排（与搜索并排）。
    expect(labels).toContain(t('agent.taskCreateButton'));
    expect(labels).toContain(t('taskBoard.searchPlaceholder'));
    // 团队切换整个不渲染（不只是置灰/收起）；聊天室搜索与新建聊天室也不渲染。
    expect(labels).not.toContain(t('topbar.selectTeam'));
    expect(labels).not.toContain(t('console.searchRoomsPlaceholder'));
    expect(labels).not.toContain(t('room.newRoom'));
    expect(wrapper.find('.mx-topbar__team').exists()).toBe(false);
    expect(wrapper.find('.mx-topbar__menu').exists()).toBe(false);
  });

  it('头部只有一道下边框：标题条与筛选条之间不再各画一条分隔线', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做的事' })]);
    const { wrapper } = await mountPage();

    // chips 在 header 内部，而不是 header 之后的兄弟节点。
    const header = wrapper.find('.mx-tasks__header');
    expect(header.find('.mx-filters').exists()).toBe(true);
    expect(wrapper.findAll('.mx-page__header')).toHaveLength(1);
  });

  it('团队在别处被切换后，任务列表仍跟着新团队 id 重拉（数据跟着团队走）', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做的事' })]);
    const { wrapper } = await mountPage();
    expect(getTeamTasks).toHaveBeenLastCalledWith(2, true, 1000);

    // 模拟在会话列表页切了团队：运行时 teamId 变 3，任务页要跟着重拉。
    runtime.teamId.value = 3;
    await flushPromises();

    expect(getTeamTasks).toHaveBeenLastCalledWith(3, true, 1000);
    wrapper.unmount();
  });

  it('搜索与 PC 对齐：默认右上角显示搜索按钮，点击弹出搜索框，支持标题与 #编号匹配及关闭收起', async () => {
    getTeamTasks.mockResolvedValue([
      makeTask({ id: 635, status: 'DONE', title: '访问认证（一）：后端 auth 接口' }),
      makeTask({ id: 634, status: 'DONE', title: '房间隐藏前端' }),
      makeTask({ id: 12, status: 'IN_PROGRESS', title: 'Auth 登录弹窗' }),
    ]);
    const { wrapper, router, t } = await mountPage();

    // 默认收起搜索框，右上角显示搜索按钮
    expect(wrapper.find('[data-testid="mobile-tasks-search"]').exists()).toBe(false);
    await wrapper.get('[data-testid="mobile-tasks-search-open"]').trigger('click');
    await flushPromises();

    const searchInput = wrapper.get('[data-testid="mobile-tasks-search"]');
    expect(searchInput.attributes('placeholder')).toBe(t('taskBoard.searchPlaceholder'));

    // 1. 关键词（大小写不敏感）：命中 635 与 12
    await searchInput.setValue('AUTH');
    await flushPromises();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(2);
    expect(router.currentRoute.value.query.q).toBe('AUTH');

    const chips = wrapper.findAll('.mx-filters__chip').map((chip) => chip.text().replace(/\s+/g, ''));
    expect(chips).toEqual([
      `${t('agent.taskFilterAll')}(2)`,
      `${t('taskBoard.column.todo')}(0)`,
      `${t('taskBoard.column.inProgress')}(1)`,
      `${t('taskBoard.column.review')}(0)`,
      `${t('taskBoard.column.done')}(1)`,
      `${t('taskBoard.column.cancelled')}(0)`,
    ]);

    // 2. 切分组保留搜索词
    await wrapper.findAll('.mx-filters__chip')[4]!.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ filter: 'done', q: 'AUTH' });
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);
    expect(wrapper.find('.mx-task-row__title').text()).toContain('访问认证');

    // 3. #编号精确匹配（切回全部）
    await wrapper.findAll('.mx-filters__chip')[0]!.trigger('click');
    await flushPromises();
    await searchInput.setValue('#634');
    await flushPromises();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);
    expect(wrapper.find('.mx-task-row__title').text()).toBe('房间隐藏前端');

    // 4. 搜索无结果提示
    await searchInput.setValue('不存在的关键词');
    await flushPromises();
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(0);
    expect(wrapper.text()).toContain(t('agent.taskFilterEmpty'));

    // 5. 关闭按钮清空搜索并收起搜索框
    await wrapper.get('[data-testid="mobile-tasks-search-close"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-tasks-search"]').exists()).toBe(false);
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(3);
    expect(router.currentRoute.value.query.q).toBeUndefined();
  });

  it('从详情返回 / 深链带 ?q= 时自动恢复搜索关键词', async () => {
    getTeamTasks.mockResolvedValue([
      makeTask({ id: 635, status: 'DONE', title: '访问认证' }),
      makeTask({ id: 634, status: 'DONE', title: '房间隐藏' }),
    ]);
    const { wrapper } = await mountPage('/tasks?q=635');
    const searchInput = wrapper.get('[data-testid="mobile-tasks-search"]');
    expect((searchInput.element as HTMLInputElement).value).toBe('635');
    expect(wrapper.findAll('.mx-task-row')).toHaveLength(1);
    expect(wrapper.find('.mx-task-row__title').text()).toBe('访问认证');
  });
});

describe('mobile 任务页 · 新建任务入口（#764）', () => {
  it('头部「＋」打开新建任务页（列表被替换），创建成功后关页并跳到新任务详情，返回列表能看到它', async () => {
    getTeamTasks.mockResolvedValue([makeTask({ id: 1, status: 'IN_PROGRESS', title: '在做的事' })]);
    const created = makeTask({ id: 500, status: 'TODO', title: '手机端建的新任务' });
    createTask.mockResolvedValue(created);
    const { wrapper, router } = await mountPage();

    await wrapper.get('[data-testid="mobile-tasks-create-open"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="mx-task-create-page"]').exists()).toBe(true);
    // 新建页整页替换列表（不是浮在列表上的弹层）
    expect(wrapper.find('.mx-tasks').exists()).toBe(false);

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('手机端建的新任务');
    await wrapper.get('[data-test="mx-task-create-submit"]').trigger('click');
    await flushPromises();

    expect(createTask).toHaveBeenCalledWith(2, {
      title: '手机端建的新任务',
      description: '',
      priority: 'NORMAL',
      stages: [{ owner_id: 7, node_type: 'EXECUTION' }],
      folder_id: null,
    });
    // 关掉新建页 + 跳到新任务详情（与 PC 看板「建完就选中新任务」对齐）
    expect(wrapper.find('[data-test="mx-task-create-page"]').exists()).toBe(false);
    expect(router.currentRoute.value.name).toBe('mobile-task-detail');
    expect(router.currentRoute.value.params.taskId).toBe('500');

    // 新任务已并进本地列表（返回列表就看到；不重拉接口）
    expect(getTeamTasks).toHaveBeenCalledTimes(1);
    const titles = wrapper.findAll('.mx-task-row__title').map((item) => item.text());
    expect(titles).toContain('手机端建的新任务');
    expect(titles).toHaveLength(2);
  });

  it('空列表与失败态里「＋」也在（这两种状态恰恰最需要建新任务），搜索按钮仍只在有数据时出现', async () => {
    getTeamTasks.mockResolvedValue([]);
    const empty = await mountPage();
    expect(empty.wrapper.find('[data-testid="mobile-tasks-create-open"]').exists()).toBe(true);
    expect(empty.wrapper.find('[data-testid="mobile-tasks-search-open"]').exists()).toBe(false);

    getTeamTasks.mockRejectedValue(new Error('boom'));
    const failed = await mountPage();
    expect(failed.wrapper.find('[data-testid="mobile-tasks-create-open"]').exists()).toBe(true);
    expect(failed.wrapper.find('[data-testid="mobile-tasks-search-open"]').exists()).toBe(false);
  });
});
