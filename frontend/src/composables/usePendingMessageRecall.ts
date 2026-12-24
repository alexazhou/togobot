import { computed, ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue';
import { getApiErrorCode, recallRoomMessage } from '../api';
import type { RecallRoomMessageResult } from '../api';
import { applyRoomMessageRemoved, normalizeMessage, removeRoomMessageLocally } from '../realtime/runtimeStore';
import type { MessageInfo } from '../types';

/**
 * 撤回成功那一刻的快照（#716）。
 *
 * 撤回成功后消息会从本地缓存里消失，草稿回填只能靠**撤回前**量到的文本与附件数。
 */
export type RecalledMessageSnapshot = {
  content: string;
  attachmentCount: number;
};

/**
 * 场景化提示的种类：
 * - `image`：已撤回，但消息带图片附件 ⇒ 提示「N 张图片需重新选择」（不是错误）；
 * - `error`：撤回失败（已读 / 其它）。
 */
export type PendingRecallNoticeKind = 'image' | 'error';

export interface UsePendingMessageRecallOptions {
  teamId: MaybeRefOrGetter<number | null | undefined>;
  roomId: MaybeRefOrGetter<number | null>;
  /** 是否允许撤回（控制房门控）。省略 = true（活动督导面板是控制房专属入口）。 */
  canRecall?: MaybeRefOrGetter<boolean>;
  /** 撤回前按 db_id 取本地那条消息（快照文本与附件数）。取不到时按空文本继续。 */
  findMessage: (dbId: number) => MessageInfo | null;
  /** 场景化提示；空串表示清除该类提示。 */
  onNotice: (message: string, kind: PendingRecallNoticeKind) => void;
  /** 撤回成功后交给宿主回填草稿（宿主自己判「空草稿才填」与高度自适应）。 */
  onRecalled?: (snapshot: RecalledMessageSnapshot) => void;
  t: (key: string, params?: Record<string, unknown>) => string;
}

export interface PendingMessageRecallController {
  /** 正在撤回中的消息 db_id（按钮变「撤回中…」并禁用、与「立即引导」双向互斥）。 */
  recallingIds: Ref<number[]>;
  handleRecallMessage: (dbId: number) => Promise<void>;
}

/**
 * 控制房待读消息撤回的共用控制器（#716）：聊天页与 Agent 活动督导面板同一份实现。
 *
 * 链路：`POST /rooms/<roomId>/messages/<dbId>/recall.json` →（成功 / 幂等）本地移除 +
 * 会话列表联动 → 草稿回填 + 场景化提示。错误按后端 `error_code` 分流：
 * - `message_not_found`：连点 / 重试时后端已删过 ⇒ **按幂等成功**处理（确保本地已移除、
 *   不弹错误提示、不回填草稿）；
 * - `message_already_read`：Agent 已读 ⇒ 提示「该消息已被 Agent 读取，无法撤回」；
 * - 其它（含网络异常）：提示「消息撤回失败」。
 */
export function usePendingMessageRecall(options: UsePendingMessageRecallOptions): PendingMessageRecallController {
  const recallingIds = ref<number[]>([]);
  const canRecall = computed(() => (
    options.canRecall === undefined ? true : toValue(options.canRecall)
  ));

  function applyRecallResult(roomId: number, dbId: number, result: RecallRoomMessageResult): void {
    const state = typeof result.state === 'string' ? result.state.trim().toLowerCase() : '';
    applyRoomMessageRemoved({
      teamId: toValue(options.teamId) ?? null,
      roomId: result.room_id ?? roomId,
      messageId: result.message_id ?? dbId,
      latestMessage: result.latest_message
        ? normalizeMessage(toValue(options.teamId) ?? 0, result.latest_message)
        : null,
      operatorUnread: result.operator_unread,
      state: state || undefined,
      currentTurnAgentId: result.current_turn_agent_id,
      needScheduling: Boolean(result.need_scheduling),
      agentReadIndex: result.agent_read_index,
    });
  }

  async function handleRecallMessage(dbId: number): Promise<void> {
    const roomId = toValue(options.roomId);
    if (roomId === null || !canRecall.value || recallingIds.value.includes(dbId)) {
      return;
    }

    const snapshotMessage = options.findMessage(dbId);
    const snapshot: RecalledMessageSnapshot = {
      content: snapshotMessage?.content ?? '',
      attachmentCount: snapshotMessage?.attachments?.length ?? 0,
    };

    options.onNotice('', 'error');
    options.onNotice('', 'image');
    recallingIds.value = [...recallingIds.value, dbId];

    try {
      const result = await recallRoomMessage(roomId, dbId);
      applyRecallResult(roomId, dbId, result);
      options.onRecalled?.(snapshot);
      if (snapshot.attachmentCount > 0) {
        options.onNotice(
          options.t('chat.recallImagesNotice', { count: snapshot.attachmentCount }),
          'image',
        );
      }
    } catch (error) {
      const errorCode = getApiErrorCode(error);
      if (errorCode === 'message_not_found') {
        // 幂等成功：后端已删过（连点 / 重试 / 别的端已撤回）⇒ 只确保本地也摘掉，不报错、不回填。
        removeRoomMessageLocally(roomId, dbId);
        return;
      }
      if (errorCode === 'message_already_read') {
        options.onNotice(options.t('chat.recallAlreadyRead'), 'error');
        return;
      }
      options.onNotice(options.t('chat.recallFailed'), 'error');
      console.error('[usePendingMessageRecall] recall message failed', error);
    } finally {
      recallingIds.value = recallingIds.value.filter((id) => id !== dbId);
    }
  }

  return { recallingIds, handleRecallMessage };
}
