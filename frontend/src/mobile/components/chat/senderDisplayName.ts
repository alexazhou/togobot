/**
 * 手机端消息的「发送者展示名」——与 PC `MessageStream.resolveSenderDisplayName` 同口径。
 *
 * 为什么需要它：`MessageInfo.sender_display_name` 是**读时派生**的字段（`room_messages`
 * 表里没有这一列）。HTTP 历史路径由 `normalizeMessage` 按 `sender_id` 解析，WS 实时路径
 * 拿到的是后端广播的值——operator / 系统消息那边没有人赋值，是空串（#546）。
 * 手机端原来直接 `sender_display_name || '—'`，于是实时收到的 operator 消息渲染成破折号。
 *
 * 兜底口径与 PC 完全一致（`-1` → OPERATOR、`-2` → SYSTEM、查不到 → `String(senderId)`），
 * 这样「刷新后」和「实时收到」两种情况显示同一个名字，也不会再出现一个无信息量的 `—`。
 */

/** 操作者（人）的虚拟发送者 id，与 `realtime/readCursor.ts` 的 `OPERATOR_ID` 一致。 */
const OPERATOR_SENDER_ID = -1;
/** 系统消息的虚拟发送者 id，与后端 `SpecialAgent.SYSTEM` 一致。 */
const SYSTEM_SENDER_ID = -2;

/**
 * 取消息发送者的展示名。
 *
 * @param senderId 消息里的 `sender_id`
 * @param displayName 消息自带的名字（可为空/空白，实时路径常见）
 */
export function resolveSenderDisplayName(
  senderId: number,
  displayName?: string | null,
): string {
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  if (name) {
    return name;
  }
  if (senderId === OPERATOR_SENDER_ID) {
    return 'OPERATOR';
  }
  if (senderId === SYSTEM_SENDER_ID) {
    return 'SYSTEM';
  }
  return String(senderId);
}
