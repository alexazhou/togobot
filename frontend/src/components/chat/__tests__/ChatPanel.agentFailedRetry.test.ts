import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import type { AgentStatus, RoomState } from '../../../types';
import ChatPanel from '../ChatPanel.vue';

const mockStatuses = ref<Record<number, AgentStatus | null>>({});
const { getAgentErrorMessageMock } = vi.hoisted(() => ({
  getAgentErrorMessageMock: vi.fn<(agentId: number) => Promise<string | null>>(),
}));

vi.mock('../../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api')>();
  return {
    ...actual,
    getAgentErrorMessage: getAgentErrorMessageMock,
  };
});

vi.mock('../../../composables/useChatComposerResize', () => ({
  useChatComposerResize: () => ({
    composerDividerDragging: ref(false),
    chatLayoutStyle: ref({}),
    composerStyle: ref({}),
    startResize: vi.fn(),
  }),
}));

vi.mock('../../../realtime/selectors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../realtime/selectors')>();
  return {
    ...actual,
    useAgentStatus: (agentId: { value: number | null }) => ({
      get value() {
        const id = agentId.value;
        return id === null ? null : (mockStatuses.value[id] ?? null);
      },
    }),
  };
});

function makeI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN },
  });
}

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: 1,
    team_id: 2,
    room_name: '控制房间',
    i18n: {},
    room_type: 'private',
    state: 'idle',
    tags: ['CONTROL'],
    agents: [-1, 7],
    ...overrides,
  } as RoomState;
}

function mountChatPanel(propsOverrides: Record<string, unknown> = {}) {
  return mount(ChatPanel, {
    props: {
      currentRoom: makeRoom(),
      messages: [],
      agents: [],
      memberProfiles: [],
      draft: '',
      reloadingMessages: false,
      hasMoreHistory: false,
      loadingOlderMessages: false,
      errorMessage: '',
      composerNotice: '',
      ...propsOverrides,
    },
    global: {
      plugins: [makeI18n()],
      stubs: {
        MessageStream: true,
        ChatComposer: true,
        ChatMembersDrawer: true,
      },
    },
  });
}

describe('ChatPanel 控制房 Agent 运行失败重试条', () => {
  beforeEach(() => {
    mockStatuses.value = {};
    getAgentErrorMessageMock.mockReset();
    getAgentErrorMessageMock.mockResolvedValue(null);
  });

  it('控制房 Agent 为 failed 时在输入框上方显示失败信息与重试条，点击分别触发 resumeAgent 与 clickAgent', async () => {
    mockStatuses.value = { 7: 'failed' };
    getAgentErrorMessageMock.mockResolvedValue('达到 finish 失败重试上限: agent_id=7');
    const wrapper = mountChatPanel();
    await flushPromises();

    const bar = wrapper.find('[data-test="agent-failed-bar"]');
    expect(bar.exists()).toBe(true);
    expect(getAgentErrorMessageMock).toHaveBeenCalledWith(7);

    const msgEl = wrapper.find('[data-test="agent-failed-message"]');
    expect(msgEl.exists()).toBe(true);
    expect(msgEl.text()).toContain('运行失败：');
    expect(msgEl.text()).toContain('达到 finish 失败重试上限: agent_id=7');
    expect(msgEl.attributes('title')).toBe('达到 finish 失败重试上限: agent_id=7');

    const retryBtn = wrapper.find('[data-test="agent-failed-retry"]');
    expect(retryBtn.text()).toContain('重试');
    expect((retryBtn.element as HTMLButtonElement).disabled).toBe(false);

    await retryBtn.trigger('click');
    expect(wrapper.emitted('resumeAgent')).toEqual([[7]]);

    await wrapper.find('[data-test="agent-failed-inspect"]').trigger('click');
    expect(wrapper.emitted('clickAgent')).toEqual([[7]]);
  });

  it('拉取不到具体失败信息时回退显示默认提示', async () => {
    mockStatuses.value = { 7: 'failed' };
    getAgentErrorMessageMock.mockResolvedValue(null);
    const wrapper = mountChatPanel();
    await flushPromises();

    expect(wrapper.find('[data-test="agent-failed-message"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-failed-fallback"]').text()).toContain('运行失败，可点击重试继续执行');
  });

  it('resumingControlAgent 为 true 时重试按钮禁用并展示重试中状态', async () => {
    mockStatuses.value = { 7: 'failed' };
    const wrapper = mountChatPanel({ resumingControlAgent: true });
    await flushPromises();

    const retryBtn = wrapper.find('[data-test="agent-failed-retry"]');
    expect((retryBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(retryBtn.text()).toContain('重试中');
  });

  it('控制房 Agent 为 idle / active 时不显示重试条且不拉取失败信息', () => {
    mockStatuses.value = { 7: 'idle' };
    expect(mountChatPanel().find('[data-test="agent-failed-bar"]').exists()).toBe(false);

    mockStatuses.value = { 7: 'active' };
    expect(mountChatPanel().find('[data-test="agent-failed-bar"]').exists()).toBe(false);
    expect(getAgentErrorMessageMock).not.toHaveBeenCalled();
  });

  it('非控制房（普通房间）不显示重试条', () => {
    mockStatuses.value = { 7: 'failed' };
    const wrapper = mountChatPanel({
      currentRoom: makeRoom({ tags: [], room_type: 'group' }),
    });
    expect(wrapper.find('[data-test="agent-failed-bar"]').exists()).toBe(false);
  });

  it('存在 composerNotice（如团队已停用）时不显示重试条', () => {
    mockStatuses.value = { 7: 'failed' };
    const wrapper = mountChatPanel({
      composerNotice: '当前团队已停用',
    });
    expect(wrapper.find('[data-test="agent-failed-bar"]').exists()).toBe(false);
  });
});
