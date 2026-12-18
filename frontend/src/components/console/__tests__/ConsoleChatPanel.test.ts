import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConsoleChatPanel from '../ConsoleChatPanel.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore, seedTeamAgents } from '../../../realtime/runtimeStore';
import type { RoomState } from '../../../types';

const {
  postRoomMessageMock,
  escalateMessageToImmediateMock,
} = vi.hoisted(() => ({
  postRoomMessageMock: vi.fn(),
  escalateMessageToImmediateMock: vi.fn(),
}));

vi.mock('../../../api', () => ({
  postRoomMessage: postRoomMessageMock,
  escalateMessageToImmediate: escalateMessageToImmediateMock,
}));

function createRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: 9,
    room_name: 'Team大群',
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    agents: [-1, 101, 102, 103],
    tags: [],
    biz_id: null,
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    ...overrides,
  };
}

describe('ConsoleChatPanel', () => {
  beforeEach(() => {
    clearRuntimeStore();
    postRoomMessageMock.mockReset();
    escalateMessageToImmediateMock.mockReset();
  });

  it('renders composer for group rooms when operator is a member', () => {
    const wrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom(),
        agents: [],
        deptTree: null,
        roleTemplates: [],
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('textarea').exists()).toBe(true);
    expect(wrapper.find('.composer-drag-zone').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('当前为观察模式');
  });

  it('shows observe mode when operator is not a member of the room', () => {
    const wrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom({ agents: [101, 102, 103] }),
        agents: [],
        deptTree: null,
        roleTemplates: [],
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.find('.composer-drag-zone').exists()).toBe(false);
    expect(wrapper.text()).toContain('当前为观察模式');
  });

  it('shows team-disabled hint (not the composer) when the team is disabled', () => {
    // #630：提示判定搬到共用 `utils/composerAccess` 后，PC 这条路径不许变样。
    const wrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom(),
        agents: [],
        deptTree: null,
        roleTemplates: [],
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: false,
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.text()).toContain('当前团队已停用');
  });

  it('submits messages to group rooms when operator is a member', async () => {
    const wrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom(),
        agents: [],
        deptTree: null,
        roleTemplates: [],
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: {
        plugins: [i18n],
      },
    });

    await wrapper.find('textarea').setValue('hello group');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    // #527：签名扩展为 (roomId, content, insertImmediately, resourceIds)；无图时 resourceIds 为空数组。
    expect(postRoomMessageMock).toHaveBeenCalledWith(9, 'hello group', false, []);
  });

  it('shows working indicator when room is scheduling and turn agent is active even if need_scheduling is false', () => {
    const activeAgent = {
      id: 101,
      name: 'Alice',
      i18n: {},
      status: 'active' as const,
      model: 'gpt-4o',
    };
    seedTeamAgents(1, [activeAgent]);

    const wrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom({
          state: 'scheduling',
          need_scheduling: false,
          current_turn_agent_id: 101,
          agents: [-1, 101],
        }),
        agents: [activeAgent],
        deptTree: null,
        roleTemplates: [],
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('.working-indicator').exists()).toBe(true);
    expect(wrapper.find('.working-indicator').text()).toContain('Alice');
  });

  it('shows agent department and role tags in header for control rooms only', () => {
    const operator = {
      id: -1,
      name: 'Operator',
      i18n: {},
      status: 'idle' as const,
      model: '',
      special: 'operator' as const,
    };
    const agent = {
      id: 101,
      name: 'Alice',
      i18n: {},
      status: 'idle' as const,
      model: 'gpt-4o',
      role_template_id: 7,
    };
    const deptTree = {
      id: 1,
      name: '总部',
      responsibility: '',
      manager_id: null,
      agent_ids: [],
      children: [
        {
          id: 2,
          name: 'ToGo开发部',
          responsibility: '',
          manager_id: 101,
          agent_ids: [101],
          children: [],
        },
      ],
    };
    const roleTemplates = [
      {
        id: 7,
        name: '总架构师',
        i18n: {},
        description: '',
        category: 'arch',
      },
    ];

    const controlWrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom({
          room_type: 'private',
          room_name: 'Alice',
          agents: [-1, 101],
        }),
        agents: [operator, agent],
        deptTree,
        roleTemplates,
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: { plugins: [i18n] },
    });

    const tags = controlWrapper.findAll('.chat-head-meta-tag');
    expect(tags).toHaveLength(2);
    expect(tags[0].text()).toBe('总架构师');
    expect(tags[1].text()).toBe('总部 / ToGo开发部');

    const groupWrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom({
          room_type: 'group',
          agents: [-1, 101],
        }),
        agents: [operator, agent],
        deptTree,
        roleTemplates,
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: { plugins: [i18n] },
    });

    expect(groupWrapper.find('.chat-head-agent-meta').exists()).toBe(false);

    const deptGroupWrapper = mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom({
          room_type: 'group',
          room_name: 'ToGo开发部',
          tags: ['DEPT'],
          biz_id: 'DEPT:2',
          agents: [-1, 101],
        }),
        agents: [operator, agent],
        deptTree,
        roleTemplates,
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: { plugins: [i18n] },
    });

    const deptTags = deptGroupWrapper.findAll('.chat-head-meta-tag');
    expect(deptTags).toHaveLength(2);
    expect(deptTags[0].text()).toBe('部门群');
    expect(deptTags[1].text()).toBe('总部 / ToGo开发部');
  });
});

/**
 * #623（Operator 2026-12-18）：控制房间的房间名统一取所属 agent 的 display_name，忽略 room 自己的名字。
 * 判据钉在**聊天页标题**（用户看得见的那行 `<h2>`）上：同一间控制房，room_name / room.i18n 都是历史旧值。
 */
describe('#623 聊天页标题：控制房取所属 agent 的 display_name，非控制房不变', () => {
  const devAgent = {
    id: 101,
    name: 'dev_agent',
    i18n: { display_name: { 'zh-CN': '开发' } },
    model: 'gpt-4o',
    status: 'idle' as const,
  };

  function mountWithRoom(currentRoom: RoomState) {
    return mount(ConsoleChatPanel, {
      props: {
        currentRoom,
        agents: [devAgent],
        deptTree: null,
        roleTemplates: [],
        messages: [],
        hasMoreHistory: false,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: { plugins: [i18n] },
    });
  }

  it('控制房：标题显示 agent 的 display_name（不是 room_name，也不是 room.i18n 的旧名）', () => {
    const wrapper = mountWithRoom(createRoom({
      room_type: 'private',
      room_name: '旧房名',
      i18n: { display_name: { 'zh-CN': '旧显示名' } },
      agents: [-1, 101],
    }));

    expect(wrapper.find('.chat-head-title h2').text()).toBe('开发');
  });

  it('群聊：标题口径不变（房间自己的 i18n.display_name）', () => {
    const wrapper = mountWithRoom(createRoom({
      room_type: 'group',
      room_name: 'Team大群',
      i18n: { display_name: { 'zh-CN': '研发总群' } },
      agents: [-1, 101],
    }));

    expect(wrapper.find('.chat-head-title h2').text()).toBe('研发总群');
  });

  it('成员表里没有这名 agent 时回退到房间自己的名字（不空标题）', () => {
    const wrapper = mountWithRoom(createRoom({
      room_type: 'private',
      room_name: '旧房名',
      agents: [-1, 999],
    }));

    expect(wrapper.find('.chat-head-title h2').text()).toBe('旧房名');
  });
});
