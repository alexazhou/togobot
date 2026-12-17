import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConsoleRoomListPanel from '../ConsoleRoomListPanel.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore, seedTeamAgents, seedTeamRooms } from '../../../realtime/runtimeStore';
import type { AgentInfo, RoomState } from '../../../types';

/**
 * #568：左侧会话列表的「成员占位条目」+ 失败上浮（Operator 2026-12-14 17:28 / 2026-12-15 02:08 口径）。
 *
 * 判据都钉在**用户看得见的东西**上（卡片在不在、顺序、状态点、有没有置顶按钮、点了发什么），
 * 不钉实现细节（内部 ref、helper 名）。
 */

vi.mock('../../../api/rooms', () => ({
  setTeamRoomPinned: vi.fn(),
  moveTeamRoomPin: vi.fn(),
}));

vi.mock('../../../api/agents', () => ({
  getAgentControlRoom: vi.fn(),
}));

vi.mock('../../../realtime/runtimeActions', () => ({
  loadTeamRooms: vi.fn(async () => []),
}));

import { getAgentControlRoom } from '../../../api/agents';
import { loadTeamRooms } from '../../../realtime/runtimeActions';

const TEAM_ID = 31;
const mockedControlRoom = vi.mocked(getAgentControlRoom);
const mockedLoadRooms = vi.mocked(loadTeamRooms);

function agent(overrides: Partial<AgentInfo> & { id: number }): AgentInfo {
  return {
    name: `agent-${overrides.id}`,
    i18n: {},
    model: 'gpt-4o',
    status: 'idle',
    special: null,
    employ_status: 'ON_BOARD',
    ...overrides,
  };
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
    preview: '',
    unread: 0,
    ...overrides,
  };
}

function mountPanel() {
  return mount(ConsoleRoomListPanel, {
    props: { teamId: TEAM_ID, loading: false, currentRoomId: null },
    global: { plugins: [i18n] },
  });
}

function cardTitles(wrapper: ReturnType<typeof mountPanel>): string[] {
  return wrapper.findAll('.room-card .room-title strong').map((item) => item.text());
}

function cardByTitle(wrapper: ReturnType<typeof mountPanel>, title: string) {
  const card = wrapper.findAll('.room-card').find((item) => item.find('.room-title strong').text() === title);
  expect(card, `找不到卡片：${title}`).toBeTruthy();
  return card!;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRuntimeStore();
  mockedLoadRooms.mockResolvedValue([]);
});

describe('#568 成员占位条目：没有控制房的在职成员也要出现在左侧列表', () => {
  beforeEach(() => {
    seedTeamAgents(TEAM_ID, [
      agent({ id: 1, name: 'Alice', i18n: { display_name: { 'zh-CN': '爱丽丝' } }, status: 'idle' }),
      agent({ id: 2, name: 'Bob', i18n: { display_name: { 'zh-CN': '鲍勃' } }, status: 'active' }),
      agent({ id: 3, name: 'Carol', status: 'failed' }),
      // 离职（OFF_BOARD）与 special 成员**不**合成占位条目
      agent({ id: 4, name: 'Dave', employ_status: 'OFF_BOARD' }),
      agent({ id: 5, name: 'Sys', special: 'system' }),
    ]);
    seedTeamRooms(TEAM_ID, [
      room({ room_id: 201, room_name: 'Alice', room_type: 'private', agents: [-1, 1], last_message_time: '2025-12-01 10:00:00' }),
      room({ room_id: 202, room_name: '群里', room_type: 'group', agents: [-1, 1, 2], last_message_time: '2025-12-02 10:00:00' }),
    ]);
  });

  it('无控制房的在职成员出现在列表；已有控制房的成员不重复出现（去重）；离职/special 不出现', () => {
    const wrapper = mountPanel();
    const titles = cardTitles(wrapper);

    // Alice 真控制房 201、群聊、Bob 占位、Carol 占位
    // #623：真控制房 201 的 room_name 还是旧值 'Alice'，展示名取所属 agent 1 的 display_name「爱丽丝」
    expect(titles).toHaveLength(4);
    expect(titles.filter((name) => name === '爱丽丝')).toHaveLength(1);
    expect(titles).not.toContain('Alice');
    expect(titles).toContain('鲍勃');
    expect(titles).toContain('Carol');
    expect(titles).not.toContain('Dave');
    expect(titles).not.toContain('Sys');

    // 占位行有可识别标记，真控制房没有
    const placeholderRows = wrapper.findAll('[data-testid="member-placeholder-row"]');
    expect(placeholderRows).toHaveLength(2);
  });

  it('占位条目与私聊控制房同形：头像 + 状态点（active 绿 / failed 红）', () => {
    const wrapper = mountPanel();

    const bob = cardByTitle(wrapper, '鲍勃');
    expect(bob.find('.room-avatar-single').exists()).toBe(true);
    expect(bob.find('.room-avatar-status.status-active').exists()).toBe(true);

    const carol = cardByTitle(wrapper, 'Carol');
    expect(carol.find('.room-avatar-status.status-failed').exists()).toBe(true);
  });

  it('占位条目不可置顶：没有置顶入口（也不显示置顶簇）', () => {
    const wrapper = mountPanel();

    const bob = cardByTitle(wrapper, '鲍勃');
    expect(bob.find('[data-testid="room-pin-toggle"]').exists()).toBe(false);
    expect(bob.find('[data-testid="room-pin-cluster"]').exists()).toBe(false);

    // 真控制房仍然有置顶入口（#623：控制房标题 = 所属 agent 的 display_name「爱丽丝」）
    expect(cardByTitle(wrapper, '爱丽丝').find('[data-testid="room-pin-toggle"]').exists()).toBe(true);
  });

  it('排序：忙碌/失败的上浮；占位条目无消息时间 ⇒ 落在所在段末尾，段内按 agent id 升序', () => {
    const wrapper = mountPanel();
    const titles = cardTitles(wrapper);

    // 段 2（控制房 owner active/failed）：Bob(active) → Carol(failed)，都无消息 ⇒ 按 agent id：2 → 3
    // 段 3：群里(12-02) → Alice 控制房(12-01)；#623：控制房显示名 = agent 1 的 display_name「爱丽丝」
    expect(titles).toEqual(['鲍勃', 'Carol', '群里', '爱丽丝']);
  });

  it('搜索能按 display_name / name 命中占位条目；同时不把真控制房误判成占位', () => {
    const wrapper = mountPanel();

    const panel = mount(ConsoleRoomListPanel, {
      props: { teamId: TEAM_ID, loading: false, currentRoomId: null, searchQuery: '鲍勃' },
      global: { plugins: [i18n] },
    });
    expect(cardTitles(panel)).toEqual(['鲍勃']);

    const byName = mount(ConsoleRoomListPanel, {
      props: { teamId: TEAM_ID, loading: false, currentRoomId: null, searchQuery: 'carol' },
      global: { plugins: [i18n] },
    });
    expect(cardTitles(byName)).toEqual(['Carol']);
    expect(cardTitles(wrapper)).toHaveLength(4); // 不带搜索时仍是 4 条
  });

  it('「显示 Agent 间对话」关掉时，占位条目与真控制房一样保留（不被隐藏）', () => {
    const wrapper = mount(ConsoleRoomListPanel, {
      props: { teamId: TEAM_ID, loading: false, currentRoomId: null, showAgentChats: false },
      global: { plugins: [i18n] },
    });
    // 202 群聊含 Operator 也保留；这里四间都含 -1，全部仍在
    expect(cardTitles(wrapper)).toHaveLength(4);
  });

  it('点击占位条目：懒创建控制房 → 重拉房间表 → 抛 selectRoom(真实 room_id)，期间拦连点', async () => {
    let resolveControl: (value: { room_id: number; created: boolean }) => void = () => {};
    mockedControlRoom.mockImplementation(() => new Promise((resolve) => { resolveControl = resolve; }));
    const wrapper = mountPanel();

    const bob = cardByTitle(wrapper, '鲍勃');
    await bob.trigger('click');
    expect(mockedControlRoom).toHaveBeenCalledTimes(1);
    expect(mockedControlRoom).toHaveBeenCalledWith(2);
    // 创建未回：不抛 selectRoom；该行进加载态（拦连点）
    expect(wrapper.emitted('selectRoom')).toBeUndefined();
    expect(cardByTitle(wrapper, '鲍勃').classes()).toContain('is-pending');

    // 连点第二次不会再发请求
    await cardByTitle(wrapper, '鲍勃').trigger('click');
    expect(mockedControlRoom).toHaveBeenCalledTimes(1);

    resolveControl({ room_id: 301, created: true });
    await flushPromises();

    expect(mockedLoadRooms).toHaveBeenCalledWith(TEAM_ID);
    expect(wrapper.emitted('selectRoom')).toEqual([[301]]);
    expect(cardByTitle(wrapper, '鲍勃').classes()).not.toContain('is-pending');
  });

  it('点击真控制房走原路径：直接 selectRoom(room_id)，不调懒创建接口', async () => {
    const wrapper = mountPanel();
    // #623：真控制房 201 显示所属 agent 1 的 display_name（「爱丽丝」），不再是 room_name 'Alice'
    await cardByTitle(wrapper, '爱丽丝').trigger('click');

    expect(mockedControlRoom).not.toHaveBeenCalled();
    expect(wrapper.emitted('selectRoom')).toEqual([[201]]);
  });

  it('懒创建失败：不抛 selectRoom、加载态放掉（错误提示由 requestJson 统一弹）', async () => {
    mockedControlRoom.mockRejectedValue(new Error('boom'));
    const wrapper = mountPanel();

    await cardByTitle(wrapper, '鲍勃').trigger('click');
    await flushPromises();

    expect(wrapper.emitted('selectRoom')).toBeUndefined();
    expect(cardByTitle(wrapper, '鲍勃').classes()).not.toContain('is-pending');
    expect(mockedLoadRooms).not.toHaveBeenCalled();
  });

  it('一旦该成员有了真控制房（重拉后），占位条目消失、同屏只有一条', async () => {
    mockedControlRoom.mockResolvedValue({ room_id: 301, created: true });
    mockedLoadRooms.mockImplementation(async () => {
      seedTeamRooms(TEAM_ID, [
        room({ room_id: 201, room_name: 'Alice', room_type: 'private', agents: [-1, 1], last_message_time: '2025-12-01 10:00:00' }),
        room({ room_id: 202, room_name: '群里', room_type: 'group', agents: [-1, 1, 2], last_message_time: '2025-12-02 10:00:00' }),
        room({ room_id: 301, room_name: 'Bob', room_type: 'private', agents: [-1, 2], last_message_time: '2025-12-03 10:00:00' }),
      ]);
      return [];
    });
    const wrapper = mountPanel();

    await cardByTitle(wrapper, '鲍勃').trigger('click');
    await flushPromises();

    const titles = cardTitles(wrapper);
    // #623：真控制房 301 的 room_name 是 'Bob'（旧值），但展示名取 agent 2 的 display_name「鲍勃」——
    // 与占位条目同口径，所以同一个成员只出现一条（标题仍是「鲍勃」，不是 'Bob'）。
    expect(titles).toContain('鲍勃');
    expect(titles).not.toContain('Bob');
    expect(wrapper.findAll('[data-testid="member-placeholder-row"]')).toHaveLength(1); // 只剩 Carol
  });
});
