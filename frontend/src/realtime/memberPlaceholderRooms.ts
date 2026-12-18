/**
 * #568：左侧会话列表的「成员占位条目」。
 *
 * 背景（Operator 2026-12-14 17:28 拍板「左侧应显示『成员 + 房间』：没有房间的成员也要显示」）：
 * 没有任何控制房（私聊房）的在职成员，在会话列表里根本不可达 ⇒ 列表里补一条**合成占位条目**，
 * 与私聊控制房同形渲染（头像 + 显示名 + 状态点），点击时懒创建该成员的控制房再进入。
 *
 * 关键约定（都不许静默破）：
 * - **纯前端**：不预建房间、不动后端；占位条目只活在「列表派生结果」里，不写入 rooms store；
 * - **哨兵 id**：`room_id = -agentId`（真实房间 id 恒为正，永不冲突），并挂 `placeholder_agent_id` 标记；
 * - **去重**：该成员一旦有了真控制房（`controlRoomAgentId(room) === agent.id`），占位条目不再合成；
 * - **不编假数据**：无 `preview` / 无 `unread` / 无 `last_message_time` / `pin_order = null`（不可置顶）。
 */
import { OPERATOR_AGENT_ID, controlRoomAgentId, placeholderRoomId } from './roomOrdering';
import type { AgentInfo, RoomState } from '../types';

/** 「在职」成员：与 `filterOnboardAgents` 同一判据（非 special 且不是在离职态）。 */
export function isOnboardAgent(agent: AgentInfo): boolean {
  return !agent.special && String(agent.employ_status ?? '').toUpperCase() !== 'OFF_BOARD';
}

/**
 * 把一名在职成员包成占位条目：形态等价于「只有 Operator 与该成员」的私聊控制房，
 * 这样现有的 `privateRoomAgent()` / 头像 / 状态点 / 搜索 / 隐藏开关分支都自然走通。
 */
export function buildMemberPlaceholderRoom(agent: AgentInfo & { id: number }): RoomState {
  return {
    room_id: placeholderRoomId(agent.id),
    room_name: agent.name,
    i18n: agent.i18n ?? {},
    room_type: 'private',
    state: 'idle',
    need_scheduling: false,
    agents: [OPERATOR_AGENT_ID, agent.id],
    tags: [],
    biz_id: null,
    pin_order: null,
    // #634：占位条目不是真房间，永远不隐藏（它也不支持「不显示该聊天」）。
    hidden: false,
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    placeholder_agent_id: agent.id,
  };
}

/**
 * 给「没有任何控制房的在职成员」补占位条目（返回新数组，不修改入参）。
 *
 * `rooms` 必须是**过滤前**的完整房间表 —— 用过滤后的表会把「被搜索词筛掉的真控制房」
 * 误判成「没有控制房」，从而凭空多出重复条目。
 */
export function appendMemberPlaceholderRooms(
  rooms: readonly RoomState[],
  agents: readonly AgentInfo[],
): RoomState[] {
  const covered = new Set<number>();
  for (const room of rooms) {
    const ownerId = controlRoomAgentId(room);
    if (ownerId !== null) {
      covered.add(ownerId);
    }
  }

  const placeholders: RoomState[] = [];
  for (const agent of agents) {
    if (typeof agent.id !== 'number' || agent.id <= 0) {
      continue;
    }
    if (!isOnboardAgent(agent) || covered.has(agent.id)) {
      continue;
    }
    placeholders.push(buildMemberPlaceholderRoom({ ...agent, id: agent.id }));
  }

  return placeholders.length > 0 ? [...rooms, ...placeholders] : [...rooms];
}
