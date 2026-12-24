/**
 * #716 控制房消息撤回 —— 实时事件 `message_removed` 的归一与本地联动。
 *
 * 契约（`shared/715-交付说明-togo2_dev.md`）：WS `message_removed` 带十个字段 + `event` + `gt_room`
 * （**没有 `gt_message`**），其中：
 * - `message_id` 被撤回消息的 db_id（缺它就无法从本地缓存与待读浮层里摘哪一条 ⇒ 判脏丢弃）；
 * - `latest_message` 可为 null（房间已空），此时会话列表预览置「暂无消息」，**不回退旧预览**
 *   （旧预览就是那条已撤回消息的文本）；
 * - `operator_unread` 是后端重算的**权威未读数**，不是「当前值减 1」；当前激活房间仍保持 0。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeWsEventPayload } from '../eventNormalizer';
import {
  applyRealtimeEvent,
  applyRoomMessageRemoved,
  clearRuntimeStore,
  getRoomMessages,
  getTeamRooms,
  removeRoomMessageLocally,
  seedRoomMessages,
  seedTeamRooms,
  setActiveRealtimeContext,
} from '../runtimeStore';
import type { MessageInfo, RoomState } from '../../types';

function createRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: 3,
    room_name: 'control',
    i18n: {},
    room_type: 'private',
    state: 'idle',
    need_scheduling: false,
    agents: [1],
    current_turn_agent_id: null,
    preview: '旧预览（已撤回的那条）',
    unread: 2,
    ...overrides,
  };
}

function createMessage(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 1,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content: '待撤回的消息',
    time: '2026-05-08T00:00:00Z',
    seq: 7,
    insert_immediately: false,
    ...overrides,
  };
}

function rawMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    db_id: 9,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content: '剩下的一条',
    time: '2026-05-08T01:00:00Z',
    seq: 8,
    ...overrides,
  };
}

afterEach(() => {
  clearRuntimeStore();
});

describe('normalizeWsEventPayload: message_removed', () => {
  it('归一十键载荷（带 latest_message）', () => {
    const event = normalizeWsEventPayload({
      event: 'message_removed',
      gt_room: { id: 11, team_id: 7, name: 'control' },
      message_id: 28,
      latest_message: rawMessage(),
      operator_unread: 3,
      operator_read_index: 5,
      agent_read_index: { '1': 6 },
      state: 'SCHEDULING',
      current_turn_agent_id: 42,
      need_scheduling: true,
    });

    expect(event).toMatchObject({
      type: 'message_removed',
      teamId: 7,
      roomId: 11,
      roomName: 'control',
      messageId: 28,
      operatorUnread: 3,
      operatorReadIndex: 5,
      state: 'scheduling',
      currentTurnAgentId: 42,
      needScheduling: true,
    });
    expect(event && event.type === 'message_removed' ? event.latestMessage : null).toMatchObject({
      db_id: 9,
      content: '剩下的一条',
    });
  });

  it('latest_message 为 null / 缺省时归一为 null（房间变空）', () => {
    const event = normalizeWsEventPayload({
      event: 'message_removed',
      gt_room: { id: 11, team_id: 7, name: 'control' },
      message_id: 28,
      latest_message: null,
      operator_unread: 0,
      operator_read_index: null,
      state: 'IDLE',
    });

    expect(event).toMatchObject({
      type: 'message_removed',
      latestMessage: null,
      operatorUnread: 0,
      operatorReadIndex: null,
      state: 'idle',
      currentTurnAgentId: null,
    });
  });

  it('缺 message_id / room / team 任一 ⇒ 判脏丢弃（不派给业务层）', () => {
    const base = {
      event: 'message_removed',
      gt_room: { id: 11, team_id: 7, name: 'control' },
      message_id: 28,
      latest_message: null,
    };

    expect(normalizeWsEventPayload({ ...base, message_id: 0 })).toBeNull();
    expect(normalizeWsEventPayload({ ...base, gt_room: { id: 0, team_id: 7 } })).toBeNull();
    expect(normalizeWsEventPayload({ ...base, gt_room: { id: 11, team_id: -1 } })).toBeNull();
    expect(normalizeWsEventPayload({ ...base, gt_room: undefined })).toBeNull();
  });
});

describe('applyRealtimeEvent: message_removed', () => {
  it('房间仍有消息 ⇒ 预览与时间回退到 latest_message，未读数取权威值', () => {
    seedTeamRooms(7, [createRoom({ preview: '旧预览（已撤回的那条）', unread: 2 })]);
    seedRoomMessages(3, [createMessage({ db_id: 28 }), createMessage({ db_id: 29, content: '剩下的一条' })]);

    applyRealtimeEvent({
      type: 'message_removed',
      teamId: 7,
      roomId: 3,
      roomName: 'control',
      messageId: 28,
      latestMessage: createMessage({ db_id: 29, content: '剩下的一条', time: '2026-05-08T01:00:00Z' }),
      operatorUnread: 1,
      operatorReadIndex: null,
      state: 'idle',
      currentTurnAgentId: null,
      needScheduling: false,
    });

    const room = getTeamRooms(7).find((item) => item.room_id === 3)!;
    expect(room.preview).toContain('剩下的一条');
    expect(room.last_message_time).toBe('2026-05-08T01:00:00Z');
    expect(room.unread).toBe(1);
    expect(room.operator_unread).toBe(1);
    expect(getRoomMessages(3).map((item) => item.db_id)).toEqual([29]);
  });

  it('房间变空 ⇒ 预览置「暂无消息」、时间为空串（不回退旧预览）', () => {
    seedTeamRooms(7, [createRoom({ preview: '旧预览（已撤回的那条）', unread: 1 })]);
    seedRoomMessages(3, [createMessage({ db_id: 28 })]);

    applyRealtimeEvent({
      type: 'message_removed',
      teamId: 7,
      roomId: 3,
      roomName: 'control',
      messageId: 28,
      latestMessage: null,
      operatorUnread: 0,
      operatorReadIndex: null,
      state: 'idle',
      currentTurnAgentId: null,
      needScheduling: false,
    });

    const room = getTeamRooms(7).find((item) => item.room_id === 3)!;
    expect(room.preview).not.toContain('旧预览（已撤回的那条）');
    expect(room.preview).toBe('暂无消息');
    expect(room.last_message_time).toBe('');
    expect(getRoomMessages(3)).toEqual([]);
  });

  it('当前激活房间：unread 保持 0（权威未读数只用于非激活房间）', () => {
    seedTeamRooms(7, [createRoom({ unread: 2 })]);
    seedRoomMessages(3, [createMessage({ db_id: 28 })]);
    setActiveRealtimeContext(7, 3);

    applyRoomMessageRemoved({
      teamId: 7,
      roomId: 3,
      messageId: 28,
      latestMessage: null,
      operatorUnread: 5,
    });

    const room = getTeamRooms(7).find((item) => item.room_id === 3)!;
    expect(room.unread).toBe(0);
    expect(room.operator_unread).toBe(0);
  });

  it('未加载过的房间：不写消息缓存（不把「没加载过」变成「加载过但只有 0 条」），列表仍更新', () => {
    seedTeamRooms(7, [createRoom({ unread: 2 })]);
    setActiveRealtimeContext(null, null);

    applyRoomMessageRemoved({
      teamId: 7,
      roomId: 3,
      messageId: 28,
      latestMessage: null,
      operatorUnread: 1,
    });

    expect(getRoomMessages(3)).toEqual([]);
    const room = getTeamRooms(7).find((item) => item.room_id === 3)!;
    expect(room.preview).toBe('暂无消息');
    expect(room.unread).toBe(1);
  });

  it('teamId 缺失时按 roomId 在已装载的房间表里兜底定位', () => {
    seedTeamRooms(7, [createRoom({ unread: 2 })]);
    seedRoomMessages(3, [createMessage({ db_id: 28 })]);

    applyRoomMessageRemoved({
      roomId: 3,
      messageId: 28,
      latestMessage: null,
      operatorUnread: 0,
    });

    const room = getTeamRooms(7).find((item) => item.room_id === 3)!;
    expect(room.preview).toBe('暂无消息');
    expect(getRoomMessages(3)).toEqual([]);
  });

  it('房间不在任何已装载的 team 表里 ⇒ 列表不动、消息缓存照常摘掉', () => {
    seedRoomMessages(3, [createMessage({ db_id: 28 })]);

    expect(() => applyRoomMessageRemoved({
      teamId: 7,
      roomId: 3,
      messageId: 28,
      latestMessage: null,
      operatorUnread: 0,
    })).not.toThrow();

    expect(getRoomMessages(3)).toEqual([]);
  });

  it('removeRoomMessageLocally 幂等：第二次返回 false', () => {
    seedRoomMessages(3, [createMessage({ db_id: 28 }), createMessage({ db_id: 29 })]);

    expect(removeRoomMessageLocally(3, 28)).toBe(true);
    expect(removeRoomMessageLocally(3, 28)).toBe(false);
    expect(getRoomMessages(3).map((item) => item.db_id)).toEqual([29]);
  });

  it('state 为空串时不覆盖房间状态（宁可不改，也不写非法值）', () => {
    seedTeamRooms(7, [createRoom({ state: 'scheduling' })]);
    seedRoomMessages(3, [createMessage({ db_id: 28 })]);

    applyRealtimeEvent({
      type: 'message_removed',
      teamId: 7,
      roomId: 3,
      roomName: 'control',
      messageId: 28,
      latestMessage: null,
      operatorUnread: 0,
      operatorReadIndex: null,
      state: '',
      currentTurnAgentId: null,
      needScheduling: false,
    });

    const room = getTeamRooms(7).find((item) => item.room_id === 3)!;
    expect(room.state).toBe('scheduling');
  });
});
