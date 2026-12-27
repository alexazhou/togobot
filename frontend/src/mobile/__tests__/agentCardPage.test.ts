import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MobileAgentCardPage from '../pages/MobileAgentCardPage.vue';
import i18n from '../../i18n';
import { applyRealtimeEvent, seedRoleTemplates } from '../../realtime/runtimeStore';
import type { AgentActivity, AgentDetail, AgentMemory, AgentTask } from '../../types';

/**
 * Agent 活动卡片页面（#514）。
 *
 * 只 mock 外部世界：后端接口与路由。面板组件、i18n、视图映射全用真的——
 * 这样断言的是「页面真的按 tab 接线」，而不是「我给每个面板都写了 v-if」。
 *
 * 三条关键行为：
 * 1. 默认落在「运行活动」，且五个 tab 都在（需求 1/2）；
 * 2. 未点开的面板不发请求，点过一次之后再切回来不重复请求（懒挂载 + 保活）；
 * 3. 详情失败只显示一行错误，不渲染空面板（避免「空白卡片」被读成「没有数据」）。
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
/** #583：手机端属性面板要显示模板**名字**，为此会拉一次角色模板列表。 */
const getRoleTemplatesMock = vi.fn();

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
  getRoleTemplates: (...args: unknown[]) => getRoleTemplatesMock(...args),
}));

const pushMock = vi.fn();
const backMock = vi.fn();
const replaceMock = vi.fn();

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock, back: backMock, replace: replaceMock }),
  // #570：卡片页初始化时读 `route.query.tab`（从任务详情返回要落回「任务」tab）。
  useRoute: () => ({ query: {} }),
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
    allow_skills: ['skill-creator'],
    exec_env: 'container',
    current_container_id: 'a1b2c3d4e5f6',
    container_count: 1,
    containers: [
      {
        record_id: 11,
        agent_id: AGENT_ID,
        container_name: 'ta514',
        container_id: 'a1b2c3d4e5f6',
        image: 'ubuntu:24.04',
        state: 'running',
        is_entered: true,
        created_at: '2026-12-09T01:00:00',
      },
    ],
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

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 900,
    team_id: 1,
    title: '手机端 Agent 活动卡片',
    description: '',
    assignee_id: AGENT_ID,
    creator_id: 6,
    reviewer_id: 8,
    status: 'IN_PROGRESS',
    priority: 'HIGH',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-09 01:00:00',
    updated_at: '2026-12-09 02:00:00',
    ...overrides,
  };
}

function memory(overrides: Partial<AgentMemory> = {}): AgentMemory {
  return {
    id: 5,
    team_id: 1,
    agent_id: AGENT_ID,
    title: '变异的等价性',
    summary: '删守卫可能等价',
    content: '正文',
    star_level: 'summary',
    status: 'active',
    tags: ['变异'],
    created_at: '2026-12-09 01:00:00',
    updated_at: '2026-12-09 01:10:00',
    ...overrides,
  };
}

function mountPage() {
  return mount(MobileAgentCardPage, {
    props: { agentId: AGENT_ID },
    global: { plugins: [i18n] },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // #583：realtime store 是模块级单例，模板列表必须每条用例自己铺一遍，否则上一条的残留会串味。
  seedRoleTemplates([]);
  getRoleTemplatesMock.mockResolvedValue([
    {
      id: 12,
      name: 'frontend_engineer',
      i18n: {
        display_name: { 'zh-CN': '前端工程师', en: 'Frontend Engineer' },
      },
    },
  ]);
  getAgentDetailMock.mockResolvedValue(detail());
  getAgentActivitiesPageMock.mockResolvedValue({ activities: [activity()], hasMore: false });
  getAgentTasksMock.mockResolvedValue([task()]);
  getAgentMemoriesMock.mockResolvedValue([memory()]);
  getAvailableToolsMock.mockResolvedValue([
    { name: 'read_file', category: 'fs', description: '' },
    { name: 'execute_bash', category: 'exec', description: '' },
  ]);
  getAvailableSkillsMock.mockResolvedValue([
    { name: 'skill-creator', is_builtin: true },
  ]);
  getFrontendConfigMock.mockResolvedValue({
    model_slots: [{ key: 'primary', label: 'Primary', model: 'gpt-5-codex@openai' }],
    available_models: [{ model: 'gpt-5-codex@openai', provider: 'openai', label: 'gpt-5-codex' }],
  });
  updateAgentPropertiesMock.mockImplementation(async (_id: number, payload: Record<string, unknown>) =>
    detail(payload as Partial<AgentDetail>),
  );
});

describe('Agent 活动卡片页', () => {
  it('五个维度都在，默认落在「运行活动」并渲染真实活动', async () => {
    const wrapper = mountPage();
    await flushPromises();

    const tabs = wrapper.findAll('.mx-agent-tabs__tab');
    expect(tabs.map((tab) => tab.text())).toEqual(['运行活动', '任务', '记忆', '属性', '容器']);
    expect(tabs[0].attributes('aria-selected')).toBe('true');

    expect(getAgentDetailMock).toHaveBeenCalledWith(AGENT_ID);
    expect(getAgentActivitiesPageMock).toHaveBeenCalledWith(AGENT_ID, { limit: 20 });
    expect(wrapper.find('.agent-activity-item__title').text()).toBe('模型推理');
    expect(wrapper.find('.agent-activity-item__state').attributes('data-status')).toBe('succeeded');
  });

  it('未点开的面板不发请求；点开后切回来不重复请求（懒挂载 + 保活）', async () => {
    const wrapper = mountPage();
    await flushPromises();

    expect(getAgentTasksMock).not.toHaveBeenCalled();
    expect(getAgentMemoriesMock).not.toHaveBeenCalled();

    await wrapper.findAll('.mx-agent-tabs__tab')[1].trigger('click');
    await flushPromises();
    expect(getAgentTasksMock).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('手机端 Agent 活动卡片');

    await wrapper.findAll('.mx-agent-tabs__tab')[0].trigger('click');
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[1].trigger('click');
    await flushPromises();
    // 切回来不再请求：面板是 v-show 保活的，重新挂载会把后端刷三遍
    expect(getAgentTasksMock).toHaveBeenCalledTimes(1);
    expect(getAgentActivitiesPageMock).toHaveBeenCalledTimes(1);
  });

  it('属性面板展示模型/模板，且「不限工具」与「手动空选」显示不同', async () => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    const text = wrapper.text();
    // #583：模板显示名字（口径同 PC：displayName(template)），不再是「模板 #id」。
    expect(text).toContain('前端工程师');
    expect(text).not.toContain('模板 #12');
    expect(text).toContain('gpt-5-codex@openai');
    // allow_tools = null ⇒ 自动；allow_skills = ['skill-creator'] ⇒ 手动 + 数量 1（不内联展开）
    expect(wrapper.findAll('.mx-props__mode').map((node) => node.text())).toEqual(['自动', '手动']);
    expect(wrapper.findAll('.mx-props__count').map((chip) => chip.text())).toEqual(['1']);
    expect(wrapper.find('[data-test="props-tools-edit-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="props-skills-edit-row"]').exists()).toBe(true);
  });

  it('#583：手机端自己补拉角色模板列表，并按 id 显示模板名字', async () => {
    const wrapper = mountPage();
    await flushPromises();
    // 面板懒挂载：没点开「属性」tab 之前不该去要模板列表
    expect(getRoleTemplatesMock).not.toHaveBeenCalled();

    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    expect(getRoleTemplatesMock).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('前端工程师');
  });

  it('#583：模板列表里查不到该 id 时退回「模板 #id」，不留空白', async () => {
    getRoleTemplatesMock.mockResolvedValue([
      { id: 99, name: 'other', i18n: { display_name: { 'zh-CN': '别的模板' } } },
    ]);
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('模板 #12');
    expect(wrapper.text()).not.toContain('别的模板');
  });

  it('#583：模板列表请求失败不影响属性面板，仍退回「模板 #id」', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    getRoleTemplatesMock.mockRejectedValue(new Error('network down'));
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    expect(getRoleTemplatesMock).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('模板 #12');
    expect(wrapper.find('[data-test="props-save-btn"]').exists()).toBe(true);
    errorSpy.mockRestore();
  });

  it('手动但是一条没选（空数组）时，计数显示真实的 0', async () => {
    getAgentDetailMock.mockResolvedValue(detail({ allow_tools: [], allow_skills: [] }));
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    expect(wrapper.findAll('.mx-props__mode').map((node) => node.text())).toEqual(['手动', '手动']);
    expect(wrapper.findAll('.mx-props__count').map((chip) => chip.text())).toEqual(['0', '0']);
  });

  it('容器面板显示执行环境与容器行，不渲染 PC 的四列表格', async () => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[4].trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('容器');
    expect(wrapper.find('.mx-env__value').text()).toBe('容器');
    const row = wrapper.find('.mx-container');
    expect(row.text()).toContain('ta514');
    expect(row.text()).toContain('a1b2c3d4e5f6');
    expect(row.text()).toContain('ubuntu:24.04');
    expect(wrapper.find('table').exists()).toBe(false);
  });

  it('记忆面板显示星标、归档态与更新时间的真实数据', async () => {
    getAgentMemoriesMock.mockResolvedValue([
      memory(),
      memory({ id: 6, title: '旧结论', status: 'archived', star_level: 'none', tags: [] }),
    ]);
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[2].trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-memory');
    expect(rows).toHaveLength(2);
    // #763：星标改单颗 ★（档位不再用星的数量表达，改由 data-star-level 上金/银配色区分）
    expect(rows[0].find('.mx-memory__star').text()).toBe('★');
    expect(rows[0].find('.mx-memory__star').attributes('data-star-level')).toBe('summary');
    expect(rows[1].find('.mx-memory__star').exists()).toBe(false);
    expect(rows[1].find('.mx-memory__archived').text()).toBe('已归档');
    expect(rows[0].attributes('data-archived')).toBe('false');
  });

  /**
   * #758：Operator 截图 483 —— 星标原先夹在内容与 › 箭头之间（行右侧），和 PC 不一致。
   * PC 端 `agent-memory-card__star` 在标题左侧同一行，手机端也照此摆放。
   * 守的是「星标在标题前」这个位置关系本身：挪回右侧 or 换到别的容器都会红。
   */
  it('记忆行的星标在标题前（对齐 PC），不在行右侧', async () => {
    getAgentMemoriesMock.mockResolvedValue([
      memory(),
      memory({ id: 6, title: '只标标题档', star_level: 'title' }),
      memory({ id: 7, title: '旧结论', status: 'archived', star_level: 'none', tags: [] }),
    ]);
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[2].trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-memory');
    expect(rows).toHaveLength(3);

    // 星标与标题同在 main 列的第一行，且星标在前、标题在后（同一行 = 同一个 flex 容器）
    const head = rows[0].find('.mx-menu-row__main .mx-memory__head');
    expect(head.exists()).toBe(true);
    const headChildren = Array.from(head.element.children);
    expect(headChildren).toHaveLength(2);
    expect(headChildren[0].className).toContain('mx-memory__star');
    expect(headChildren[0].textContent).toBe('★');
    expect(headChildren[1].className).toContain('mx-menu-row__label');
    expect(headChildren[1].textContent).toContain('变异的等价性');

    // 档位改由 data-star-level 表达（#763：金黄/银灰的配色挂在它上面），两档都是同一颗 ★
    const titleHead = rows[1].find('.mx-menu-row__main .mx-memory__head');
    expect(titleHead.find('.mx-memory__star').text()).toBe('★');
    expect(titleHead.find('.mx-memory__star').attributes('data-star-level')).toBe('title');

    // 行右侧只剩归档标记与 › 箭头，不再出现星标；摘要/标题/归档标记都不丢
    for (const row of rows) {
      expect(row.find('.mx-menu-row__right .mx-memory__star').exists()).toBe(false);
      expect(row.find('.mx-menu-row__right .mx-menu-row__chevron').exists()).toBe(true);
      expect(row.find('.mx-menu-row__main .mx-menu-row__sub').exists()).toBe(true);
    }
    expect(rows[2].find('.mx-menu-row__right .mx-memory__archived').text()).toBe('已归档');
    expect(rows[2].find('.mx-memory__star').exists()).toBe(false);
  });

  /**
   * #763：Operator「应该是金星和银星，不是两颗星」—— 列表行与详情页星标 kv 都改**单颗 ★**，
   * 档位靠 `data-star-level` 上的金/银配色区分（配色本身由源码级守卫
   * `mobileMemoryStarGoldSilver.test.ts` 守，这里守渲染出来的 DOM 口径）。
   * 守两件事：① 两处都是单颗星、页面上不再出现 `★★`；② 颜色之外还有一条文本通道
   * （`aria-label`/`title` 走 PC 同一批文案键），否则读屏/色弱读者拿不到档位。
   */
  it('记忆星标：列表行与详情 kv 都是单颗 ★，档位挂 data-star-level 并带档位文案', async () => {
    getAgentMemoriesMock.mockResolvedValue([
      memory(),
      memory({ id: 6, title: '只标标题档', star_level: 'title' }),
    ]);
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[2].trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.mx-memory');
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.find('.mx-memory__star').text())).toEqual(['★', '★']);
    expect(wrapper.text()).not.toContain('★★');

    const summaryStar = rows[0].find('.mx-memory__star');
    const titleStar = rows[1].find('.mx-memory__star');
    expect(summaryStar.attributes('data-star-level')).toBe('summary');
    expect(titleStar.attributes('data-star-level')).toBe('title');
    expect(summaryStar.attributes('role')).toBe('img');
    expect(summaryStar.attributes('aria-label')).toBe('Agent 已加星：标题和概要会注入提示词');
    expect(summaryStar.attributes('title')).toBe('Agent 已加星：标题和概要会注入提示词');
    expect(titleStar.attributes('aria-label')).toBe('Agent 已加星：标题会注入提示词');

    // 详情子页的星标 kv 同口径（同样是单颗星 + data-star-level + 档位文案）
    await rows[0].find('.mx-mem-row').trigger('click');
    await flushPromises();
    const kvStar = wrapper.find('.mx-kv-row .mx-memory__star');
    expect(kvStar.exists()).toBe(true);
    expect(kvStar.text()).toBe('★');
    expect(kvStar.attributes('data-star-level')).toBe('summary');
    expect(kvStar.attributes('role')).toBe('img');
    expect(kvStar.attributes('aria-label')).toBe('Agent 已加星：标题和概要会注入提示词');
  });

  it('详情失败只显示一行错误，不渲染任何面板', async () => {
    getAgentDetailMock.mockRejectedValue(new Error('boom'));
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.text()).toContain('Agent 信息加载失败。');
    expect(wrapper.find('.mx-activity').exists()).toBe(false);
    expect(getAgentActivitiesPageMock).not.toHaveBeenCalled();
  });

  it('返回走浏览器历史；没有上一页时回列表页（深链不把人留在空屏）', async () => {
    const originalLength = window.history.length;
    const wrapper = mountPage();
    await flushPromises();

    // 有上一页（正常路径：从聊天页点进来）⇒ router.back()
    Object.defineProperty(window.history, 'length', { configurable: true, value: 2 });
    await wrapper.find('.mx-back').trigger('click');
    expect(backMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).not.toHaveBeenCalled();

    // 没有上一页（深链直接打开）⇒ 回列表页，而不是退出应用
    Object.defineProperty(window.history, 'length', { configurable: true, value: 1 });
    await wrapper.find('.mx-back').trigger('click');
    expect(backMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenCalledWith({ name: 'mobile-rooms' });

    Object.defineProperty(window.history, 'length', { configurable: true, value: originalLength });
  });

  it('属性面板支持修改工具模式/工具列表并保存', async () => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    // 切到工具模式二级页并选「手动」
    await wrapper.find('[data-test="props-tools-mode-row"]').trigger('click');
    const manualBtn = wrapper.findAll('.mx-pick-row').find((b) => b.text().includes('手动'));
    expect(manualBtn).toBeDefined();
    await manualBtn!.trigger('click');

    // 打开工具多选二级页并勾选 read_file
    await wrapper.find('[data-test="props-tools-edit-row"]').trigger('click');
    const readFileBtn = wrapper.findAll('.mx-pick-row').find((b) => b.text().includes('read_file'));
    expect(readFileBtn).toBeDefined();
    await readFileBtn!.trigger('click');
    await wrapper.find('.mx-cell-action--primary').trigger('click');

    // 保存
    await wrapper.find('[data-test="props-save-btn"]').trigger('click');
    await flushPromises();

    expect(updateAgentPropertiesMock).toHaveBeenCalledWith(AGENT_ID, {
      model: 'gpt-5-codex@openai',
      allow_tools: ['read_file'],
      allow_skills: ['skill-creator'],
      avatar: null,
    });
  });

  it('属性模型选择页按自动/系统槽位/供应商分组展示', async () => {
    const wrapper = mountPage();
    await flushPromises();
    await wrapper.findAll('.mx-agent-tabs__tab')[3].trigger('click');
    await flushPromises();

    await wrapper.find('[data-test="props-model-row"]').trigger('click');
    const titles = wrapper.findAll('.mx-set-section__title').map((node) => node.text());
    expect(titles).toContain('系统槽位');
    expect(titles).toContain('供应商 · openai');
  });

  it('头部展示活动绿点与只读上下文进度条，并随实时事件更新', async () => {
    getAgentDetailMock.mockResolvedValue(detail({
      status: 'active',
      context_usage: {
        used_tokens: 50000,
        limit_tokens: 100000,
        compact_trigger_tokens: 85000,
        context_window_tokens: 128000,
        ratio: 0.5,
      },
    }));

    const wrapper = mountPage();
    await flushPromises();

    // 活动绿点、上下文标签与进度条
    expect(wrapper.find('.mx-agent-card__dot--active').exists()).toBe(true);
    expect(wrapper.find('.mx-agent-card__context-label').exists()).toBe(true);
    expect(wrapper.find('.mx-agent-card__context-track').exists()).toBe(true);
    expect((wrapper.find('.mx-agent-card__context-fill').element as HTMLElement).style.width).toBe('50%');

    // WS 推送上下文更新与状态变为空闲
    applyRealtimeEvent({
      type: 'agent_context_usage',
      teamId: 1,
      agentId: AGENT_ID,
      contextUsage: {
        used_tokens: 90000,
        limit_tokens: 100000,
        compact_trigger_tokens: 85000,
        context_window_tokens: 128000,
        ratio: 0.9,
      },
    });
    applyRealtimeEvent({
      type: 'agent_status',
      teamId: 1,
      agentId: AGENT_ID,
      agentName: 'mock_dev',
      status: 'idle',
    });
    await flushPromises();

    expect((wrapper.find('.mx-agent-card__context-fill').element as HTMLElement).style.width).toBe('90%');
    expect(wrapper.find('.mx-agent-card__context-track').attributes('data-tier')).toBe('danger');
    expect(wrapper.find('.mx-agent-card__dot').exists()).toBe(false);
  });
});
