import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed } from 'vue';
import {
  filterAndSortRooms,
  filterTeamRooms,
  useRoomHideActions,
} from '../useRoomListFilter';
import { clearRuntimeStore, getTeamRooms, seedTeamAgents, seedTeamRooms } from '../../realtime/runtimeStore';
import { globalSuccessToasts } from '../../appUiState';
import type { AgentInfo, RoomState } from '../../types';

vi.mock('../../api/rooms', () => ({
  setTeamRoomPinned: vi.fn(),
  moveTeamRoomPin: vi.fn(),
  setTeamRoomHidden: vi.fn(),
}));

import { setTeamRoomHidden } from '../../api/rooms';

const TEAM_ID = 31;
const mockedHide = vi.mocked(setTeamRoomHidden);

/**
 * #634：「不显示该聊天」—— 列表过滤与本地回写。
 *
 * 口径（设计稿 v4 + Operator 拍板）：
 * - **非搜索态**：`hidden` 的房间不进列表（过滤放在排序之前，所以忙碌上浮 / 置顶段都带不出来）；
 * - **搜索态**：放开 hidden —— 否则隐藏后没法靠搜索找回；命中后由「已隐藏」标签 + 点选自动解除兜住；
 * - **隐藏不清未读、保留 pin_order**（本文件断言回写只动 hidden 一列）；
 * - 占位条目（没有控制房的在职成员）不可隐藏，搜索与非搜索态都照常展示。
 */
function createRoom(overrides: Partial<RoomState> & { room_id: number }): RoomState {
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

function createAgent(overrides: Partial<AgentInfo> & { id: number }): AgentInfo {
  return {
    name: `agent-${overrides.id}`,
    i18n: {},
    model: '',
    status: 'idle',
    employ_status: 'ON_BOARD',
    ...overrides,
  } as AgentInfo;
}

const IDs = (rooms: RoomState[]): number[] => rooms.map((room) => room.room_id);

describe('#634 filterTeamRooms：hidden 过滤', () => {
  const rooms = [
    createRoom({ room_id: 1, room_name: '可见房' }),
    createRoom({ room_id: 2, room_name: '藏起来的房', hidden: true }),
  ];

  it('非搜索态：隐藏的房间不进列表', () => {
    expect(IDs(filterTeamRooms(rooms, {}))).toEqual([1]);
  });

  it('搜索态且匹配：隐藏的房间能被搜出来（找回入口）', () => {
    const result = filterTeamRooms(rooms, { searchQuery: '藏起来' });
    expect(IDs(result)).toEqual([2]);
  });

  it('搜索态但不匹配：隐藏的房间照常不出现', () => {
    expect(IDs(filterTeamRooms(rooms, { searchQuery: '可见' }))).toEqual([1]);
  });

  it('搜索词只有空白 = 非搜索态（隐藏的房间不出现）', () => {
    expect(IDs(filterTeamRooms(rooms, { searchQuery: '   ' }))).toEqual([1]);
  });

  it('hidden 缺省 / false 按显示算（不受影响）', () => {
    const list = [
      createRoom({ room_id: 3 }),
      createRoom({ room_id: 4, hidden: false }),
    ];
    expect(IDs(filterTeamRooms(list, {}))).toEqual([3, 4]);
  });
});

describe('#634 filterAndSortRooms：隐藏房不被排序带出来，占位条目照常', () => {
  const agents = [
    createAgent({ id: 1, status: 'active' }),
    createAgent({ id: 2, status: 'idle' }),
  ];

  it('忙碌上浮 / 置顶段都不会把隐藏房带回列表', () => {
    seedTeamAgents(TEAM_ID, agents);
    const rooms = [
      // 置顶 + 所属 agent 忙碌（两条都最容易「被动冒头」）
      createRoom({ room_id: 10, room_name: '置顶忙碌隐藏房', pin_order: 0, agents: [-1, 1], hidden: true, last_message_time: '2026-12-18 10:00:00' }),
      createRoom({ room_id: 11, room_name: '普通可见房', last_message_time: '2026-12-18 09:00:00' }),
    ];
    seedTeamRooms(TEAM_ID, rooms);

    const visible = filterAndSortRooms(getTeamRooms(TEAM_ID), agents, {});
    expect(IDs(visible)).not.toContain(10);
    expect(IDs(visible)).toContain(11);
  });

  it('搜索态：隐藏房与可见房一同出现在结果里（由调用方标「已隐藏」）', () => {
    seedTeamAgents(TEAM_ID, agents);
    seedTeamRooms(TEAM_ID, [
      createRoom({ room_id: 12, room_name: '搜索目标房', hidden: true }),
      createRoom({ room_id: 13, room_name: '搜索目标房二' }),
    ]);

    const result = filterAndSortRooms(getTeamRooms(TEAM_ID), agents, { searchQuery: '搜索目标' });
    expect(IDs(result).sort()).toEqual([12, 13]);
  });

  it('没有控制房的在职成员仍然生成占位条目（不被 hidden 逻辑波及）', () => {
    const soloAgents = [createAgent({ id: 21, status: 'idle', name: '无控制房成员' })];
    seedTeamAgents(TEAM_ID, soloAgents);
    seedTeamRooms(TEAM_ID, [createRoom({ room_id: 14, room_name: '可见房' })]);

    const result = filterAndSortRooms(getTeamRooms(TEAM_ID), soloAgents, {});
    expect(result.some((room) => room.placeholder_agent_id === 21)).toBe(true);
    expect(IDs(result)).toContain(14);
  });
});

describe('#634 useRoomHideActions：调接口 + 本地回写', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRuntimeStore();
    globalSuccessToasts.value = [];
  });

  function mountActions() {
    const rooms = computed(() => getTeamRooms(TEAM_ID));
    return useRoomHideActions(TEAM_ID, rooms);
  }

  it('隐藏成功：返回 true，本地 store 的 hidden 置 true，且不动 unread / pin_order', async () => {
    seedTeamRooms(TEAM_ID, [
      createRoom({ room_id: 5, room_name: '房', unread: 3, pin_order: 2, hidden: false }),
    ]);
    mockedHide.mockResolvedValue({ hidden: true, status: 'hidden' });

    const { handleSetHidden } = mountActions();
    const ok = await handleSetHidden(5, true);

    expect(ok).toBe(true);
    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 5, true);
    const stored = getTeamRooms(TEAM_ID).find((room) => room.room_id === 5)!;
    expect(stored.hidden).toBe(true);
    expect(stored.unread).toBe(3);
    expect(stored.pin_order).toBe(2);
    expect(globalSuccessToasts.value.map((item) => item.message)).toContain('隐藏成功，可以通过搜索找到房间');
  });

  it('解除隐藏成功：本地 hidden 置 false，且不弹隐藏提示', async () => {
    seedTeamRooms(TEAM_ID, [createRoom({ room_id: 6, hidden: true })]);
    mockedHide.mockResolvedValue({ hidden: false, status: 'shown' });

    const { handleSetHidden } = mountActions();
    const ok = await handleSetHidden(6, false);

    expect(ok).toBe(true);
    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 6)!.hidden).toBe(false);
    expect(globalSuccessToasts.value).toHaveLength(0);
  });

  it('以服务端回显为准（回显与请求不一致时不信请求）', async () => {
    seedTeamRooms(TEAM_ID, [createRoom({ room_id: 7, hidden: false })]);
    mockedHide.mockResolvedValue({ hidden: true });

    const { handleSetHidden } = mountActions();
    await handleSetHidden(7, false);

    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 7)!.hidden).toBe(true);
  });

  it('接口失败：返回 false，且不把本地 hidden 改成假的成功态', async () => {
    seedTeamRooms(TEAM_ID, [createRoom({ room_id: 8, hidden: false })]);
    mockedHide.mockRejectedValue(new Error('boom'));

    const { handleSetHidden } = mountActions();
    const ok = await handleSetHidden(8, true);

    expect(ok).toBe(false);
    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 8)!.hidden).toBe(false);
  });

  it('teamId 为 null 时直接返回 false，不打接口', async () => {
    const rooms = computed(() => getTeamRooms(TEAM_ID));
    const { handleSetHidden } = useRoomHideActions(null, rooms);

    const ok = await handleSetHidden(9, true);

    expect(ok).toBe(false);
    expect(mockedHide).not.toHaveBeenCalled();
  });
});
