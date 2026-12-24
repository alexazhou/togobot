import type { MessageInfo } from '../../../types';
import { OPERATOR_ID } from '../../../realtime/readCursor';

/**
 * 待读浮层（聊天页）与待读区（Agent 活动面板）共用的数据结构。
 *
 * 设计原则（设计文档 5.3）：**组件不关心读游标、房间类型这些业务判断**。
 * 调用方先算好「哪些消息待读、状态是什么、发送者怎么显示」，再把 `PendingMessageItem`
 * 交给组件；组件只负责展示与交互。这样两处只是数据来源不同，展示完全一致。
 */

/** 待读状态。加急的会在下一个安全边界注入，排队的等本轮结束。 */
export type PendingStatus = 'pending-immediate' | 'queued';

export interface PendingSender {
  displayName: string;
  avatarUrl: string;
  /** 是否可点击头像跳转 Agent。Operator / SYSTEM 不可点。 */
  clickable: boolean;
}

export interface PendingMessageItem {
  /**
   * 列表 key。用 `db_id` 优先，兜底 `time + sender_id`（DB 未落库的消息没有 db_id），
   * 同一批消息里保证唯一，且消息「转正」后 key 不变，避免展开状态乱跳。
   */
  key: string;
  message: MessageInfo;
  status: PendingStatus;
  sender: PendingSender;
}

/**
 * 构造列表 key。抽成函数而不是内联在调用方：两处接入必须用同一套规则，
 * 否则同一个消息在两处会有不同 key，展开状态就无法对齐。
 */
export function buildPendingKey(message: MessageInfo, index = 0): string {
  if (message.db_id !== null && message.db_id !== undefined) {
    return String(message.db_id);
  }
  return `${message.time}-${message.sender_id}-${index}`;
}

/**
 * #716：这一条**本身**是否可撤回 —— 必须由 Operator 本人发出（`sender_id === -1`）且已落库
 * （`db_id` 非空）。房间是否支持撤回（`CONTROL`）由调用方的 `canRecall` 另行门控：
 * 两个条件缺一不可，所以拆成纯函数给卡片与键盘「↑ 撤回」共用同一份判据。
 */
export function isRecallablePendingMessage(message: Pick<MessageInfo, 'sender_id' | 'db_id'>): boolean {
  return message.sender_id === OPERATOR_ID
    && message.db_id !== null
    && message.db_id !== undefined;
}

/**
 * #716：输入框聚焦时按 ↑ 触发撤回 —— 取**最新一条**可撤回的待读消息（列表按 seq 升序，
 * 从尾往前找）。跳过正在撤回中的那几条（连按 ↑ 依次撤回剩下的）。
 *
 * 取最新的而不是最早的：与待读浮层「我刚发的消息去哪了」同一口径。
 */
export function pickLatestRecallablePendingId(
  items: readonly PendingMessageItem[],
  recallingIds: readonly number[] = [],
): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const message = items[index]?.message;
    if (!message || !isRecallablePendingMessage(message)) {
      continue;
    }
    const dbId = message.db_id;
    if (dbId === null || dbId === undefined || recallingIds.includes(dbId)) {
      continue;
    }
    return dbId;
  }
  return null;
}
