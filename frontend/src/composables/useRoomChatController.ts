import { computed, onBeforeUnmount, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { escalateMessageToImmediate, postRoomMessage } from '../api';
import { connectionState } from '../appUiState';
import {
  describeRejectedImages,
  uploadImagesForSend,
  useChatImageAttachments,
} from './useChatImageAttachments';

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
  t: (key: string, params?: Record<string, unknown>) => string;
  sendFailedMessage?: () => string;
  onError?: (message: string) => void;
  onSent?: () => void | Promise<void>;
}) {
  const sending = ref(false);
  const sendError = ref('');
  const escalatingMessageIds = ref<number[]>([]);
  const imageDropUnsupportedNotice = ref('');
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
    return describeRejectedImages(imageAttachments.rejected.value, options.t);
  });

  function reportError(message: string): void {
    sendError.value = message;
    options.onError?.(message);
  }

  function handleAddImages(files: File[]): void {
    imageDropUnsupportedNotice.value = '';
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
    handleAddImages,
    handleRemoveImage,
    handleRetryImage,
    handleImageDropUnsupported,
    handleSubmit,
    handleEscalateMessage,
  };
}
