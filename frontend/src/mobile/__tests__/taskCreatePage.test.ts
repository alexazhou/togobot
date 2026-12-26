import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import { clearRuntimeStore } from '../../realtime/runtimeStore';
import type { AgentInfo, AgentTask, TaskFolder } from '../../types';

/**
 * #764 手机端「新建协作任务」独立页（对齐 PC `AgentTaskCreateModal`）。
 *
 * 判据只咬用户看得见 / 发得出去的东西：
 * - 字段与 PC 同一套口径（第 1 步固定 `EXECUTION`、步骤名空白不进 payload、未选目录传 `null`、
 *   只有选了才带 `depends_on` / `hold_on_create`）；
 * - 缺必填项时提交按钮不可点、点了也不打接口；
 * - 失败提示用后端 message，取不到回落 `agent.taskCreateFailed`；
 * - 各种子选择页能来回切，返回键先退回表单再退出整页。
 */

const createTask = vi.fn();
const getTeamTaskFolders = vi.fn();
const loadRoleTemplates = vi.fn().mockResolvedValue([]);

vi.mock('../../api', () => ({
  createTask: (...args: unknown[]) => createTask(...args),
}));

vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: (...args: unknown[]) => getTeamTaskFolders(...args),
  moveTaskToFolder: () => Promise.resolve(null),
}));

vi.mock('../../realtime/runtimeActions', () => ({
  loadRoleTemplates: () => loadRoleTemplates(),
}));

vi.mock('../../realtime/selectors', async () => {
  const { ref } = await import('vue');
  const roleTemplates = ref([]);
  return { useRoleTemplates: () => roleTemplates };
});

// eslint-disable-next-line import/first
const MobileTaskCreatePage = (await import('../components/tasks/MobileTaskCreatePage.vue')).default;

function makeAgents(): AgentInfo[] {
  return [
    { id: 7, name: 'alice', status: 'idle', i18n: {} } as unknown as AgentInfo,
    { id: 8, name: 'bob', status: 'idle', i18n: {} } as unknown as AgentInfo,
  ];
}

const FOLDERS: TaskFolder[] = [
  { id: 1, team_id: 2, name: 'v0.8 迭代', parent_id: null, created_at: null, updated_at: null },
  { id: 2, team_id: 2, name: '前端优化', parent_id: 1, created_at: null, updated_at: null },
];

function makeExistingTask(overrides: Partial<AgentTask> & Pick<AgentTask, 'id' | 'status' | 'title'>): AgentTask {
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
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
}

const mountedWrappers: Array<ReturnType<typeof mount>> = [];

async function mountPage(options: {
  agents?: AgentInfo[];
  tasks?: AgentTask[];
  teamId?: number | null;
} = {}) {
  const i18n = makeI18n();
  const wrapper = mount(MobileTaskCreatePage, {
    props: {
      teamId: options.teamId === undefined ? 2 : options.teamId,
      agents: options.agents ?? makeAgents(),
      tasks: options.tasks ?? [],
    },
    global: { plugins: [i18n] },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return { wrapper, t: i18n.global.t };
}

function submitButton(wrapper: ReturnType<typeof mount>) {
  return wrapper.get('[data-test="mx-task-create-submit"]');
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRuntimeStore();
  getTeamTaskFolders.mockResolvedValue(FOLDERS);
});

afterEach(() => {
  while (mountedWrappers.length > 0) {
    mountedWrappers.pop()?.unmount();
  }
});

describe('MobileTaskCreatePage · 必填与最小 payload', () => {
  it('只填标题就能建：裁掉首尾空格、第 1 步固定 EXECUTION、空步骤名不进 payload、未选目录传 null', async () => {
    const created = makeExistingTask({ id: 901, status: 'TODO', title: '修一下登录' });
    createTask.mockResolvedValue(created);
    const { wrapper } = await mountPage();

    // 标题为空时提交不可点（PC 同口径 `canSubmit`），点了也不打接口。
    expect(submitButton(wrapper).attributes('disabled')).toBeDefined();
    await submitButton(wrapper).trigger('click');
    await flushPromises();
    expect(createTask).not.toHaveBeenCalled();

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('  修一下登录  ');
    expect(submitButton(wrapper).attributes('disabled')).toBeUndefined();

    await submitButton(wrapper).trigger('click');
    await flushPromises();

    expect(createTask).toHaveBeenCalledWith(2, {
      title: '修一下登录',
      description: '',
      priority: 'NORMAL',
      stages: [{ owner_id: 7, node_type: 'EXECUTION' }],
      folder_id: null,
    });
    expect(wrapper.emitted('created')).toEqual([[created]]);
  });

  it('任务说明整段提交（含换行），提交中按钮禁用并显示「创建中…」', async () => {
    let resolveCreate: (task: AgentTask) => void = () => undefined;
    createTask.mockImplementation(() => new Promise<AgentTask>((resolve) => { resolveCreate = resolve; }));
    const { wrapper, t } = await mountPage();

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('写文档');
    await wrapper.get('[data-test="mx-task-create-description"]').setValue('第一行\n第二行');
    await submitButton(wrapper).trigger('click');
    await flushPromises();

    expect(createTask.mock.calls[0][1].description).toBe('第一行\n第二行');
    expect(submitButton(wrapper).text()).toBe(t('agent.taskCreateSubmitting'));
    expect(wrapper.get('[data-test="mx-task-create-submit"]').attributes('disabled')).toBeDefined();

    resolveCreate(makeExistingTask({ id: 902, status: 'TODO', title: '写文档' }));
    await flushPromises();
    expect(wrapper.emitted('created')).toHaveLength(1);
  });
});

describe('MobileTaskCreatePage · 步骤链', () => {
  it('加一步默认「验收」且未选负责人时不可提交；选人 + 改类型 + 填名字后按顺序进 payload', async () => {
    createTask.mockResolvedValue(makeExistingTask({ id: 903, status: 'TODO', title: '多步任务' }));
    const { wrapper, t } = await mountPage();

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('多步任务');
    // 第 1 步没有删除按钮（与 PC 一致：只有 index>0 才可删）。
    expect(wrapper.find('[data-test="mx-task-create-stage-remove-0"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="mx-task-create-stage-0"]').text())
      .toContain(t('agent.taskStageTypeExecution'));

    await wrapper.get('[data-test="mx-task-create-add-stage"]').trigger('click');
    const stage1 = wrapper.get('[data-test="mx-task-create-stage-1"]');
    expect(stage1.text()).toContain(t('agent.taskStageTypeReview'));
    expect(stage1.text()).toContain(t('agent.taskCreateStageOwnerPlaceholder'));
    // 第 2 步还没选人 → 依旧不可提交
    expect(submitButton(wrapper).attributes('disabled')).toBeDefined();

    // 选负责人（子选择页 → 点成员 → 自动退回表单）
    await wrapper.get('[data-test="mx-task-create-stage-owner-1"]').trigger('click');
    await wrapper.get('[data-test="mx-task-create-agent-8"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="mx-task-create-agent-8"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="mx-task-create-stage-owner-1"]').text()).toContain('bob');

    // 第 2 步类型改成「执行」
    await wrapper.get('[data-test="mx-task-create-stage-type-1"]').trigger('click');
    await wrapper.get('[data-test="mx-task-create-stage-type-execution"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="mx-task-create-stage-1"]').text())
      .toContain(t('agent.taskStageTypeExecution'));

    await wrapper.get('[data-test="mx-task-create-stage-name-1"]').setValue('  前端联调  ');
    await submitButton(wrapper).trigger('click');
    await flushPromises();

    expect(createTask.mock.calls[0][1].stages).toEqual([
      { owner_id: 7, node_type: 'EXECUTION' },
      { owner_id: 8, node_type: 'EXECUTION', name: '前端联调' },
    ]);
  });

  it('第 2 步可删除回 1 步；第 1 步的步骤类型不给改（固定执行）', async () => {
    createTask.mockResolvedValue(makeExistingTask({ id: 904, status: 'TODO', title: '删步任务' }));
    const { wrapper } = await mountPage();

    await wrapper.get('[data-test="mx-task-create-add-stage"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-stage-1"]').exists()).toBe(true);
    // 第 1 步没有「类型」选择按钮，只有固定文案
    expect(wrapper.find('[data-test="mx-task-create-stage-type-0"]').exists()).toBe(false);

    await wrapper.get('[data-test="mx-task-create-stage-remove-1"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-stage-1"]').exists()).toBe(false);

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('删步任务');
    await submitButton(wrapper).trigger('click');
    await flushPromises();
    expect(createTask.mock.calls[0][1].stages).toEqual([{ owner_id: 7, node_type: 'EXECUTION' }]);
  });
});

describe('MobileTaskCreatePage · 优先级 / 目录 / 高级选项', () => {
  it('优先级与所属目录：选完回显在行上，payload 带 priority 与 folder_id', async () => {
    createTask.mockResolvedValue(makeExistingTask({ id: 905, status: 'TODO', title: '带目录的任务' }));
    const { wrapper, t } = await mountPage();

    expect(wrapper.get('[data-test="mx-task-create-priority"]').text()).toContain(t('agent.taskPriority.NORMAL'));
    expect(wrapper.get('[data-test="mx-task-create-folder"]').text()).toContain(t('taskFolder.moveToRoot'));

    await wrapper.get('[data-test="mx-task-create-priority"]').trigger('click');
    await wrapper.get('[data-test="mx-task-create-priority-high"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="mx-task-create-priority"]').text()).toContain(t('agent.taskPriority.HIGH'));

    // 目录选择页：根目录 + 团队目录（子目录带缩进）
    await wrapper.get('[data-test="mx-task-create-folder"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-folder-root"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="mx-task-create-folder-1"]').text()).toContain('v0.8 迭代');
    // 子目录按层级缩进（与任务详情的目录选择同一套树形展开）；`text()` 会裁首尾空白，取 textContent 看原始缩进
    expect(wrapper.get('[data-test="mx-task-create-folder-2"]').element.textContent).toContain('\u3000前端优化');
    await wrapper.get('[data-test="mx-task-create-folder-2"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="mx-task-create-folder"]').text()).toContain('前端优化');

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('带目录的任务');
    await submitButton(wrapper).trigger('click');
    await flushPromises();

    const [, payload] = createTask.mock.calls[0];
    expect(payload.priority).toBe('HIGH');
    expect(payload.folder_id).toBe(2);
    // 目录取过一次就落缓存（与详情页同一份 store），不重复请求
    expect(getTeamTaskFolders).toHaveBeenCalledTimes(1);
  });

  it('高级选项：依赖候选排除已取消任务，勾选进 depends_on；勾搁置带 hold_on_create + note', async () => {
    createTask.mockResolvedValue(makeExistingTask({ id: 906, status: 'PENDING', title: '有依赖的任务' }));
    const { wrapper } = await mountPage({
      tasks: [
        makeExistingTask({ id: 900, status: 'DONE', title: '前置任务' }),
        makeExistingTask({ id: 901, status: 'CANCELLED', title: '已取消的任务' }),
      ],
    });

    // 高级选项默认收起
    expect(wrapper.find('[data-test="mx-task-create-hold"]').exists()).toBe(false);
    await wrapper.get('[data-test="mx-task-create-advanced"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-hold"]').exists()).toBe(true);

    // 依赖多选：只列非 CANCELLED 的任务
    await wrapper.get('[data-test="mx-task-create-depends"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-dep-900"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="mx-task-create-dep-901"]').exists()).toBe(false);
    await wrapper.get('[data-test="mx-task-create-dep-900"]').trigger('click');
    await wrapper.get('.mx-cell-action--primary').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="mx-task-create-depends"]').text()).toContain('#900');

    // 搁置：开开关后才出现「搁置原因」输入
    expect(wrapper.find('[data-test="mx-task-create-hold-note"]').exists()).toBe(false);
    await wrapper.get('[data-test="mx-task-create-hold"]').trigger('click');
    await wrapper.get('[data-test="mx-task-create-hold-note"]').setValue('  等接口就绪  ');

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('有依赖的任务');
    await submitButton(wrapper).trigger('click');
    await flushPromises();

    const [, payload] = createTask.mock.calls[0];
    expect(payload.depends_on).toEqual([900]);
    expect(payload.hold_on_create).toBe(true);
    expect(payload.note).toBe('等接口就绪');
  });

  it('没有依赖候选时不给多选入口，只给「没有匹配的任务」提示', async () => {
    const { wrapper, t } = await mountPage({ tasks: [] });
    await wrapper.get('[data-test="mx-task-create-advanced"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-depends"]').exists()).toBe(false);
    expect(wrapper.text()).toContain(t('agent.taskCreateDependsEmpty'));
  });
});

describe('MobileTaskCreatePage · 错误与边界', () => {
  it('提交失败：优先显示后端 message；message 为空时回落通用文案', async () => {
    createTask.mockRejectedValueOnce(new Error('标题重复'));
    const { wrapper, t } = await mountPage();

    await wrapper.get('[data-test="mx-task-create-title"]').setValue('失败一次');
    await submitButton(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="mx-task-create-error"]').text()).toBe('标题重复');
    expect(wrapper.emitted('created')).toBeUndefined();

    createTask.mockRejectedValueOnce(new Error('   '));
    await submitButton(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="mx-task-create-error"]').text()).toBe(t('agent.taskCreateFailed'));
  });

  it('没有可分配的在职成员：给提示、禁用加步骤、也提交不了', async () => {
    const { wrapper, t } = await mountPage({
      agents: [{ id: 9, name: 'ghost', status: 'idle', employ_status: 'OFF_BOARD', i18n: {} } as unknown as AgentInfo],
    });

    expect(wrapper.text()).toContain(t('agent.taskCreateNoAgents'));
    await wrapper.get('[data-test="mx-task-create-title"]').setValue('没人在');
    expect(wrapper.get('[data-test="mx-task-create-add-stage"]').attributes('disabled')).toBeDefined();
    expect(submitButton(wrapper).attributes('disabled')).toBeDefined();
    await submitButton(wrapper).trigger('click');
    await flushPromises();
    expect(createTask).not.toHaveBeenCalled();
  });

  it('返回键：子选择页里先退回表单（不退出整页），表单态再点才 emit close', async () => {
    const { wrapper } = await mountPage();

    await wrapper.get('[data-test="mx-task-create-priority"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-priority-high"]').exists()).toBe(true);

    await wrapper.get('[data-test="mx-task-create-back"]').trigger('click');
    expect(wrapper.find('[data-test="mx-task-create-priority-high"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="mx-task-create-title"]').exists()).toBe(true);
    expect(wrapper.emitted('close')).toBeUndefined();

    await wrapper.get('[data-test="mx-task-create-back"]').trigger('click');
    expect(wrapper.emitted('close')).toEqual([[]]);
  });

  it('成员是异步来的：打开时还没成员，成员到了要补上第 1 步默认负责人（与 PC 取 activeAgents[0] 同口径）', async () => {
    const { wrapper } = await mountPage({ agents: [] });
    await wrapper.get('[data-test="mx-task-create-title"]').setValue('迟到的成员');
    expect(submitButton(wrapper).attributes('disabled')).toBeDefined();

    await wrapper.setProps({ agents: makeAgents() });
    await flushPromises();
    expect(submitButton(wrapper).attributes('disabled')).toBeUndefined();
  });
});
