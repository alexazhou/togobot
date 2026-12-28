import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ConsoleSidebarPanel from '../ConsoleSidebarPanel.vue';
import i18n from '../../../i18n';
import {
  clearRuntimeStore,
  seedDeptTree,
  seedTeamAgents,
  seedTeamRooms,
} from '../../../realtime/runtimeStore';
import type { AgentInfo, DeptTreeNode, RoomState } from '../../../types';

const TEAM_ID = 11;

function createAgent(overrides: Partial<AgentInfo>): AgentInfo {
  return {
    id: 1,
    name: 'Agent',
    i18n: {},
    model: 'gpt-4o',
    status: 'idle',
    ...overrides,
  };
}

function createRoom(overrides: Partial<RoomState>): RoomState {
  return {
    room_id: 1,
    room_name: 'Room',
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    current_turn_agent_id: null,
    agents: [1, 2],
    preview: 'hello',
    unread: 0,
    ...overrides,
  };
}

function createDeptTree(): DeptTreeNode {
  return {
    id: 1,
    name: 'ToGo开发部',
    responsibility: '',
    manager_id: 1,
    agent_ids: [1, 2, 3],
    children: [],
  };
}

function mountPanel(currentRoomId: number | null = 101, hideAvatars = false) {
  return mount(ConsoleSidebarPanel, {
    props: {
      teamId: TEAM_ID,
      loading: false,
      currentRoomId,
      hideAvatars,
    },
    global: { plugins: [i18n] },
  });
}

/**
 * 按房间名定位卡片。
 *
 * #465 起会话列表**不再按 store 顺序渲染**（三段排序：置顶 / 忙碌控制房 / 其余），
 * 所以这里不能再靠索引取卡片 —— 索引断言会把「排序」和「渲染细节」两件事绑死，
 * 任何调整顺序的改动都会让这个只关心渲染的用例误红。按名字取，判据意图不变。
 */
function roomCardByName(wrapper: ReturnType<typeof mountPanel>, roomName: string) {
  const card = wrapper
    .findAll('.room-card')
    .find((item) => item.find('.room-title strong').text() === roomName);
  expect(card, `找不到房间卡片：${roomName}`).toBeTruthy();
  return card!;
}

describe('ConsoleSidebarPanel', () => {
  beforeEach(() => {
    localStorage.clear();
    clearRuntimeStore();
    seedDeptTree(TEAM_ID, createDeptTree());
    seedTeamAgents(TEAM_ID, [
      createAgent({ id: 1, name: 'Alice', status: 'idle' }),
      createAgent({ id: 2, name: 'Bob', status: 'active' }),
      createAgent({ id: 3, name: 'Carol', status: 'failed' }),
    ]);
    seedTeamRooms(TEAM_ID, [
      createRoom({
        room_id: 101,
        room_name: 'ToGo开发部',
        room_type: 'group',
        agents: [-1, 1, 2, 3],
        unread: 5,
        last_message_time: '2025-11-30 11:30:00.000000',
      }),
      createRoom({
        room_id: 102,
        room_name: 'Bob',
        room_type: 'private',
        agents: [-1, 2],
        preview: 'Bob: 收到，马上处理',
        last_message_time: '2025-12-01 19:07:00.000000',
      }),
      createRoom({
        room_id: 103,
        room_name: 'Alice_Carol',
        room_type: 'private',
        agents: [1, 3],
        last_message_time: '2025-12-01 20:00:00.000000',
      }),
      // #568：在职成员都已有控制房（稳态）⇒ 侧栏不会多出「成员占位条目」，本文件的条数口径不变。
      // 没有这两间房，Alice / Carol 会被合成为占位条目（见 memberPlaceholderRooms.ts）。
      createRoom({
        room_id: 104,
        room_name: 'Alice',
        room_type: 'private',
        agents: [-1, 1],
        last_message_time: '2025-12-01 18:00:00.000000',
      }),
      createRoom({
        room_id: 105,
        room_name: 'Carol',
        room_type: 'private',
        agents: [-1, 3],
        last_message_time: '2025-12-01 19:30:00.000000',
      }),
    ]);
  });

  it('renders group collage and private agent avatar, hides member count on private rooms, and emits room/agent actions', async () => {
    const wrapper = mountPanel(101);

    const filterButton = wrapper.find('.agent-chat-filter-button');
    // #513：按下 = 已隐藏（与手机端顶栏同一语义），默认显示中 → 未按下。
    expect(filterButton.attributes('aria-pressed')).toBe('false');
    // #594：筛选按钮只表达筛选本身 —— 不再挂团队级状态点（原先 active>0 就有绿点）。
    expect(filterButton.find('.contacts-status-dot').exists()).toBe(false);

    expect(wrapper.findAll('.room-card')).toHaveLength(5);

    // #465：排序已接入容器（判据在 roomOrdering.test.ts 里做全口径，这里只钉「接线正确」）。
    // 段 2 = 非置顶控制房里 owner 处于 active/failed 的：#568 起 failed 也上浮
    // ⇒ Bob(active, 19:07) 与 Carol(failed, 19:30) 都在段 2，段内按时间倒序 Carol 在前。
    const orderedNames = wrapper.findAll('.room-card .room-title strong').map((item) => item.text());
    expect(orderedNames).toEqual(['Carol', 'Bob', 'Alice_Carol', 'Alice', 'ToGo开发部']);

    const groupCard = roomCardByName(wrapper, 'ToGo开发部');
    const bobCard = roomCardByName(wrapper, 'Bob');
    const aliceCarolCard = roomCardByName(wrapper, 'Alice_Carol');

    // 群聊显示多人拼图头像 + 人数 + 右上角时间后未读气泡
    expect(groupCard.find('.room-avatar-collage').exists()).toBe(true);
    expect(groupCard.findAll('.collage-tile')).toHaveLength(3);
    expect(groupCard.find('.room-head-right .room-unread-badge').text()).toBe('5');
    expect(groupCard.find('.room-time').text()).toBe('2025/11/30');
    expect(groupCard.find('.room-meta').exists()).toBe(true);

    // 单聊（1 个 AI 成员）显示 Agent 头像 + 状态点 + 右上角时间，不显示人数和发送者前缀
    expect(bobCard.find('.room-avatar-single').exists()).toBe(true);
    expect(bobCard.find('.room-avatar-status.status-active').exists()).toBe(true);
    expect(bobCard.find('.room-time').text()).toBe('2025/12/1');
    expect(bobCard.find('.room-preview').text()).toBe('收到，马上处理');
    expect(bobCard.find('.room-meta').exists()).toBe(false);

    // 两个 AI 成员的 private 房间显示双人拼图头像 + 人数
    expect(aliceCarolCard.find('.room-avatar-collage').exists()).toBe(true);
    expect(aliceCarolCard.findAll('.collage-tile')).toHaveLength(2);
    expect(aliceCarolCard.find('.room-meta').exists()).toBe(true);

    // 点击单聊头像只打开 Agent 详情，不触发切房间
    await bobCard.find('[data-testid="room-agent-avatar"]').trigger('click');
    expect(wrapper.emitted('selectAgent')).toEqual([[2]]);
    expect(wrapper.emitted('selectRoom')).toBeUndefined();

    // 点击卡片触发切房间
    await bobCard.trigger('click');
    expect(wrapper.emitted('selectRoom')).toEqual([[102]]);

    // 点击新建按钮
    await wrapper.find('.room-add-button').trigger('click');
    expect(wrapper.emitted('createRoom')).toEqual([[]]);
  });

  it('filters conversations by search keyword and toggles agent-to-agent rooms', async () => {
    const wrapper = mountPanel(101);
    const filterButton = wrapper.find('.agent-chat-filter-button');

    await wrapper.find('.sidebar-search-input').setValue('Bob');
    expect(wrapper.findAll('.room-card')).toHaveLength(1);
    expect(wrapper.find('.room-card .room-title strong').text()).toBe('Bob');

    await wrapper.find('.sidebar-search-clear').trigger('click');
    expect(wrapper.findAll('.room-card')).toHaveLength(5);

    await filterButton.trigger('click');
    expect(filterButton.attributes('aria-pressed')).toBe('true');
    // 隐藏 Agent 间对话：只剩含 Operator 的 4 间（ToGo开发部 / Bob / Alice / Carol），
    // 103（Alice_Carol，仅两个 AI 成员）被隐藏。
    expect(wrapper.findAll('.room-card')).toHaveLength(4);

    await filterButton.trigger('click');
    expect(filterButton.attributes('aria-pressed')).toBe('false');
    expect(wrapper.findAll('.room-card')).toHaveLength(5);
  });

  /**
   * #594：筛选按钮只表达「显示 / 隐藏 Agent 间对话」，与成员状态无关。
   *
   * 改前：按钮右上角挂 `.contacts-status-dot`（active>0 绿点、v-else-if failed>0 红点），
   * 且 active 优先 ⇒ 只要有成员在跑，红点永远出不来（失败被盖掉）；
   * title 里还拼了 `console.activeAgentsCount` / `console.failedAgentsCount`。
   * 改后：按钮上没有状态点，title/aria-label 只有筛选说明（+「已隐藏 N 个」），
   * 成员状态仍由成员级那套表达（私聊条目头像旁 `.room-avatar-status`，#568 起失败房还会上浮）。
   */
  it('#594 筛选按钮不挂团队级状态点，title 里也不混成员状态计数（有 active + failed 混合成员时）', () => {
    // beforeEach 的夹具里已有 Bob=active、Carol=failed ⇒ 「两者都有」这一态
    const wrapper = mountPanel(101);
    const filterButton = wrapper.find('.agent-chat-filter-button');

    expect(wrapper.find('.contacts-status-dot').exists()).toBe(false);
    expect(filterButton.find('.contacts-status-dot').exists()).toBe(false);
    expect(filterButton.find('[class*="status-active"]').exists()).toBe(false);
    expect(filterButton.find('[class*="status-failed"]').exists()).toBe(false);

    // title / aria-label 只剩筛选说明：既没有「成员运行中」也没有「成员状态异常」计数
    const title = filterButton.attributes('title') ?? '';
    const ariaLabel = filterButton.attributes('aria-label') ?? '';
    expect(title).toBe(i18n.global.t('console.hideAgentChats'));
    expect(ariaLabel).toBe(i18n.global.t('console.hideAgentChats'));
    for (const text of [title, ariaLabel]) {
      expect(text).not.toContain('成员运行中');
      expect(text).not.toContain('成员状态异常');
    }
  });

  it('#594 只有 failed 成员（无人在跑）时，筛选按钮上同样没有状态点；成员级红点与失败上浮不退化', () => {
    seedTeamAgents(TEAM_ID, [
      createAgent({ id: 1, name: 'Alice', status: 'idle' }),
      createAgent({ id: 3, name: 'Carol', status: 'failed' }),
    ]);

    const wrapper = mountPanel();
    const filterButton = wrapper.find('.agent-chat-filter-button');

    // 按钮：任何状态点都没有（改前这一态是红点）
    expect(wrapper.find('.contacts-status-dot').exists()).toBe(false);
    expect(filterButton.attributes('title')).toBe(i18n.global.t('console.hideAgentChats'));

    // 成员级状态点仍在 Carol 的私聊条目头像旁
    const carolCard = roomCardByName(wrapper, 'Carol');
    expect(carolCard.find('.room-avatar-status.status-failed').exists()).toBe(true);
    // #568：failed 的 owner 房间仍然上浮（段 2），排在 idle 的 Alice 之前
    const names = wrapper.findAll('.room-card .room-title strong').map((item) => item.text());
    expect(names.indexOf('Carol')).toBeLessThan(names.indexOf('Alice'));
  });

  it('#594 切到隐藏后 title 只带「已隐藏条数」，不带成员状态计数', async () => {
    const wrapper = mountPanel(101);
    const filterButton = wrapper.find('.agent-chat-filter-button');

    await filterButton.trigger('click');
    expect(filterButton.attributes('aria-pressed')).toBe('true');
    // 隐藏前 showAgentChats=true → title 是 hideAgentChats；隐藏后回到 showAgentChats(带条数)
    const title = filterButton.attributes('title') ?? '';
    expect(title).toContain('Agent 间对话');
    expect(title).not.toContain('成员运行中');
    expect(title).not.toContain('成员状态异常');
    expect(wrapper.find('.contacts-status-dot').exists()).toBe(false);
  });

  it('hides room avatars when hideAvatars is true while keeping titles and unread badges', () => {
    const wrapper = mountPanel(101, true);
    expect(wrapper.find('.room-avatar-slot').exists()).toBe(false);
    const groupCard = roomCardByName(wrapper, 'ToGo开发部');
    expect(groupCard.find('.room-unread-badge').text()).toBe('5');
  });
});
