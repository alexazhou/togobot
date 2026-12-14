import { describe, expect, it } from 'vitest';
import {
  appendMemberPlaceholderRooms,
  buildMemberPlaceholderRoom,
  isOnboardAgent,
} from '../memberPlaceholderRooms';
import { placeholderAgentIdOf, placeholderRoomId } from '../roomOrdering';
import type { AgentInfo, RoomState } from '../../types';

type AgentStub = Partial<AgentInfo> & { id: number };

function agent(overrides: AgentStub): AgentInfo {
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

describe('#568 appendMemberPlaceholderRooms', () => {
  it('给没有控制房的在职成员补占位条目（哨兵 room_id = -agentId + 可识别标记）', () => {
    const rooms = [room({ room_id: 1, room_type: 'private', agents: [-1, 11] })];
    const agents = [agent({ id: 11 }), agent({ id: 12, name: 'bob' })];

    const result = appendMemberPlaceholderRooms(rooms, agents);

    expect(result.map((item) => item.room_id)).toEqual([1, -12]);
    expect(placeholderAgentIdOf(result[1])).toBe(12);
    // 形态与私聊控制房同构：private + [Operator, agent]
    expect(result[1].room_type).toBe('private');
    expect(result[1].agents).toEqual([-1, 12]);
    expect(result[1].room_name).toBe('bob');
    expect(placeholderRoomId(12)).toBe(-12);
  });

  it('已有控制房的成员不合成（去重）；离职 / special 成员不合成', () => {
    const rooms = [
      room({ room_id: 1, room_type: 'private', agents: [-1, 11] }),
      room({ room_id: 2, room_type: 'group', agents: [-1, 11, 12] }),
    ];
    const agents = [
      agent({ id: 11 }),
      agent({ id: 12, employ_status: 'OFF_BOARD' }),
      agent({ id: 13, special: 'system' }),
      agent({ id: 14, special: 'operator' }),
    ];

    const result = appendMemberPlaceholderRooms(rooms, agents);

    expect(result.map((item) => item.room_id)).toEqual([1, 2]);
  });

  it('占位条目不编假数据：无预览 / 无未读 / 无时间 / 不可置顶', () => {
    const [placeholder] = appendMemberPlaceholderRooms([], [agent({ id: 7 })]);

    expect(placeholder.preview).toBe('');
    expect(placeholder.unread).toBe(0);
    expect(placeholder.last_message_time).toBeUndefined();
    expect(placeholder.pin_order).toBeNull();
    expect(placeholder.tags).toEqual([]);
  });

  it('空输入返回新数组且不修改入参；有占位时不改原有房间对象', () => {
    const rooms = [room({ room_id: 1 })];
    const snapshot = JSON.stringify(rooms);

    expect(appendMemberPlaceholderRooms(rooms, [])).toEqual(rooms);
    appendMemberPlaceholderRooms(rooms, [agent({ id: 2 })]);
    expect(JSON.stringify(rooms)).toBe(snapshot);
  });

  it('isOnboardAgent：employ_status 大小写不敏感，OFF_BOARD 与 special 都不算在职', () => {
    expect(isOnboardAgent(agent({ id: 1 }))).toBe(true);
    expect(isOnboardAgent(agent({ id: 1, employ_status: 'off_board' }))).toBe(false);
    expect(isOnboardAgent(agent({ id: 1, special: 'system' }))).toBe(false);
  });

  it('buildMemberPlaceholderRoom 沿用成员自己的 i18n（列表按成员的 display_name 显示）', () => {
    const placeholder = buildMemberPlaceholderRoom(
      agent({ id: 9, name: 'abc', i18n: { display_name: { 'zh-CN': '阿九' } } }) as AgentInfo & { id: number },
    );

    expect(placeholder.i18n).toEqual({ display_name: { 'zh-CN': '阿九' } });
    expect(placeholder.placeholder_agent_id).toBe(9);
  });
});
