import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConsoleRoomListPanel from '../ConsoleRoomListPanel.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore, getTeamRooms, seedTeamAgents, seedTeamRooms } from '../../../realtime/runtimeStore';
import type { AgentInfo, RoomState } from '../../../types';

/**
 * #634：PC 侧栏「不显示该聊天」。
 *
 * 判据钉用户看得见的东西（行上有没有这个入口、点了发什么请求、隐藏后行是否消失、
 * 搜回来的隐藏房长什么样、点它是否自动解除）：
 * - 入口只在真实房间行上出现；**占位条目（没有控制房的在职成员）不出现该入口**；
 * - 点入口 → `setTeamRoomHidden(teamId, roomId, true)`，成功后该行从列表消失；
 * - 隐藏房只在搜索态可见，带「已隐藏」标签、入口变成「重新显示」；
 * - 点选隐藏房 → 先 `setTeamRoomHidden(..., false)` 再 `selectRoom`（失败也照常进房）。
 */
vi.mock('../../../api/rooms', () => ({
  setTeamRoomPinned: vi.fn(),
  moveTeamRoomPin: vi.fn(),
  setTeamRoomHidden: vi.fn(),
}));

import { setTeamRoomHidden } from '../../../api/rooms';

const TEAM_ID = 51;
const mockedHide = vi.mocked(setTeamRoomHidden);

function agent(overrides: Partial<AgentInfo> & { id: number }): AgentInfo {
  return {
    name: `agent-${overrides.id}`,
    i18n: {},
    model: '',
    status: 'idle',
    employ_status: 'ON_BOARD',
    ...overrides,
  } as AgentInfo;
}

function room(overrides: Partial<RoomState> & { room_id: number }): RoomState {
  return {
    room_name: `room-${overrides.room_id}`,
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    current_turn_agent_id: null,
    agents: [-1, 1],
    preview: 'hello',
    unread: 0,
    ...overrides,
  };
}

function mountPanel(props: { searchQuery?: string } = {}) {
  return mount(ConsoleRoomListPanel, {
    props: { teamId: TEAM_ID, loading: false, currentRoomId: null, ...props },
    global: { plugins: [i18n] },
  });
}

function cardByTitle(wrapper: ReturnType<typeof mountPanel>, title: string) {
  const card = wrapper.findAll('.room-card').find((item) => item.find('.room-title strong').text() === title);
  expect(card, `找不到卡片：${title}`).toBeTruthy();
  return card!;
}

function cardTitles(wrapper: ReturnType<typeof mountPanel>): string[] {
  return wrapper.findAll('.room-card .room-title strong').map((item) => item.text());
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRuntimeStore();
  window.localStorage.clear();
  // 1 号成员有控制房（room 1 是它的私聊控制房）⇒ 只有 2 号成员会生成占位条目。
  seedTeamAgents(TEAM_ID, [
    agent({ id: 1, name: 'alice', i18n: { display_name: { 'zh-CN': '爱丽丝' } } }),
    agent({ id: 2, name: 'bob', i18n: { display_name: { 'zh-CN': '鲍勃' } } }),
  ]);
});

describe('#634 PC 行入口：不显示该聊天', () => {
  beforeEach(() => {
    seedTeamRooms(TEAM_ID, [
      room({ room_id: 1, room_type: 'private', agents: [-1, 1], i18n: { display_name: { 'zh-CN': '爱丽丝' } } }),
      room({ room_id: 11, room_name: '可见群聊', i18n: { display_name: { 'zh-CN': '可见群聊' } } }),
      room({ room_id: 12, room_name: '藏起来', hidden: true, i18n: { display_name: { 'zh-CN': '藏起来' } } }),
    ]);
  });

  it('可见的真实房间行上有「不显示该聊天」入口（带无障碍文案），隐藏房平时不在列表里', () => {
    const wrapper = mountPanel();

    const toggle = cardByTitle(wrapper, '可见群聊').find('[data-testid="room-hide-toggle"]');
    expect(toggle.exists()).toBe(true);
    expect(toggle.attributes('aria-label')).toBe('不显示该聊天');
    expect(toggle.attributes('title')).toBe('不显示该聊天');
    expect(toggle.attributes('role')).toBe('button');
    expect(toggle.attributes('tabindex')).toBe('0');

    // 藏起来的房不在列表里；鲍勃是「没有控制房的在职成员」的占位条目（本应照常出现）
    expect(cardTitles(wrapper)).toEqual(['爱丽丝', '可见群聊', '鲍勃']);
    expect(cardTitles(wrapper)).not.toContain('藏起来');
  });

  it('点入口 → 调 hide 接口（hidden: true），成功后该行从列表消失', async () => {
    mockedHide.mockResolvedValue({ hidden: true, status: 'hidden' });
    const wrapper = mountPanel();

    await cardByTitle(wrapper, '可见群聊').find('[data-testid="room-hide-toggle"]').trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 11, true);
    expect(getTeamRooms(TEAM_ID).find((item) => item.room_id === 11)!.hidden).toBe(true);
    expect(cardTitles(wrapper)).not.toContain('可见群聊');
    // 点入口不应该顺带选中房间
    expect(wrapper.emitted('selectRoom')).toBeUndefined();
  });

  it('键盘：Enter / Space 同样触发（行本身是 button，不能嵌套 button，故用 role=button）', async () => {
    mockedHide.mockResolvedValue({ hidden: true });
    const wrapper = mountPanel();

    await cardByTitle(wrapper, '可见群聊').find('[data-testid="room-hide-toggle"]').trigger('keydown.enter');
    await flushPromises();
    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 11, true);
  });

  it('占位条目（没有控制房的在职成员）不出现该入口', () => {
    const wrapper = mountPanel();

    const placeholderRow = wrapper.find('[data-testid="member-placeholder-row"]');
    expect(placeholderRow.exists()).toBe(true);
    expect(placeholderRow.find('[data-testid="room-hide-toggle"]').exists()).toBe(false);
    expect(placeholderRow.find('[data-testid="room-hidden-badge"]').exists()).toBe(false);
  });

  it('「已隐藏」标签只在 hidden 房出现（可见房没有）', () => {
    const wrapper = mountPanel({ searchQuery: '藏起来' });

    const hiddenCard = cardByTitle(wrapper, '藏起来');
    expect(hiddenCard.find('[data-testid="room-hidden-badge"]').exists()).toBe(true);
    expect(hiddenCard.find('[data-testid="room-hidden-badge"]').text()).toBe('已隐藏');
  });
});

describe('#634 PC 搜索找回：隐藏房可搜、点选自动解除', () => {
  beforeEach(() => {
    seedTeamRooms(TEAM_ID, [
      room({ room_id: 1, room_type: 'private', agents: [-1, 1], i18n: { display_name: { 'zh-CN': '爱丽丝' } } }),
      room({ room_id: 21, room_name: '目标房', hidden: true, i18n: { display_name: { 'zh-CN': '目标房' } } }),
    ]);
  });

  it('搜索态：隐藏房被搜出来，行上入口变成「重新显示」', () => {
    const wrapper = mountPanel({ searchQuery: '目标' });

    const card = cardByTitle(wrapper, '目标房');
    expect(card.find('[data-testid="room-hidden-badge"]').exists()).toBe(true);
    const showToggle = card.find('[data-testid="room-show-toggle"]');
    expect(showToggle.exists()).toBe(true);
    expect(showToggle.attributes('aria-label')).toBe('重新显示');
  });

  it('点选隐藏房 → 先 hide(false) 解除，再 selectRoom 进房', async () => {
    mockedHide.mockResolvedValue({ hidden: false, status: 'shown' });
    const wrapper = mountPanel({ searchQuery: '目标' });

    await cardByTitle(wrapper, '目标房').trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 21, false);
    expect(getTeamRooms(TEAM_ID).find((item) => item.room_id === 21)!.hidden).toBe(false);
    expect(wrapper.emitted('selectRoom')).toEqual([[21]]);
  });

  it('解除失败也照常选中进房（错误提示由 requestJson 弹，别让一次失败把人拦在门外）', async () => {
    mockedHide.mockRejectedValue(new Error('network'));
    const wrapper = mountPanel({ searchQuery: '目标' });

    await cardByTitle(wrapper, '目标房').trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 21, false);
    expect(wrapper.emitted('selectRoom')).toEqual([[21]]);
  });

  it('点选普通（未隐藏）房 → 不打 hide 接口，直接选中', async () => {
    const wrapper = mountPanel();

    await cardByTitle(wrapper, '爱丽丝').trigger('click');
    await flushPromises();

    expect(mockedHide).not.toHaveBeenCalled();
    expect(wrapper.emitted('selectRoom')).toEqual([[1]]);
  });

  it('搜索态点「重新显示」→ 调 hide(false)，本地 hidden 变 false、标签消失', async () => {
    mockedHide.mockResolvedValue({ hidden: false, status: 'shown' });
    const wrapper = mountPanel({ searchQuery: '目标' });

    await cardByTitle(wrapper, '目标房').find('[data-testid="room-show-toggle"]').trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 21, false);
    expect(cardByTitle(wrapper, '目标房').find('[data-testid="room-hidden-badge"]').exists()).toBe(false);
  });
});
