import type { RoomState } from '../types';

/**
 * 「当前身份能不能在这个房间发言」的共用判定（#630）。
 *
 * 口径与后端 `chatRoom.can_post_message(sender_id)` 对齐：只有当 `sender_id` 在房间
 * 成员（`agents`）里才可发言。Operator 的固定 id 是 `-1`，所以「Operator 在房间成员
 * 里」⇔ 可发言；不在（典型是**两个 Agent 之间的私聊房**）⇔ **观察模式**：
 * 输入区换成提示、不发请求（而不是让用户输完点发送再吃后端 400）。
 *
 * PC `ConsoleChatPanel` 与手机端 `MobileChatPage` 共用本模块 —— 两端同一个判定、
 * 同一套提示文案（`chat.observeMode` / `chat.teamDisabled`），不各写一份。
 */
export const OPERATOR_MEMBER_ID = -1;

/** Operator 是否是该房间的成员（= 是否可发言）。 */
export function canOperatorComposeInRoom(room: RoomState | null | undefined): boolean {
  if (!room || !Array.isArray(room.agents)) {
    return false;
  }
  return room.agents.includes(OPERATOR_MEMBER_ID);
}

/**
 * 团队启用状态（后端 `enabled` 可能是 boolean 也可能落到 0/1）。
 * 缺省（团队列表还没拉回来 / 取不到该团队）按**启用**算 —— 不因数据没到就先禁用输入。
 * 与 PC `App.vue` 的 `activeTeamEnabled` 同一口径。
 */
export function isTeamEnabledFlag(enabled: unknown): boolean {
  return enabled !== false && enabled !== 0;
}

/**
 * 输入区上方的不可发言提示：非空时两端都不渲染输入框（PC `ChatComposer` 的
 * `composer-hint`、手机端 `MobileChatComposer` 的 `mx-composer__notice`）。
 * 返回 `''` 表示可发言。
 */
export function resolveComposerNotice(options: {
  teamEnabled: boolean;
  room: RoomState | null | undefined;
  t: (key: string) => string;
}): string {
  if (!options.teamEnabled) {
    return options.t('chat.teamDisabled');
  }
  if (!options.room || canOperatorComposeInRoom(options.room)) {
    return '';
  }
  return options.t('chat.observeMode');
}
