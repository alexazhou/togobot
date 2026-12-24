import { computed, onBeforeUnmount, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { escalateMessageToImmediate, postRoomMessage } from '../api';
import { connectionState } from '../appUiState';
import type { MessageInfo } from '../types';
import {
  describeRejectedImages,
  uploadImagesForSend,
  useChatImageAttachments,
} from './useChatImageAttachments';
import { usePendingMessageRecall } from './usePendingMessageRecall';

/**
 * 监听 WebSocket 从断线恢复到 `connected` 的转换并触发状态补拉（排除首次 `connecting -> connected`）。
 */
export function useWsReconnectRefresh(
  enabled: MaybeRefOrGetter<boolean>,
  onReconnect: () => void,
): void {
  watch(
    () => connectionState.value,
    (state, previousState) => {
      if (
        !toValue(enabled)
        || state !== 'connected'
        || previousState === 'connected'
        || previousState === 'connecting'
      ) {
        return;
      }
      onReconnect();
    },
  );
}

/**
 * 跨端共享房间发言、待发图片上传/重试/草稿保留与排队消息「立即引导」状态控制器。
 */
export function useRoomChatController(options: {
  teamId: MaybeRefOrGetter<number | null | undefined>;
  roomId: MaybeRefOrGetter<number | null>;
  draft: Ref<string>;
  canCompose?: MaybeRefOrGetter<boolean>;
  /** #716：是否允许撤回待读消息（控制房门控）；省略 = 不允许。 */
  canRecall?: MaybeRefOrGetter<boolean>;
  /** #716：按 db_id 取本地那条消息（撤回前快照文本与附件数）；省略 = 拿不到快照。 */
  findMessage?: (messageId: number) => MessageInfo | null;
  t: (key: string, params?: Record<string, unknown>) => string;
  sendFailedMessage?: () => string;
  onError?: (message: string) => void;
  onSent?: () => void | Promise<void>;
}) {
  const sending = ref(false);
  const sendError = ref('');
  const escalatingMessageIds = ref<number[]>([]);
  const imageDropUnsupportedNotice = ref('');
  /** #716：撤回带图消息后的「N 张图片需重新选择」提示（信息类，走图片提示位而不是错误位）。 */
  const recallImageNotice = ref('');
  const imageAttachments = useChatImageAttachments();

  const isComposeAllowed = computed(() =>
    options.canCompose === undefined ? true : toValue(options.canCompose),
  );

  const canSendMessage = computed(() =>
    isComposeAllowed.value && imageAttachments.canSend(options.draft.value),
  );

  const imageNotice = computed(() => {
    if (imageDropUnsupportedNotice.value) {
      return imageDropUnsupportedNotice.value;
    }
    if (recallImageNotice.value) {
      return recallImageNotice.value;
    }
    return describeRejectedImages(imageAttachments.rejected.value, options.t);
  });

  function reportError(message: string): void {
    sendError.value = message;
    options.onError?.(message);
  }

  function handleAddImages(files: File[]): void {
    imageDropUnsupportedNotice.value = '';
    recallImageNotice.value = '';
    imageAttachments.addFiles(files);
  }

  function handleRemoveImage(localId: string): void {
    imageAttachments.remove(localId);
  }

  function handleRetryImage(localId: string): void {
    const currentTeamId = toValue(options.teamId);
    if (currentTeamId === null || currentTeamId === undefined) {
      return;
    }
    void imageAttachments.retryUpload(currentTeamId, localId);
  }

  function handleImageDropUnsupported(): void {
    imageDropUnsupportedNotice.value = options.t('chat.imageDropUnsupported');
  }

  async function handleSubmit(): Promise<boolean> {
    const content = options.draft.value.trim();
    const currentRoomId = toValue(options.roomId);
    const currentTeamId = toValue(options.teamId);
    const hasImages = imageAttachments.items.value.length > 0;

    if (
      sending.value
      || currentRoomId === null
      || !isComposeAllowed.value
      || (!content && !hasImages)
    ) {
      return false;
    }

    sending.value = true;
    reportError('');
    imageDropUnsupportedNotice.value = '';
    recallImageNotice.value = '';

    try {
      const uploadResult = await uploadImagesForSend(imageAttachments, currentTeamId, options.t);
      if (!uploadResult.ok) {
        reportError(uploadResult.errorMessage);
        return false;
      }

      await postRoomMessage(currentRoomId, content, false, uploadResult.resourceIds);
      options.draft.value = '';
      imageAttachments.clear();
      await options.onSent?.();
      return true;
    } catch (error) {
      const msg = options.sendFailedMessage
        ? options.sendFailedMessage()
        : options.t('chat.sendFailed');
      reportError(msg);
      console.error('[useRoomChatController] send message failed', error);
      return false;
    } finally {
      sending.value = false;
    }
  }

  async function handleEscalateMessage(messageId: number): Promise<void> {
    const currentRoomId = toValue(options.roomId);
    if (currentRoomId === null || escalatingMessageIds.value.includes(messageId)) {
      return;
    }

    reportError('');
    escalatingMessageIds.value = [...escalatingMessageIds.value, messageId];

    try {
      await escalateMessageToImmediate(currentRoomId, messageId);
    } catch (error) {
      reportError(options.t('chat.escalateFailed'));
      console.error('[useRoomChatController] escalate message failed', error);
    } finally {
      escalatingMessageIds.value = escalatingMessageIds.value.filter((id) => id !== messageId);
    }
  }

  /**
   * #716：待读消息撤回。成功 / 幂等后本地同步由共用控制器做，草稿回填在这里按「空草稿
   * 才填（文本空白且没有待发图片），已有草稿不覆盖」落地。
   */
  const { recallingIds: recallingMessageIds, handleRecallMessage } = usePendingMessageRecall({
    teamId: options.teamId,
    roomId: options.roomId,
    canRecall: options.canRecall,
    findMessage: (dbId) => options.findMessage?.(dbId) ?? null,
    t: options.t,
    onNotice: (message, kind) => {
      if (kind === 'image') {
        recallImageNotice.value = message;
        return;
      }
      reportError(message);
    },
    onRecalled: (snapshot) => {
      if (options.draft.value.trim() !== '' || imageAttachments.items.value.length > 0) {
        return;
      }
      if (!snapshot.content) {
        return;
      }
      options.draft.value = snapshot.content;
    },
  });

  onBeforeUnmount(() => {
    imageAttachments.dispose();
  });

  return {
    sending,
    sendError,
    imageAttachments,
    canSendMessage,
    imageNotice,
    escalatingMessageIds,
    recallingMessageIds,
    handleAddImages,
    handleRemoveImage,
    handleRetryImage,
    handleImageDropUnsupported,
    handleSubmit,
    handleEscalateMessage,
    handleRecallMessage,
  };
}
