import type { RawMessageInfo, RawRoomInfo, RawRoomLastMessageInfo } from './types/raw';
import { makeWsUrl, requestJson, withSearch } from './client';
import { normalizeRoom } from './normalizers/room';
import type { RoomInfo } from '../types';

export async function getRooms(teamId?: number): Promise<RoomInfo[]> {
  const data = await requestJson<{ rooms: RawRoomInfo[] }>(
    withSearch('/rooms/list.json', { team_id: teamId }),
  );
  return data.rooms.map(normalizeRoom);
}

export async function createTeamRoom(teamId: number, payload: {
  name: string;
  agent_ids: number[];
  initial_topic?: string | null;
  max_turns?: number;
}): Promise<{ status: string; room_name: string }> {
  const { max_turns, ...rest } = payload;
  return requestJson(`/teams/${teamId}/rooms/create.json`, {
    method: 'POST',
    body: JSON.stringify({
      initial_topic: null,
      ...rest,
      ...(max_turns !== undefined ? { max_rounds: max_turns } : {}),
    }),
  });
}

export async function updateTeamRoom(teamId: number, roomId: number, payload: {
  name?: string;
}): Promise<{ status: string; room_name: string }> {
  return requestJson(`/teams/${teamId}/rooms/${roomId}/modify.json`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function deleteTeamRoom(
  teamId: number,
  roomId: number,
): Promise<{ status: string; room_name: string }> {
  return requestJson(`/teams/${teamId}/rooms/${roomId}/delete.json`, {
    method: 'POST',
  });
}

export type RoomPinResult = {
  status: 'pinned' | 'unpinned';
  room_id: number;
  /** 持久化后的置顶序号；null = 未置顶（取消置顶后）。 */
  pin_order: number | null;
};

/**
 * 置顶 / 取消置顶（#465；#472 起回显只有 `pin_order` 一列）。返回**持久化后的真实值**，
 * 调用方据此更新本地 store，不必重拉整张房间表（置顶是纯展示属性，重拉会连同预览/未读一起抖动）。
 */
export async function setTeamRoomPinned(teamId: number, roomId: number, pinned: boolean): Promise<RoomPinResult> {
  return requestJson<RoomPinResult>(`/teams/${teamId}/rooms/${roomId}/pin.json`, {
    method: 'POST',
    body: JSON.stringify({ pinned }),
  });
}

export type RoomHideResult = {
  status?: 'hidden' | 'shown';
  /** 持久化后的真实标记（服务端回显）。 */
  hidden: boolean;
};

/**
 * #634：设置 / 解除「不显示该聊天」。
 *
 * 契约：`POST /teams/{team_id}/rooms/{room_id}/hide.json`，body `{"hidden": true|false}`
 * → `{"hidden": <bool>}`（可能附带 `status`）。与置顶同一路数：**不重拉房间表**，调用方用
 * 回显值就地回写本地 store（重拉会把 preview / 未读一起抖一次）。
 * 语义由后端保证：隐藏不清未读、保留 `pin_order`；房间收到新消息时后端自动把 hidden 清回 false。
 */
export async function setTeamRoomHidden(
  teamId: number,
  roomId: number,
  hidden: boolean,
): Promise<RoomHideResult> {
  const data = await requestJson<Partial<RoomHideResult>>(
    `/teams/${teamId}/rooms/${roomId}/hide.json`,
    {
      method: 'POST',
      body: JSON.stringify({ hidden }),
    },
  );
  // 回显缺失 / 类型不对时退回「请求意图」（2xx 已表示服务端受理），不让本地凭 undefined 乱判。
  return {
    ...data,
    hidden: typeof data?.hidden === 'boolean' ? data.hidden : hidden,
  };
}

export type RoomPinMoveResult = {
  status: 'moved';
  room_id: number;
  /** 移动后该房间在置顶段内的新位置（0-based，服务端已钳到 0..n-1）。 */
  pin_order: number;
};

/**
 * 调整置顶段内顺序（#472）。
 *
 * `toIndex` 指**置顶段内**的目标位置（0-based），越界由服务端钳到首/尾。
 * 上移箭头 = 当前位置 - 1，下移 = 当前位置 + 1；用目标位置而不是「上移/下移」，
 * 是为了让将来的拖拽（拖到第 n 位）复用同一个接口。
 */
export async function moveTeamRoomPin(
  teamId: number,
  roomId: number,
  toIndex: number,
): Promise<RoomPinMoveResult> {
  return requestJson<RoomPinMoveResult>(`/teams/${teamId}/rooms/${roomId}/pin/move.json`, {
    method: 'POST',
    body: JSON.stringify({ to_index: toIndex }),
  });
}

export type GetRoomMessagesOptions = {
  limit?: number;
  beforeId?: number | null;
};

export type RoomMessagesPage = {
  messages: RawMessageInfo[];
  hasMore: boolean;
};

export async function getRoomMessages(
  roomId: number,
  options?: GetRoomMessagesOptions,
): Promise<RoomMessagesPage> {
  const data = await requestJson<{
    messages: RawMessageInfo[];
    pagination?: {
      has_more?: boolean;
    };
  }>(
    withSearch(`/rooms/${roomId}/messages/list.json`, {
      limit: options?.limit,
      before_id: options?.beforeId,
    }),
  );
  return {
    messages: data.messages ?? [],
    hasMore: Boolean(data.pagination?.has_more),
  };
}

export async function getRoomLastMessages(roomIds: number[]): Promise<RawRoomLastMessageInfo[]> {
  const data = await requestJson<{
    messages: RawRoomLastMessageInfo[];
  }>('/rooms/last_messages.json', {
    method: 'POST',
    body: JSON.stringify({ room_ids: roomIds }),
  });
  return data.messages ?? [];
}

/**
 * 发送房间消息（#527：可携带图片附件）。
 *
 * `resourceIds` 是**已上传**的团队资源 ID（设计 §2.2 契约字段名 `resource_ids`）；
 * 允许 `content` 为空（纯图片）。上传由调用方在发送前完成，这里只发消息。
 */
export async function postRoomMessage(
  roomId: number,
  content: string,
  insertImmediately = false,
  resourceIds: number[] = [],
): Promise<void> {
  await requestJson(`/rooms/${roomId}/messages/send.json`, {
    method: 'POST',
    body: JSON.stringify({
      content,
      insert_immediately: insertImmediately,
      ...(resourceIds.length > 0 ? { resource_ids: resourceIds } : {}),
    }),
  });
}

export async function escalateMessageToImmediate(roomId: number, msgId: number): Promise<void> {
  await requestJson(`/rooms/${roomId}/messages/${msgId}/escalate_to_immediate.json`, {
    method: 'POST',
  });
}

/**
 * 撤回一条尚未被 Agent 读取的消息（#715 后端契约，`msgId` = 消息 `db_id`）。
 *
 * 成功 200 返回 10 键（`status` + `room_id` / `message_id` / `seq` / `latest_message` /
 * `operator_unread` / `operator_read_index` / `agent_read_index` / `state` /
 * `current_turn_agent_id` / `need_scheduling`），其中 `latest_message` 为删除后房间内
 * `seq` 最大的那条消息（**房间已空时为 `null`**）。
 *
 * 错误 400 的 `error_code`：`room_not_found` / `room_not_ready` /
 * `room_recall_not_supported` / `message_not_found`（含重复撤回、跨房，前端按幂等成功处理）/
 * `message_recall_forbidden` / `message_already_read`。前端按错误码给出场景化提示，
 * 所以走 `suppressGlobalError`（避免与场景提示弹两条），错误码由 `getApiErrorCode` 读。
 */
export type RecallRoomMessageResult = {
  status: string;
  room_id: number;
  message_id: number;
  seq: number | null;
  /** 删除后房间内最新一条消息（与 `/rooms/last_messages.json` 元素同形）；房间已空时为 null。 */
  latest_message: RawRoomLastMessageInfo | null;
  /** 后端权威重算的 Operator 未读条数。 */
  operator_unread: number;
  /** Operator 读游标（下一条待读的 seq）；从未打开过房间时为 null。 */
  operator_read_index: number | null;
  agent_read_index: Record<string, number>;
  /** 撤回并完成调度联动**之后**的房间状态名（如 `IDLE` / `SCHEDULING`）。 */
  state: string;
  current_turn_agent_id: number | null;
  need_scheduling: boolean;
};

export async function recallRoomMessage(roomId: number, msgId: number): Promise<RecallRoomMessageResult> {
  return requestJson<RecallRoomMessageResult>(
    `/rooms/${roomId}/messages/${msgId}/recall.json`,
    { method: 'POST' },
    { suppressGlobalError: true },
  );
}

export type RoomReadResult = {
  room_id: number;
  /** 持久化后的 Operator 读游标：下一条待读的 seq。 */
  operator_read_index: number;
  /** 按该游标算出的未读条数。 */
  operator_unread: number;
};

/**
 * 把 Operator 的读游标持久化到服务端（#516）。
 *
 * `readSeq` = 本地已经看到的最大消息 seq；省略表示「按服务端当前最新消息推进」
 * （用于刚进入房间、本地还没有消息列表的时刻）。服务端只增不减，因此乱序/延迟到达
 * 的请求不会把已读回退。
 */
export async function markRoomRead(roomId: number, readSeq?: number): Promise<RoomReadResult> {
  return requestJson<RoomReadResult>(`/rooms/${roomId}/read.json`, {
    method: 'POST',
    body: JSON.stringify(readSeq === undefined ? {} : { read_seq: readSeq }),
  });
}

export function createEventsSocket(): WebSocket {
  return new WebSocket(makeWsUrl('/ws/events.json'));
}

// ── System Status & Quick Init (V13) ──
