import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import i18n from '../../i18n';
import MobileAgentCardPage from '../pages/MobileAgentCardPage.vue';
import type { AgentActivity, AgentDetail, AgentTask } from '../../types';

/**
 * #570：手机端 Agent 卡片页「任务」tab 的条目 → 任务详情。
 *
 * 判据取「用户看得见的东西」：点条目后**路由真的到了 `mobile-task-detail` 且 taskId 正确**，
 * 返回后**还在「任务」tab**（而不是掉回默认的「运行活动」）。
 * 路由用**真的 vue-router（memory history）**跑，不用 mock —— 只有真路由才验得出
 * 「当前历史记录被改写成 `?tab=tasks`」这件事，mock 掉就把本单最核心的那一步跳过了。
 */
const AGENT_ID = 7;

const getAgentDetailMock = vi.fn();
const getAgentActivitiesPageMock = vi.fn();
const getAgentTasksMock = vi.fn();
const getAgentMemoriesMock = vi.fn();
const getAvailableToolsMock = vi.fn();
const getAvailableSkillsMock = vi.fn();
const getFrontendConfigMock = vi.fn();
const updateAgentPropertiesMock = vi.fn();

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  getAgentDetail: (...args: unknown[]) => getAgentDetailMock(...args),
  getAgentActivitiesPage: (...args: unknown[]) => getAgentActivitiesPageMock(...args),
  getAgentTasks: (...args: unknown[]) => getAgentTasksMock(...args),
  getAgentMemories: (...args: unknown[]) => getAgentMemoriesMock(...args),
  getAvailableTools: (...args: unknown[]) => getAvailableToolsMock(...args),
  getAvailableSkills: (...args: unknown[]) => getAvailableSkillsMock(...args),
  getFrontendConfig: (...args: unknown[]) => getFrontendConfigMock(...args),
  updateAgentProperties: (...args: unknown[]) => updateAgentPropertiesMock(...args),
}));

function detail(overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    id: AGENT_ID,
    name: 'mock_dev',
    i18n: {},
    employee_number: 3,
    role_template_id: 12,
    model: 'gpt-5-codex@openai',
    team_id: 1,
    status: 'active',
    allow_tools: null,
    allow_skills: [],
    exec_env: 'container',
    current_container_id: null,
    container_count: 0,
    containers: [],
    ...overrides,
  };
}

function activity(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 101,
    agent_id: AGENT_ID,
    team_id: 1,
    activity_type: 'llm_infer',
    status: 'succeeded',
    title: '',
    detail: '',
    started_at: '2026-12-09 01:00:00',
    duration_ms: 1200,
    metadata: {},
    ...overrides,
  };
}

function task(overrides: Partial<AgentTask> & Pick<AgentTask, 'id' | 'status' | 'title'>): AgentTask {
  return {
    team_id: 1,
    description: '',
    assignee_id: AGENT_ID,
    creator_id: 6,
    reviewer_id: null,
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-09 01:00:00',
    updated_at: '2026-12-09 02:00:00',
    ...overrides,
  } as AgentTask;
}

/** 未完成两条 + 已完成一条（两段都要能点，不能只做一段）。 */
const TASKS: AgentTask[] = [
  // 更新时间有意错开，「按最近更新排序」下 901 排第一（顺序确定，断言才不靠猜）
  task({ id: 901, status: 'IN_PROGRESS', title: '未完成甲', updated_at: '2026-12-09 03:00:00' }),
  task({ id: 902, status: 'TODO', title: '未完成乙', updated_at: '2026-12-09 02:00:00' }),
  task({ id: 903, status: 'DONE', title: '已完成丙' }),
];

/** 卡片页是本页要验的真组件；详情页与列表页只占位（本单不动它们）。 */
const DetailStub = defineComponent({ template: '<div class="stub-detail" />' });

async function mountHost(initialLocation: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/rooms', name: 'mobile-rooms', component: DetailStub },
      {
        path: '/agents/:agentId(\\d+)',
        name: 'mobile-agent-card',
        component: MobileAgentCardPage,
        props: (route) => ({ agentId: Number(route.params.agentId) }),
      },
      { path: '/tasks/:taskId(\\d+)', name: 'mobile-task-detail', component: DetailStub },
    ],
  });
  await router.push(initialLocation);
  await router.isReady();

  const Host = defineComponent({ template: '<RouterView />' });
  const wrapper = mount(Host, { global: { plugins: [i18n, router] } });
  await flushPromises();
  return { wrapper, router };
}

beforeEach(() => {
  vi.clearAllMocks();
  getAgentDetailMock.mockResolvedValue(detail());
  getAgentActivitiesPageMock.mockResolvedValue({ activities: [activity()], hasMore: false });
  getAgentTasksMock.mockResolvedValue(TASKS);
  getAgentMemoriesMock.mockResolvedValue([]);
  getAvailableToolsMock.mockResolvedValue([]);
  getAvailableSkillsMock.mockResolvedValue([]);
  getFrontendConfigMock.mockResolvedValue({ model_slots: [], available_models: [] });
});

describe('#570 Agent 卡片页任务条目 → 任务详情', () => {
  it('未完成段的条目点进去就是任务详情，taskId 正确', async () => {
    const { wrapper, router } = await mountHost(`/agents/${AGENT_ID}`);
    await wrapper.findAll('.mx-agent-tabs__tab')[1].trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-agent-task__row');
    expect(rows).toHaveLength(3);

    await rows[0].trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('mobile-task-detail');
    expect(router.currentRoute.value.params.taskId).toBe('901');
  });

  it('已完成段的条目同样可点（两段都接，不是只接一段）', async () => {
    const { wrapper, router } = await mountHost(`/agents/${AGENT_ID}`);
    await wrapper.findAll('.mx-agent-tabs__tab')[1].trigger('click');
    await flushPromises();

    const closedRow = wrapper.find('.mx-agent-task__row[data-task-id="903"]');
    expect(closedRow.exists()).toBe(true);

    await closedRow.trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('mobile-task-detail');
    expect(router.currentRoute.value.params.taskId).toBe('903');
  });

  it('详情返回后还在「任务」tab（当前历史记录被盖上 ?tab=tasks，不掉回「运行活动」）', async () => {
    const { wrapper, router } = await mountHost(`/agents/${AGENT_ID}`);
    await wrapper.findAll('.mx-agent-tabs__tab')[1].trigger('click');
    await flushPromises();

    await wrapper.findAll('.mx-agent-task__row')[1].trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('mobile-task-detail');

    router.back();
    await flushPromises();
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('mobile-agent-card');
    expect(router.currentRoute.value.query.tab).toBe('tasks');

    // 卡片页被重建后仍落在「任务」tab，且任务列表真的渲染出来了
    const tabs = wrapper.findAll('.mx-agent-tabs__tab');
    expect(tabs[1].attributes('aria-selected')).toBe('true');
    expect(wrapper.find('.mx-agent-task__row').exists()).toBe(true);
  });

  it('`?tab=` 值不认识就落回默认的「运行活动」（手写 URL 不留空屏）', async () => {
    const { wrapper } = await mountHost(`/agents/${AGENT_ID}?tab=not-a-tab`);

    expect(wrapper.findAll('.mx-agent-tabs__tab')[0].attributes('aria-selected')).toBe('true');
    expect(getAgentActivitiesPageMock).toHaveBeenCalled();
    expect(getAgentTasksMock).not.toHaveBeenCalled();
  });

  it('每一行都是整行可点的 button，并带 › 可点性提示', async () => {
    const { wrapper } = await mountHost(`/agents/${AGENT_ID}`);
    await wrapper.findAll('.mx-agent-tabs__tab')[1].trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-agent-task__row');
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.element.tagName).toBe('BUTTON');
      expect(row.attributes('type')).toBe('button');
      expect(row.find('.mx-agent-task__chevron').text()).toBe('›');
    }
  });
});
