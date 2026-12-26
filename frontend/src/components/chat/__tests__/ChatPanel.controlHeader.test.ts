import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { shallowMount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import type { RoomState } from '../../../types';
import ChatPanel from '../ChatPanel.vue';

vi.mock('../../../composables/useChatComposerResize', () => ({
  useChatComposerResize: () => ({
    composerDividerDragging: ref(false),
    chatLayoutStyle: ref({}),
    composerStyle: ref({}),
    startResize: vi.fn(),
  }),
}));

vi.mock('../../../realtime/runtimeStore', () => ({
  getAgentStatus: () => 'idle',
  useAgentStatus: () => ref('idle'),
}));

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
    name: '控制房间',
    i18n: {},
    room_type: 'private',
    state: 'idle',
    tags: [],
    agents: [-1, 7],
    ...overrides,
  } as RoomState;
}

describe('ChatPanel 控制房间头部按钮', () => {
  it('控制房间隐藏右侧三个按钮，只保留「属性」按钮且点击触发 clickAgent', async () => {
    const wrapper = shallowMount(ChatPanel, {
      props: {
        currentRoom: makeRoom({ tags: ['CONTROL'] }),
        messages: [],
        agents: [],
        memberProfiles: [],
        draft: '',
        sending: false,
        loadingMessages: false,
        reloadingMessages: false,
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        composerNotice: '',
      },
      global: { plugins: [makeI18n()] },
    });

    expect(wrapper.find('.chat-head-pill').exists()).toBe(false);
    expect(wrapper.findAll('.chat-side-info button')).toHaveLength(1);
    const propBtn = wrapper.find('[data-test="control-room-properties"]');
    expect(propBtn.exists()).toBe(true);
    expect(propBtn.find('i.fa-sliders').exists()).toBe(true);
    expect(propBtn.text()).toBe('属性');

    await propBtn.trigger('click');
    expect(wrapper.emitted('clickAgent')).toEqual([[7]]);
  });

  it('普通房间仍显示右侧三个按钮，不显示控制房间「属性」按钮', () => {
    const wrapper = shallowMount(ChatPanel, {
      props: {
        currentRoom: makeRoom({ tags: [] }),
        messages: [],
        agents: [],
        memberProfiles: [],
        draft: '',
        sending: false,
        loadingMessages: false,
        reloadingMessages: false,
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        composerNotice: '',
      },
      global: { plugins: [makeI18n()] },
    });

    expect(wrapper.find('[data-test="control-room-properties"]').exists()).toBe(false);
    expect(wrapper.find('.chat-head-pill').exists()).toBe(true);
    expect(wrapper.find('.chat-settings-button').exists()).toBe(true);
    expect(wrapper.findAll('.chat-side-info button')).toHaveLength(2);
  });

  it('控制房间头部显示主Bot / 部门主Bot 标记', () => {
    const wrapper = shallowMount(ChatPanel, {
      props: {
        currentRoom: makeRoom({ tags: ['CONTROL'] }),
        messages: [],
        agents: [],
        memberProfiles: [],
        draft: '',
        sending: false,
        loadingMessages: false,
        reloadingMessages: false,
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        composerNotice: '',
        controlAgentMeta: {
          roleName: '架构师',
          departmentPath: '总部 / 架构组',
          roleBadge: { kind: 'leader', label: '部门主Bot' },
        },
      },
      global: { plugins: [makeI18n()] },
    });

    const badge = wrapper.find('[data-test="control-room-role-badge"]');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toBe('部门主Bot');
  });
});
