import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyRealtimeEvent,
  clearRuntimeStore,
  getTeamRooms,
  seedTeamAgents,
  seedTeamRooms,
  setActiveRealtimeContext,
} from '../runtimeStore';
import { applyHiddenChange, isHiddenRoom } from '../roomOrdering';
import type { AgentInfo, MessageInfo, RoomState } from '../../types';

/**
 * #634：「不显示该聊天」的本地状态流转。
 *
 * 两条可指认的判据：
 * 1. `applyHiddenChange` 只改目标房的 `hidden` 一列（不碰 `unread` / `pin_order` / 预览 / 其余房间），
 *    且不改原数组（store 的只读数据不就地改写）。
 * 2. WS `message` 事件到达 ⇒ 该房本地 `hidden` 置回 `false`（后端收到新消息会自动解除隐藏，
 *    前端要同步，否则「来了新消息房间却还在列表里看不见」）。
 */
const TEAM_ID = 41;
const ROOM_ID = 77;

function createRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: ROOM_ID,
    room_name: 'general',
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    current_turn_agent_id: null,
    agents: [-1, 1],
    preview: '旧预览',
    unread: 0,
    hidden: false,
    ...overrides,
  };
}

function createAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: 1,
    name: 'agent-one',
    i18n: {},
    model: '',
    status: 'idle',
    employ_status: 'ON_BOARD',
    ...overrides,
  } as AgentInfo;
}

function createMessage(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 700001,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content: '新消息来了',
    time: '2026-12-19 01:40:00',
    seq: 700001,
    insert_immediately: false,
    ...overrides,
  };
}

beforeEach(() => {
  clearRuntimeStore();
  seedTeamAgents(TEAM_ID, [createAgent()]);
});

describe('#634 applyHiddenChange', () => {
  it('只改目标房的 hidden，返回新数组、不改入参与其他房', () => {
    const rooms = [
      createRoom({ room_id: 1, unread: 5, pin_order: 1, hidden: false }),
      createRoom({ room_id: 2, unread: 2, hidden: false }),
    ];
    const next = applyHiddenChange(rooms, 1, true);

    expect(next).not.toBe(rooms);
    expect(next[0]!.hidden).toBe(true);
    expect(next[0]!.unread).toBe(5);
    expect(next[0]!.pin_order).toBe(1);
    expect(next[1]).toBe(rooms[1]);
    // 原数组不被就地改写
    expect(rooms[0]!.hidden).toBe(false);
  });

  it('isHiddenRoom：只有显式 true 才算隐藏（缺省 / false 都算显示）', () => {
    expect(isHiddenRoom({ hidden: true })).toBe(true);
    expect(isHiddenRoom({ hidden: false })).toBe(false);
    expect(isHiddenRoom({})).toBe(false);
  });
});

describe('#634 WS message 事件：本地把 hidden 置回 false', () => {
  it('被隐藏的房收到新消息 → hidden 变 false，且未读照常累加', () => {
    seedTeamRooms(TEAM_ID, [createRoom({ hidden: true, unread: 1 })]);
    setActiveRealtimeContext(TEAM_ID, 999);

    applyRealtimeEvent({
      type: 'message',
      teamId: TEAM_ID,
      roomId: ROOM_ID,
      roomName: 'general',
      message: createMessage(),
    } as never);

    const stored = getTeamRooms(TEAM_ID).find((room) => room.room_id === ROOM_ID)!;
    expect(stored.hidden).toBe(false);
    expect(stored.unread).toBe(2);
  });

  it('别的房间收到消息不会把本房的 hidden 顺手清掉', () => {
    seedTeamRooms(TEAM_ID, [
      createRoom({ room_id: 77, hidden: true }),
      createRoom({ room_id: 78, room_name: 'other' }),
    ]);
    setActiveRealtimeContext(TEAM_ID, 999);

    applyRealtimeEvent({
      type: 'message',
      teamId: TEAM_ID,
      roomId: 78,
      roomName: 'other',
      message: createMessage({ db_id: 700002, seq: 700002 }),
    } as never);

    const target = getTeamRooms(TEAM_ID).find((room) => room.room_id === 77)!;
    expect(target.hidden).toBe(true);
  });
});
