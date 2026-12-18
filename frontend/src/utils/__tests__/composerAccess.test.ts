/**
 * #630 观察模式判定的共用口径（PC `ConsoleChatPanel` 与手机端 `MobileChatPage` 各自
 * 一条路径，判定/文案都在这里）。
 *
 * 为什么单测这一层：两端各自写一份 `agents.includes(-1)` + 三句 `if` 很容易漂移——
 * 「PC 是观察模式、手机端还能输入」正是本单要消除的形态，所以把它钉成一份纯函数。
 */
import { describe, expect, it } from 'vitest';
import {
  OPERATOR_MEMBER_ID,
  canOperatorComposeInRoom,
  isTeamEnabledFlag,
  resolveComposerNotice,
} from '../composerAccess';
import type { RoomState } from '../../types';

const t = (key: string) => key;

function room(agents: number[]): RoomState {
  return {
    room_id: 50,
    room_name: 'xiao_mei_小马哥',
    i18n: {},
    room_type: 'private',
    state: 'idle',
    need_scheduling: false,
    agents,
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
  } as RoomState;
}

describe('#630 composerAccess 共用判定', () => {
  it('Operator 在房间成员里才可发言（两个 Agent 的私聊房不可发言）', () => {
    expect(OPERATOR_MEMBER_ID).toBe(-1);
    expect(canOperatorComposeInRoom(room([-1, 8]))).toBe(true);
    expect(canOperatorComposeInRoom(room([8, 6]))).toBe(false);
    expect(canOperatorComposeInRoom(null)).toBe(false);
    expect(canOperatorComposeInRoom(undefined)).toBe(false);
    // 脏数据（缺 agents）按「不可发言」处理，不能放行成可输入。
    expect(canOperatorComposeInRoom({ ...room([]), agents: undefined } as unknown as RoomState)).toBe(false);
  });

  it('团队启用状态：缺省按启用算，明确停用（false / 0）才禁用', () => {
    expect(isTeamEnabledFlag(true)).toBe(true);
    expect(isTeamEnabledFlag(1)).toBe(true);
    expect(isTeamEnabledFlag(undefined)).toBe(true);
    expect(isTeamEnabledFlag(false)).toBe(false);
    expect(isTeamEnabledFlag(0)).toBe(false);
  });

  it('输入区提示：团队停用优先，其次观察模式，可发言时为空串', () => {
    expect(resolveComposerNotice({ teamEnabled: false, room: room([-1, 8]), t })).toBe('chat.teamDisabled');
    expect(resolveComposerNotice({ teamEnabled: false, room: room([8, 6]), t })).toBe('chat.teamDisabled');
    expect(resolveComposerNotice({ teamEnabled: true, room: null, t })).toBe('');
    expect(resolveComposerNotice({ teamEnabled: true, room: room([-1, 8]), t })).toBe('');
    expect(resolveComposerNotice({ teamEnabled: true, room: room([8, 6]), t })).toBe('chat.observeMode');
  });
});
