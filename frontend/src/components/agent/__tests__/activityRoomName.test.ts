import { describe, expect, it } from 'vitest';
import { resolveTaskRoomNameFromRooms } from '../activity/activityViewModel';
import type { AgentInfo, RoomState } from '../../../types';

/**
 * #623：活动卡片里的房间名（`resolveTaskRoomNameFromRooms`）与列表 / 标题同口径 ——
 * 控制房取所属 agent 的 display_name，忽略 room 自己的名字；非控制房口径不变。
 */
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

const AGENTS: AgentInfo[] = [
  {
    id: 7,
    name: 'xiao_ma',
    i18n: { display_name: { 'zh-CN': '小马哥' } },
    model: 'm',
    status: 'idle',
  },
];

describe('#623 活动卡片房间名', () => {
  it('控制房：取所属 agent 的 display_name（room_name / room.i18n 是旧值也不用）', () => {
    const rooms = [
      room({
        room_id: 101,
        room_name: '旧房名',
        i18n: { display_name: { 'zh-CN': '旧显示名' } },
        room_type: 'private',
        agents: [-1, 7],
      }),
    ];
    expect(resolveTaskRoomNameFromRooms(rooms, 101, AGENTS)).toBe('小马哥');
    // 不传成员表：回退到房间自己的名字（既有行为）
    expect(resolveTaskRoomNameFromRooms(rooms, 101)).toBe('旧显示名');
  });

  it('群聊 / 部门房口径不变', () => {
    const rooms = [
      room({
        room_id: 201,
        room_name: '研发群',
        i18n: { display_name: { 'zh-CN': '研发总群' } },
        room_type: 'group',
        agents: [-1, 7],
      }),
    ];
    expect(resolveTaskRoomNameFromRooms(rooms, 201, AGENTS)).toBe('研发总群');
  });

  it('房间不存在时返回空串（既有行为不变）', () => {
    expect(resolveTaskRoomNameFromRooms([], 999, AGENTS)).toBe('');
  });
});
