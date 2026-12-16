import type { MessageInfo } from '../../types';

/**
 * #610：消息列表**末尾那条**的稳定标识。
 *
 * 用途：区分「末尾追加了一条新消息」与两类不该跳到底部的变化——
 * 1. **向上 prepend 更早历史**（长度也变大，且走同一个 `messages` watch）；
 * 2. 存量消息的深变化（状态翻转、内容修订等，`deep: true` 的 watch 同样会触发）。
 *
 * 所以判据不能是「长度变大」，也不能是「watch 触发了」，而只能是「末尾这条换了」。
 *
 * 取值优先级：`db_id`（服务端主键）→ `seq`（插入即分配，必填）→ 时间+发送者+内容（夹具兜底）。
 */
export function resolveMessageTailKey(messages: MessageInfo[]): string | null {
  const last = messages[messages.length - 1];
  if (!last) {
    return null;
  }
  if (last.db_id !== null && last.db_id !== undefined) {
    return `db:${last.db_id}`;
  }
  if (last.seq !== null && last.seq !== undefined) {
    return `seq:${last.seq}`;
  }
  return `tmp:${last.time}|${last.sender_id}|${last.content}`;
}
