import { describe, expect, it } from 'vitest';
import type { AgentInfo, RoomState } from '../../types';
import {
  controlRoomOwnerAgentId,
  matchesRoomQuery,
  roomDisplayName,
} from '../roomDisplay';

/**
 * #623（Operator 2026-12-18）：「对控制房间，前端在处理的时候，统一取 agent 的 display name
 * 作为房间名字，忽略 room 自己的名字」。
 *
 * 判据都钉在**可观察的返回值**上：同一间控制房（room_name / room.i18n 都是历史旧值）在
 * 传入团队成员表后显示所属 agent 的 display_name；非控制房口径不变；拿不到成员表时回退旧名。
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

function agent(id: number, name: string, displayNameByLocale?: Record<string, string>): AgentInfo {
  return {
    id,
    name,
    i18n: displayNameByLocale ? { display_name: displayNameByLocale } : {},
    model: 'm',
    status: 'idle',
  };
}

/** 团队成员表（用实际的 `AgentInfo` 形状，顺带对账 `RoomOwnerAgent` 的结构兼容）。 */
const AGENTS: AgentInfo[] = [
  agent(7, 'xiao_ma', { 'zh-CN': '小马哥', en: 'Ma' }),
  agent(8, 'plain_agent'),
];

describe('#623 控制房展示名 = 所属 agent 的 display_name', () => {
  it('控制房（私聊 + 含 Operator）忽略 room 自己的名字，取所属 agent 的 display_name', () => {
    const controlRoom = room({
      room_id: 101,
      room_name: '旧房名',
      i18n: { display_name: { 'zh-CN': '房间自己的旧显示名' } },
      room_type: 'private',
      agents: [-1, 7],
    });

    expect(roomDisplayName(controlRoom, AGENTS)).toBe('小马哥');
    // 不带成员表（拿不到）时回退到房间自己的名字 —— 宁可显示旧名，也不要空标题
    expect(roomDisplayName(controlRoom)).toBe('房间自己的旧显示名');
  });

  it('所属 agent 没有 display_name 时回退到 agent.name（而不是 room_name）', () => {
    const controlRoom = room({
      room_id: 102,
      room_name: '旧房名',
      room_type: 'private',
      agents: [-1, 8],
    });
    expect(roomDisplayName(controlRoom, AGENTS)).toBe('plain_agent');
  });

  it('非控制房（群聊 / 部门房）口径不变：仍用房间自己的 i18n.display_name → room_name', () => {
    const groupRoom = room({
      room_id: 201,
      room_name: '研发群',
      i18n: { display_name: { 'zh-CN': '研发总群' } },
      room_type: 'group',
      agents: [-1, 7, 8],
    });
    expect(roomDisplayName(groupRoom, AGENTS)).toBe('研发总群');

    const deptRoom = room({
      room_id: 202,
      room_name: 'ToGo开发部',
      room_type: 'group',
      tags: ['DEPT'],
      agents: [-1, 7],
    });
    expect(roomDisplayName(deptRoom, AGENTS)).toBe('ToGo开发部');
  });

  it('成员的占位条目同口径：取该成员 display_name', () => {
    const placeholder = room({
      room_id: -7,
      room_name: 'xiao_ma',
      room_type: 'private',
      agents: [-1, 7],
      placeholder_agent_id: 7,
    });
    expect(roomDisplayName(placeholder, AGENTS)).toBe('小马哥');
  });

  it('成员表里查无此人时回退到房间自己的名字（不抛错、不返回空串）', () => {
    const controlRoom = room({
      room_id: 103,
      room_name: '孤儿房',
      room_type: 'private',
      agents: [-1, 999],
    });
    expect(roomDisplayName(controlRoom, AGENTS)).toBe('孤儿房');
  });

  it('controlRoomOwnerAgentId：占位条目 → placeholder_agent_id；控制房 → 那名 agent；群聊 → null', () => {
    expect(controlRoomOwnerAgentId(room({
      room_id: -7,
      room_type: 'private',
      agents: [-1, 7],
      placeholder_agent_id: 7,
    }))).toBe(7);
    expect(controlRoomOwnerAgentId(room({
      room_id: 101,
      room_type: 'private',
      agents: [-1, 7],
    }))).toBe(7);
    expect(controlRoomOwnerAgentId(room({
      room_id: 201,
      room_type: 'group',
      agents: [-1, 7],
    }))).toBeNull();
  });
});

describe('#623 本地房间搜索与展示同口径', () => {
  const controlRoom = room({
    room_id: 101,
    room_name: 'legacy_room_name',
    i18n: { display_name: { 'zh-CN': '旧显示名' } },
    room_type: 'private',
    agents: [-1, 7],
  });

  it('按所属 agent 的 display_name 能搜到控制房', () => {
    expect(matchesRoomQuery(controlRoom, '小马哥', AGENTS)).toBe(true);
    expect(matchesRoomQuery(controlRoom, '不存在的名字', AGENTS)).toBe(false);
  });

  it('原来按 room_name 匹配的逻辑不失效', () => {
    expect(matchesRoomQuery(controlRoom, 'legacy_room_name', AGENTS)).toBe(true);
    expect(matchesRoomQuery(controlRoom, 'legacy', AGENTS)).toBe(true);
  });

  it('非控制房仍按自己的 display_name / room_name 匹配', () => {
    const groupRoom = room({
      room_id: 201,
      room_name: '研发群',
      i18n: { display_name: { 'zh-CN': '研发总群' } },
      room_type: 'group',
      agents: [-1, 7, 8],
    });
    expect(matchesRoomQuery(groupRoom, '研发总群', AGENTS)).toBe(true);
    expect(matchesRoomQuery(groupRoom, '研发群', AGENTS)).toBe(true);
    expect(matchesRoomQuery(groupRoom, '小马哥', AGENTS)).toBe(false);
  });

  it('空搜索词命中一切（既有行为不变）', () => {
    expect(matchesRoomQuery(controlRoom, '', AGENTS)).toBe(true);
  });
});
