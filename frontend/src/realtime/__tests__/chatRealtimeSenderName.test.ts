import { beforeEach, describe, expect, it } from 'vitest';
import { applyRealtimeEvent, clearRuntimeStore, getRoomMessages, seedTeamAgents } from '../runtimeStore';
import type { AgentInfo, MessageInfo } from '../../types';

/**
 * #546：实时（WS）路径进来的消息，`sender_display_name` 必须与历史（HTTP）路径同口径。
 *
 * 现场：`room_messages` 表里没有 `sender_display_name` 这一列（读时派生），后端广播的
 * `gt_message` 里 operator / 系统消息该字段为空 ⇒ 手机端把一条刚发出的 Operator 消息渲染成 `—`，
 * 同一条消息刷新后却显示 `OPERATOR`。
 *
 * 判据要求两侧读数：**空名被补成正确名字**，且**已有名字不被覆盖**（否则会改掉 agent 的展示名）。
 */
const TEAM_ID = 2;
const ROOM_ID = 38;

function agent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: 6,
    name: 'agent-six',
    i18n: { display_name: { 'zh-CN': '小马哥' } },
    model: '',
    status: 'idle',
    ...overrides,
  } as AgentInfo;
}

function message(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 900001,
    sender_id: -1,
    sender_display_name: '',
    content: '实时消息',
    time: '2026-12-13 11:20:00',
    seq: 900001,
    insert_immediately: false,
    ...overrides,
  };
}

function send(next: MessageInfo) {
  applyRealtimeEvent({ type: 'message', teamId: TEAM_ID, roomId: ROOM_ID, roomName: '私聊', message: next } as never);
  const messages = getRoomMessages(ROOM_ID);
  return messages[messages.length - 1];
}

beforeEach(() => {
  clearRuntimeStore();
  seedTeamAgents(TEAM_ID, [agent()]);
});

describe('#546 实时消息的发送者名字兜底', () => {
  it('operator（sender_id = -1）名字为空 → 补成 OPERATOR（与历史路径一致）', () => {
    const stored = send(message({ sender_id: -1, sender_display_name: '' }));
    expect(stored.sender_display_name).toBe('OPERATOR');
    // 原始事件对象不被就地改写（store 不该改别人的对象）
    expect(message({ sender_id: -1 }).sender_display_name).toBe('');
  });

  it('系统消息（sender_id = -2）名字为空 → 补成 SYSTEM', () => {
    expect(send(message({ sender_id: -2, sender_display_name: '' })).sender_display_name).toBe('SYSTEM');
  });

  it('成员发的消息名字为空 → 补成该成员的展示名（不是内部名）', () => {
    expect(send(message({ sender_id: 6, sender_display_name: '' })).sender_display_name).toBe('小马哥');
  });

  it('发送者已不在成员表 → 退回发送者 id（与 PC resolveSenderDisplayName 同口径）', () => {
    expect(send(message({ sender_id: 999, sender_display_name: '' })).sender_display_name).toBe('999');
  });

  it('已有名字的消息不被覆盖（含 agent 的本地化展示名）', () => {
    expect(send(message({ sender_id: 6, sender_display_name: '小马哥（实时）' })).sender_display_name).toBe('小马哥（实时）');
  });
});
