import type { AgentInfo, RoomState } from '../types';
import { controlRoomAgentId, placeholderAgentIdOf } from '../realtime/roomOrdering';
import { displayName, i18nText } from './index';
import { renderMarkdownPreviewText } from './markdown';

const SENDER_SEPARATOR = ': ';

/**
 * 解析房间展示名所需的房间身份字段（`RoomState` 天然满足）。
 * `room_type` / `agents` / `placeholder_agent_id` 用于判定「这间房是不是控制房」。
 */
export type RoomNameSource = Pick<
  RoomState,
  'room_name' | 'i18n' | 'room_type' | 'agents' | 'placeholder_agent_id'
>;

/** 能提供展示名的 Agent 最小形状：`AgentInfo` 与 `RoomMemberProfile` 都满足。 */
export type RoomOwnerAgent = Pick<AgentInfo, 'id' | 'name' | 'i18n'>;

/**
 * #623：控制房（含「没有控制房成员」的占位条目）所属的 agent id；非控制房返回 null。
 * - 占位条目：owner 直接写在 `placeholder_agent_id`（#568）；
 * - 真实控制房：私聊且成员含 Operator ⇒ 除 Operator 外那名 agent（`controlRoomAgentId`）。
 */
export function controlRoomOwnerAgentId(room: RoomNameSource): number | null {
  const placeholderAgentId = placeholderAgentIdOf(room);
  if (placeholderAgentId !== null) {
    return placeholderAgentId;
  }
  return controlRoomAgentId(room);
}

/**
 * 房间展示名。
 *
 * #623（Operator 2026-12-18）：「对控制房间，前端在处理的时候，统一取 agent 的 display name
 * 作为房间名字，忽略 room 自己的名字」。
 *
 * - 控制房（含占位条目）：取 `agents` 里所属 agent 的展示名（`displayName(agent)`）—— 旧控制房
 *   的 `room.name` / `room.i18n` 是历史值（后端 #608 只改了新建控制房的命名），不能再当展示名；
 * - 非控制房（群聊 / 部门房）：口径不变，`i18nText(room.i18n, 'display_name', room.room_name)`；
 * - 拿不到 `agents` 或表里查无此人：回退到房间自己的名字（宁可显示旧名，也不要空标题）。
 */
export function roomDisplayName(
  room: RoomNameSource,
  agents?: readonly RoomOwnerAgent[] | null,
): string {
  const ownerAgentId = controlRoomOwnerAgentId(room);
  if (ownerAgentId !== null && Array.isArray(agents)) {
    const owner = agents.find((agent) => agent.id === ownerAgentId);
    if (owner) {
      return displayName(owner);
    }
  }
  return i18nText(room.i18n, 'display_name', room.room_name);
}

/**
 * 本地房间搜索匹配：按**显示出来的名字**（控制房 = 所属 agent 的 display_name）与原始
 * `room_name` 匹配（与 `roomDisplayName` 同口径）。
 */
export function matchesRoomQuery(
  room: RoomNameSource,
  normalizedNeedle: string,
  agents?: readonly RoomOwnerAgent[] | null,
): boolean {
  if (!normalizedNeedle) {
    return true;
  }
  return (
    roomDisplayName(room, agents).toLowerCase().includes(normalizedNeedle)
    || room.room_name.toLowerCase().includes(normalizedNeedle)
  );
}

function stripResidualMarkers(text: string): string {
  return text
    .replace(/\*{2,}/g, '')
    .replace(/_{2,}/g, '')
    .replace(/~~/g, '')
    .replace(/`/g, '');
}

/** 把「发送人: 正文」拆成两段。没有分隔符时整串当正文（发送人为空）。 */
export function splitRoomPreview(preview: string | null | undefined): { sender: string; body: string } {
  const raw = preview ?? '';
  const index = raw.indexOf(SENDER_SEPARATOR);
  if (index <= 0) {
    return { sender: '', body: raw };
  }
  return { sender: raw.slice(0, index), body: raw.slice(index + SENDER_SEPARATOR.length) };
}

/**
 * 摘要行单行纯文本清洗：将 Markdown 标记压平成可读文本，同时按私聊/群聊控制是否保留发送人前缀。
 */
export function cleanRoomPreview(
  preview: string | null | undefined,
  fallback: { empty: string; symbolOnly: string },
  options?: {
    keepSender?: boolean;
  },
): string {
  const { sender, body } = splitRoomPreview(preview);
  const cleanedBody = stripResidualMarkers(renderMarkdownPreviewText(body))
    .replace(/\s+/g, ' ')
    .trim();

  const text = cleanedBody || (body.trim() ? fallback.symbolOnly : fallback.empty);
  const withSender = options?.keepSender !== false && sender !== '';
  return withSender ? `${sender}${SENDER_SEPARATOR}${text}` : text;
}
