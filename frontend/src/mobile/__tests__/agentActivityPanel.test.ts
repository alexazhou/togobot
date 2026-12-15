import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { readFileSync } from 'node:fs';
import { flushPromises, mount } from '@vue/test-utils';
import MobileAgentActivityPanel from '../components/agent/MobileAgentActivityPanel.vue';
import i18n from '../../i18n';
import type { AgentActivity } from '../../types';

const AGENT_ID = 7;

const getAgentActivitiesPageMock = vi.fn();
const superviseAgentMock = vi.fn();
const realtimeActivitiesRef = ref<AgentActivity[]>([]);

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  getAgentActivitiesPage: (...args: unknown[]) => getAgentActivitiesPageMock(...args),
  superviseAgent: (...args: unknown[]) => superviseAgentMock(...args),
}));

vi.mock('../../realtime/selectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../realtime/selectors')>()),
  useAgentActivities: () => realtimeActivitiesRef,
}));

function activity(id: number): AgentActivity {
  return {
    id,
    agent_id: AGENT_ID,
    team_id: 1,
    activity_type: 'tool_call',
    status: 'succeeded',
    title: '',
    detail: 'read_file',
    started_at: '2026-12-09 01:00:00',
    duration_ms: 800,
    metadata: { tool_name: 'read_file' },
  };
}

/** #572：向上翻页必须由**用户输入**证明（touchstart + 手指下移的 touchmove）。 */
function fireTouch(el: HTMLElement, type: 'touchstart' | 'touchmove', clientY: number): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, 'touches', { value: [{ clientY }] });
  el.dispatchEvent(event);
}

/** 模拟一次「手指往下拉」（看更早内容）。 */
function pullUpOnce(el: HTMLElement): void {
  fireTouch(el, 'touchstart', 100);
  fireTouch(el, 'touchmove', 140);
}

beforeEach(() => {
  vi.clearAllMocks();
  realtimeActivitiesRef.value = [];
});

describe('运行活动面板', () => {
  it('按 id 升序排列；向上滚动到顶部时自动带上最旧 id 翻页并去重', async () => {
    const first = Array.from({ length: 20 }, (_, index) => activity(100 + index));
    // 第二页故意把第一页最旧一条（100）再发一次，模拟翻页边界重发
    const second = [activity(100), activity(80), activity(79)];
    getAgentActivitiesPageMock
      .mockResolvedValueOnce({ activities: first, hasMore: true })
      .mockResolvedValueOnce({ activities: second, hasMore: false });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID, teamId: 1 },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(getAgentActivitiesPageMock).toHaveBeenNthCalledWith(1, AGENT_ID, { limit: 20 });
    expect(wrapper.findAll('.mx-activity')).toHaveLength(20);

    // 模拟用户向上拉：先有一次上拉输入（#572：翻页意图只由输入事件证明），再从 scrollTop=200 滚到顶部
    const scrollEl = wrapper.find('.mx-activity-scroll').element as HTMLElement;
    Object.defineProperty(scrollEl, 'scrollTop', { writable: true, value: 200 });
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    pullUpOnce(scrollEl);
    scrollEl.scrollTop = 0;
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    await flushPromises();

    expect(getAgentActivitiesPageMock).toHaveBeenNthCalledWith(2, AGENT_ID, { limit: 20, beforeId: 100 });
    expect(wrapper.findAll('.mx-activity')).toHaveLength(22);
  });

  it('一次上拉到顶只翻一页；随后 scroll 抖不动不再连环翻页（#572）', async () => {
    const first = Array.from({ length: 20 }, (_, index) => activity(100 + index));
    const second = Array.from({ length: 20 }, (_, index) => activity(80 - index));
    const third = Array.from({ length: 20 }, (_, index) => activity(60 - index));
    getAgentActivitiesPageMock
      .mockResolvedValueOnce({ activities: first, hasMore: true })
      .mockResolvedValueOnce({ activities: second, hasMore: true })
      .mockResolvedValueOnce({ activities: third, hasMore: true });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID, teamId: 1 },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    const scrollEl = wrapper.find('.mx-activity-scroll').element as HTMLElement;
    Object.defineProperty(scrollEl, 'scrollTop', { writable: true, value: 200 });
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    pullUpOnce(scrollEl);
    scrollEl.scrollTop = 0;
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    await flushPromises();
    expect(getAgentActivitiesPageMock).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('.mx-activity')).toHaveLength(40);

    // 惯性 / 程序性把位置反复打回顶部区间（无新的用户输入）：不该再翻第二页。
    for (const top of [980, 24, 0, 12, 0]) {
      scrollEl.scrollTop = top;
      await wrapper.find('.mx-activity-scroll').trigger('scroll');
      await flushPromises();
    }
    expect(getAgentActivitiesPageMock).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('.mx-activity')).toHaveLength(40);

    // 用户重新拉一次 ⇒ 才有下一页。
    pullUpOnce(scrollEl);
    scrollEl.scrollTop = 0;
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    await flushPromises();
    expect(getAgentActivitiesPageMock).toHaveBeenCalledTimes(3);
    expect(getAgentActivitiesPageMock).toHaveBeenNthCalledWith(3, AGENT_ID, { limit: 20, beforeId: 61 });
  });

  it('没有用户输入、只改 scrollTop 到顶部不会触发翻页（#572）', async () => {
    const first = Array.from({ length: 20 }, (_, index) => activity(100 + index));
    getAgentActivitiesPageMock
      .mockResolvedValueOnce({ activities: first, hasMore: true })
      .mockResolvedValue({ activities: [activity(80)], hasMore: false });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID, teamId: 1 },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    const scrollEl = wrapper.find('.mx-activity-scroll').element as HTMLElement;
    Object.defineProperty(scrollEl, 'scrollTop', { writable: true, value: 200 });
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    scrollEl.scrollTop = 0;
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    await flushPromises();

    expect(getAgentActivitiesPageMock).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll('.mx-activity')).toHaveLength(20);
  });

  it('「加载更早」提示是**高度恒定的常驻槽位**，出现/消失都不改列表高度（#572）', async () => {
    const first = Array.from({ length: 20 }, (_, index) => activity(100 + index));
    let resolveSecond: (value: { activities: AgentActivity[]; hasMore: boolean }) => void = () => {};
    getAgentActivitiesPageMock
      .mockResolvedValueOnce({ activities: first, hasMore: true })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID, teamId: 1 },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    // 空闲时槽位就在（只是没字）—— 不是 v-if 插入/抽走，所以不会把列表顶一下
    const slot = wrapper.find('.mx-activity-loading-older');
    expect(slot.exists()).toBe(true);
    expect(slot.text()).toBe('');

    const scrollEl = wrapper.find('.mx-activity-scroll').element as HTMLElement;
    Object.defineProperty(scrollEl, 'scrollTop', { writable: true, value: 200 });
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    pullUpOnce(scrollEl);
    scrollEl.scrollTop = 0;
    await wrapper.find('.mx-activity-scroll').trigger('scroll');
    await flushPromises();

    // 加载中：同一个元素原地填字
    const loadingSlot = wrapper.find('.mx-activity-loading-older');
    expect(loadingSlot.exists()).toBe(true);
    expect(loadingSlot.text()).toContain('加载更早');

    resolveSecond({ activities: [activity(80)], hasMore: false });
    await flushPromises();
    expect(wrapper.find('.mx-activity-loading-older').exists()).toBe(true);
    expect(wrapper.find('.mx-activity-loading-older').text()).toBe('');
    expect(wrapper.findAll('.mx-activity')).toHaveLength(21);
  });

  it('提示槽位高度写死（不靠内容撑高），且不是 v-if 条件渲染（#572）', () => {
    const source = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');
    expect(source).toMatch(/\.mx-activity-loading-older\s*\{[^}]*height:\s*\d+px/);
    expect(source).toMatch(/<p class="mx-activity-loading-older">/);
    expect(source).not.toMatch(/<p v-if="[^"]*" class="mx-activity-loading-older"/);
  });

  it('加载失败显示可读错误与重试按钮，重试会重新请求', async () => {
    getAgentActivitiesPageMock
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ activities: [activity(1)], hasMore: false });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('Agent 活动加载失败。');
    await wrapper.find('.mx-agent-panel__retry').trigger('click');
    await flushPromises();

    expect(getAgentActivitiesPageMock).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('.mx-activity')).toHaveLength(1);
  });

  it('真空结果给的是空态文案，不是错误也不是空白', async () => {
    getAgentActivitiesPageMock.mockResolvedValue({ activities: [], hasMore: false });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('暂无活动记录。');
    expect(wrapper.find('.mx-agent-panel__retry').exists()).toBe(false);
  });

  it('实时推送的新活动与状态更新按升序合并到底部，且过滤 agent_state', async () => {
    getAgentActivitiesPageMock.mockResolvedValue({
      activities: [{ ...activity(10), status: 'started' }],
      hasMore: false,
    });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID },
      global: { plugins: [i18n] },
    });
    await flushPromises();
    expect(wrapper.find('.mx-activity').attributes('data-status')).toBe('started');

    realtimeActivitiesRef.value = [
      { ...activity(10), status: 'succeeded' },
      { ...activity(11), activity_type: 'llm_infer', status: 'started' },
      { ...activity(12), activity_type: 'agent_state', status: 'succeeded' },
    ];
    await flushPromises();

    const rows = wrapper.findAll('.mx-activity');
    expect(rows).toHaveLength(2);
    expect(rows[0].attributes('data-status')).toBe('succeeded');
    expect(rows[1].attributes('data-type')).toBe('llm_infer');
  });

  it('底部输入框支持向 Agent 发送指令并在成功后清空草稿', async () => {
    getAgentActivitiesPageMock.mockResolvedValue({ activities: [], hasMore: false });
    superviseAgentMock.mockResolvedValue({ room_id: 99 });

    const wrapper = mount(MobileAgentActivityPanel, {
      props: { agentId: AGENT_ID, teamId: 1 },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    const textarea = wrapper.find('.mx-composer__input');
    await textarea.setValue('请先跑一遍单测');
    await wrapper.find('.mx-composer__send').trigger('click');
    await flushPromises();

    expect(superviseAgentMock).toHaveBeenCalledWith(AGENT_ID, '请先跑一遍单测', true, []);
    expect((textarea.element as HTMLTextAreaElement).value).toBe('');
  });

  it('模型推理行保持单行并在空间不足时压缩中间模型徽标', () => {
    const source = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');
    expect(source).toMatch(
      /\.mx-activity\[data-type='llm_infer'\]\s*:deep\(\.agent-activity-item__row\)\s*\{[^}]*flex-wrap:\s*nowrap/,
    );
    expect(source).toMatch(
      /\.mx-activity\[data-type='llm_infer'\]\s*:deep\(\.agent-activity-item__chip\)\s*\{[^}]*flex:\s*0 1 auto/,
    );
  });

  it('思考条目在手机端保持单行：按 data-type 定向覆盖 flex-wrap（#537）', () => {
    const source = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');
    expect(source).toMatch(
      /\.mx-activity\[data-type='reasoning'\]\s*:deep\(\.agent-activity-item__row\)\s*\{[^}]*flex-wrap:\s*nowrap/,
    );
  });

  it('面板不再给活动行整体 flex-wrap（#579）：行内换行交给共用组件（nowrap + 单行省略）', () => {
    const source = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');
    // 原来这条 blanket wrap（#514 起）会把 execute_bash 的 --bash-description 长摘要顶到第二行；
    // 删掉后手机端与桌面一致：`.agent-activity-item__row` 基础 nowrap + summary 单行省略。
    // `--message` 的换行来自共用组件自己的规则，不在本文件。
    expect(source).not.toMatch(/\.mx-activity\s*:deep\(\.agent-activity-item__row\)\s*\{/);
  });

  it('思考条目只保留首行 💭 标记，不对续行做悬挂缩进', () => {
    const panel = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');
    expect(panel).not.toMatch(/--reasoning-mark-width/);
    expect(panel).not.toMatch(/text-indent/);
  });
});
