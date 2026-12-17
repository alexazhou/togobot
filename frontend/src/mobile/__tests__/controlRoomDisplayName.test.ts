import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import type { AgentInfo, RoomState } from '../../types';
import MobileRoomRow from '../components/MobileRoomRow.vue';

/**
 * #623：手机端列表行标题与 PC 同口径 —— 控制房取所属 agent 的 display_name，
 * 非控制房口径不变（chatPage.test.ts 钉聊天页标题，这里钉列表行）。
 */
function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

function agent(id: number, name: string, displayName?: string): AgentInfo {
  return {
    id,
    name,
    i18n: displayName ? { display_name: { 'zh-CN': displayName } } : {},
    model: 'test-model',
    status: 'idle',
  };
}

function room(overrides: Partial<RoomState> & Pick<RoomState, 'room_id' | 'room_name' | 'room_type'>): RoomState {
  return {
    i18n: {},
    state: 'idle',
    need_scheduling: false,
    agents: [],
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    last_message_time: null,
    ...overrides,
  } as RoomState;
}

function mountRow(target: RoomState, agents: AgentInfo[]) {
  return mount(MobileRoomRow, {
    props: { room: target, agents, active: false },
    global: { plugins: [makeI18n()] },
  });
}

describe('#623 手机端列表行标题：控制房取所属 agent 的 display_name', () => {
  it('控制房：忽略 room 自己的旧名字，显示 agent display_name', () => {
    const target = room({
      room_id: 11,
      room_name: '旧房名',
      i18n: { display_name: { 'zh-CN': '旧显示名' } },
      room_type: 'private',
      agents: [-1, 7],
    });
    const wrapper = mountRow(target, [agent(7, 'xiao_ma', '小马哥')]);

    expect(wrapper.find('.mx-row__name').text()).toBe('小马哥');
  });

  it('群聊：展示名口径不变（房间自己的 i18n.display_name）', () => {
    const target = room({
      room_id: 12,
      room_name: '研发群',
      i18n: { display_name: { 'zh-CN': '研发总群' } },
      room_type: 'group',
      agents: [-1, 7],
    });
    const wrapper = mountRow(target, [agent(7, 'xiao_ma', '小马哥')]);

    expect(wrapper.find('.mx-row__name').text()).toBe('研发总群');
  });
});
