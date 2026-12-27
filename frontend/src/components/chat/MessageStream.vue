<script setup lang="ts">
import { getAgentAvatarUrl } from '../../avatar';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { MessageInfo, RoomMemberProfile } from '../../types';
import { bubbleSide, displayName, formatTime, senderColor } from '../../utils';
import MarkdownContent from '../ui/MarkdownContent.vue';
import ChatImageGrid from './ChatImageGrid.vue';
import ChatWorkingIndicator from './ChatWorkingIndicator.vue';
import ImageLightbox from './ImageLightbox.vue';
import { createResizeObserver, useResizeObserver } from '../../composables/useResizeObserver';
import PendingMessageDock from './pending/PendingMessageDock.vue';
import { buildPendingKey, pickLatestRecallablePendingId } from './pending/types';
import type { PendingMessageItem } from './pending/types';
import { resolveMessageTailKey } from './messageTail';
import {
  isUnreadPrivateMessage as isUnreadByReadCursor,
  resolveMessageStatus as resolveMessageStatusByReadCursor,
  resolvePendingStatus,
} from '../../realtime/readCursor';
import type { MessageStatusValue, ReadCursorContext } from '../../realtime/readCursor';

const props = defineProps<{
  messages: MessageInfo[];
  /** #527：当前团队 ID；图片内容按 (teamId, resourceId) 拉取。 */
  teamId?: number | null;
  memberProfiles: RoomMemberProfile[];
  workingAgent?: RoomMemberProfile | null;
  hasMoreHistory?: boolean;
  loadingOlderMessages?: boolean;
  escalatingMessageIds?: number[];
  /** 是否私聊房间。「排队中 / 即将注入」只对私聊中「发往 AI 接收方」的消息成立。 */
  isPrivate?: boolean;
  /** 目标 AI 的读游标（下一条待读的 seq）。未读判定：message.seq >= agentReadSeq。 */
  agentReadSeq?: number;
  /** 私聊房间成员 ID 列表（含 Operator -1 与 AI 正数 ID），用于定位接收方 AI。 */
  roomAgents?: number[];
  /** 房间内各 Agent 的读游标：{ [agentId]: 下一条待读的 seq }。 */
  agentReadIndex?: Record<string, number>;
  /** #716：是否允许撤回待读消息（控制房门控，由 `room.tags` 含 `CONTROL` 决定）。 */
  canRecall?: boolean;
  /** #716：正在撤回中的消息 db_id（「撤回中…」与「立即引导中」双向互斥）。 */
  recallingMessageIds?: number[];
}>();

const emit = defineEmits<{
  clickWorkingAgent: [agentId: number];
  clickAgent: [agentId: number];
  loadOlderMessages: [];
  escalateMessage: [messageId: number];
  recallMessage: [messageId: number];
}>();

const { t } = useI18n();

/** #527 灯箱：只存「已就绪的图片列表 + 起始下标」，内容由 `ChatImageGrid` 提供。 */
const lightboxImages = ref<Array<{ url: string; filename: string }>>([]);
const lightboxIndex = ref(0);

function openImageLightbox(index: number, images: Array<{ url: string; filename: string }>): void {
  lightboxImages.value = images;
  lightboxIndex.value = index;
}

function closeImageLightbox(): void {
  lightboxImages.value = [];
  lightboxIndex.value = 0;
}

const streamRef = useTemplateRef('streamRef');
const contentRef = useTemplateRef('contentRef');
const pendingDockRef = useTemplateRef('pendingDockRef');
const hasScrollbar = ref(false);
const historyLoadRequested = ref(false);
const stickToBottom = ref(true);
let programmaticScroll = false;
/**
 * #610：上一次看到的「末尾消息标识」。
 * 用来分辨 `props.messages` 这次变化是不是**末尾追加了新消息**（收到或自己发出）：
 * 变了就是新消息（→ 无论当前在哪都滚到底）；没变则是向上 prepend 历史或存量消息的深变化
 * （→ 保持原口径，不抢用户正在看的位置）。
 */
let lastTailMessageKey: string | null = resolveMessageTailKey(props.messages);
// 待读浮层是 `v-if` 渲染、节点会换新的，用命令式工厂手动重挂；
// 滚动容器本身在组件生命周期内稳定，交给 `useResizeObserver` 跟随 ref。
const pendingDockObserver = createResizeObserver(() => {
  if (!stickToBottom.value) {
    return;
  }
  scrollToBottom();
  updateScrollbarState();
});
let pendingPrependAnchor: { scrollHeight: number; scrollTop: number } | null = null;

const TOP_HISTORY_LOAD_THRESHOLD_PX = 24;

function resolveSenderProfile(senderId: number): RoomMemberProfile | null {
  return props.memberProfiles.find((member) => member.id === senderId) ?? null;
}

function resolveSenderStableName(senderId: number): string {
  if (senderId === -1) {
    return 'OPERATOR';
  }
  if (senderId === -2) {
    return 'SYSTEM';
  }
  return resolveSenderProfile(senderId)?.name ?? String(senderId);
}

function resolveSenderDisplayName(senderId: number): string {
  if (senderId === -1) {
    return 'OPERATOR';
  }
  if (senderId === -2) {
    return 'SYSTEM';
  }
  const profile = resolveSenderProfile(senderId);
  return profile ? displayName(profile) : String(senderId);
}

function resolveSenderAgentId(senderId: number): number | null {
  if (senderId <= 0) {
    return null;
  }
  return resolveSenderProfile(senderId) ? senderId : null;
}

/** 头像只有指向 Agent 时才可点：点它去 Agent 状态页，点消息本身才是别的去处。 */
function senderAvatarClickable(senderId: number): boolean {
  return resolveSenderAgentId(senderId) !== null;
}

/** 可点击头像的悬停提示：说清「点它会去哪儿」，而不是只重复名字。 */
function senderAvatarHint(senderId: number): string | undefined {
  return senderAvatarClickable(senderId)
    ? t('common.viewAgentStatus', { name: resolveSenderDisplayName(senderId) })
    : undefined;
}

function handleSenderAvatarClick(senderId: number): void {
  const agentId = resolveSenderAgentId(senderId);
  if (agentId === null) {
    return;
  }
  emit('clickAgent', agentId);
}

/**
 * 待读判定的上下文：把 props 里的房间类型、成员、读游标整成一份传给共用纯函数。
 * 判定规则只在 `realtime/readCursor.ts` 里实现一次，聊天页与 Agent 活动面板不会各写一套。
 */
const readCursorCtx = computed<ReadCursorContext>(() => ({
  isPrivate: props.isPrivate,
  roomAgents: props.roomAgents,
  agentReadIndex: props.agentReadIndex,
  agentReadSeq: props.agentReadSeq,
}));

/**
 * 是否为「私聊中发出、接收方 AI 尚未读到」的消息。
 *
 * 两条缺一不可：
 * - `resolveReceiverReadSeq` 非 null：存在接收方 AI 读游标；
 * - `seq >= readSeq`：读游标语义是「下一条待读的 seq」，等于游标的也还没读。
 */
function isUnreadPrivateMessage(message: MessageInfo): boolean {
  return isUnreadByReadCursor(message, readCursorCtx.value);
}

function resolveMessageStatus(message: MessageInfo): MessageStatusValue {
  return resolveMessageStatusByReadCursor(message, readCursorCtx.value);
}

const streamMessages = computed(() => props.messages.filter((message) => !isUnreadPrivateMessage(message)));

/**
 * 待读条目的展示数据。`PendingMessageDock` / `PendingMessageBar` 只负责展示，
 * 「哪些算待读、状态是什么、发送者怎么显示」全部在这里算好再传进去。
 */
const pendingItems = computed<PendingMessageItem[]>(() => {
  const context = readCursorCtx.value;
  return props.messages
    .filter((message) => isUnreadByReadCursor(message, context))
    .map((message, index) => ({
      key: buildPendingKey(message, index),
      message,
      status: resolvePendingStatus(message, context) ?? 'queued',
      sender: {
        displayName: resolveSenderDisplayName(message.sender_id),
        // SYSTEM 消息在主流里是居中的系统提示、不带头像，待读区保持同样处理。
        avatarUrl: bubbleSide(message.sender_id) === 'center'
          ? ''
          : getAgentAvatarUrl(resolveSenderStableName(message.sender_id)),
        clickable: resolveSenderAgentId(message.sender_id) !== null,
      },
    }));
});

const shouldDockWorkingIndicator = computed(
  () => Boolean(props.workingAgent) && pendingItems.value.length === 0,
);

/** 处理中行紧挨在待读队列上方时，两者同属底部状态簇，间距要收窄（见 `.working-indicator--above-queue`）。 */
const isWorkingAboveQueue = computed(
  () => Boolean(props.workingAgent) && pendingItems.value.length > 0,
);

function messageKey(message: MessageInfo, index: number): string {
  return String(message.db_id ?? `${message.time}-${message.sender_id}-${index}`);
}

function pendingImmediateTooltip(): string {
  return t('chat.pendingImmediateTip');
}

/** 待读卡片的头像点击：转成 Agent ID 后沿用既有 `clickAgent` 事件，Operator/SYSTEM 不可点。 */
function handlePendingSenderClick(senderId: number): void {
  const agentId = resolveSenderAgentId(senderId);
  if (agentId === null) {
    return;
  }
  emit('clickAgent', agentId);
}

function updateScrollbarState(): void {
  const stream = streamRef.value;
  if (!stream) {
    hasScrollbar.value = false;
    return;
  }

  hasScrollbar.value = stream.scrollHeight - stream.clientHeight > 1;
}

function isAtBottom(): boolean {
  const stream = streamRef.value;
  if (!stream) return true;
  return stream.scrollTop + stream.clientHeight >= stream.scrollHeight - 2;
}

let settleFrameId: number | null = null;
let programmaticResetFrameId: number | null = null;

function cancelFrame(id: number | null): null {
  if (id !== null) {
    cancelAnimationFrame(id);
  }
  return null;
}

function scrollToBottom(attempt = 0): void {
  const stream = streamRef.value;
  if (!stream) return;
  programmaticScroll = true;
  stream.scrollTop = stream.scrollHeight;
  // 滚到底之后就是「在底部」：不把状态一起翻过来，后续的跟随判断会读到过期的 false
  // （例如强制滚底后「处理中」标记出现、待读浮层变高时不再贴底，最后一条会被裁掉）。
  stickToBottom.value = true;
  programmaticResetFrameId = cancelFrame(programmaticResetFrameId);
  programmaticResetFrameId = requestAnimationFrame(() => {
    programmaticResetFrameId = null;
    programmaticScroll = false;
  });
  if (attempt > 0) {
    return;
  }
  // WKWebView / 异步排版常在下一帧才定型最终高度；复核一次，防止滚到上一帧的底。
  settleFrameId = cancelFrame(settleFrameId);
  settleFrameId = requestAnimationFrame(() => {
    settleFrameId = null;
    if (stickToBottom.value && !pendingPrependAnchor && !isAtBottom()) {
      scrollToBottom(attempt + 1);
    }
  });
}

function requestOlderMessages(): void {
  const stream = streamRef.value;
  if (
    !stream
    || stream.clientHeight <= 0
    || !props.hasMoreHistory
    || props.loadingOlderMessages
    || historyLoadRequested.value
  ) {
    return;
  }

  pendingPrependAnchor = {
    scrollHeight: stream.scrollHeight,
    scrollTop: stream.scrollTop,
  };
  historyLoadRequested.value = true;
  emit('loadOlderMessages');
}

function maybeLoadOlderMessagesForShortViewport(): void {
  const stream = streamRef.value;
  if (
    !stream
    || stream.clientHeight <= 0
    || !props.hasMoreHistory
    || props.loadingOlderMessages
    || historyLoadRequested.value
  ) {
    return;
  }

  if (stream.scrollHeight <= stream.clientHeight + 2) {
    requestOlderMessages();
  }
}

function restorePrependedHistoryAnchor(): void {
  const stream = streamRef.value;
  if (!stream) {
    pendingPrependAnchor = null;
    historyLoadRequested.value = false;
    return;
  }

  if (pendingPrependAnchor) {
    stream.scrollTop = pendingPrependAnchor.scrollTop + (stream.scrollHeight - pendingPrependAnchor.scrollHeight);
  }
  pendingPrependAnchor = null;
  historyLoadRequested.value = false;
}

function handleStreamScroll(): void {
  const stream = streamRef.value;
  if (!stream || stream.clientHeight <= 0) {
    return;
  }

  updateScrollbarState();

  if (!programmaticScroll) {
    stickToBottom.value = isAtBottom();
  }

  if (stream.scrollTop <= TOP_HISTORY_LOAD_THRESHOLD_PX) {
    requestOlderMessages();
  }
}

watch(
  () => props.messages,
  async () => {
    const shouldScroll = stickToBottom.value;
    const tailKey = resolveMessageTailKey(props.messages);
    const tailAppended = tailKey !== null && tailKey !== lastTailMessageKey;
    lastTailMessageKey = tailKey;
    await nextTick();
    updateScrollbarState();
    if (pendingPrependAnchor && !tailAppended) {
      restorePrependedHistoryAnchor();
      maybeLoadOlderMessagesForShortViewport();
      return;
    }
    if (tailAppended) {
      pendingPrependAnchor = null;
      historyLoadRequested.value = false;
    }
    // #610：末尾来了新消息就无条件滚到底——用户正在翻历史也一样（Operator 2026-12-17 口径）；
    // 存量消息的深变化仍只在原本贴底时才跟随。
    if (tailAppended || shouldScroll) scrollToBottom();
    maybeLoadOlderMessagesForShortViewport();
  },
  { deep: true },
);

watch(
  () => props.workingAgent,
  async () => {
    const shouldScroll = stickToBottom.value;
    await nextTick();
    updateScrollbarState();
    if (shouldScroll) scrollToBottom();
  },
);

/**
 * 浮层是 `v-if` 渲染的：从「没有待读」到「有 1 条」时元素才第一次出现，
 * 这时要重新绑 `ResizeObserver`，否则后续展开/折叠的高度变化不会被观察到。
 */
watch(
  () => pendingItems.value.length > 0,
  async () => {
    await nextTick();
    observePendingDock();
  },
  { flush: 'post' },
);

watch(
  () => props.loadingOlderMessages,
  async (loadingOlderMessages, previousLoadingOlderMessages) => {
    if (!previousLoadingOlderMessages || loadingOlderMessages) {
      return;
    }

    await nextTick();
    if (pendingPrependAnchor) {
      restorePrependedHistoryAnchor();
    }
    maybeLoadOlderMessagesForShortViewport();
  },
);

watch(
  () => props.hasMoreHistory,
  async () => {
    await nextTick();
    maybeLoadOlderMessagesForShortViewport();
  },
);

/**
 * 待读浮层高度变化（新增一条、展开、折叠、读走一条）时保持贴底。
 *
 * `.message-stream` 是滚动容器，内容变高不会触发它自身的 `ResizeObserver`（盒子尺寸没变），
 * 所以这里单独观察浮层根元素。用户已经往上翻（`stickToBottom` 为 false）时不动，
 * 否则会把用户正在看的历史内容拽走。
 */
function observePendingDock(): void {
  pendingDockObserver.disconnect();
  // 拿不到节点（浮层还没渲染）时不需要回退测量：等 `v-if` 变成 true 的 watch 会再调一次。
  pendingDockObserver.observe(pendingDockRef.value?.$el as HTMLElement | undefined);
}

onMounted(() => {
  updateScrollbarState();
  scrollToBottom();
  streamRef.value?.addEventListener('scroll', handleStreamScroll, { passive: true });
  maybeLoadOlderMessagesForShortViewport();
  observePendingDock();
});

// 滚动容器自身尺寸变化（窗口缩放、侧栏拖拽、头部换行/banner 显隐）要重算滚动条与贴底。
useResizeObserver(streamRef, () => {
  updateScrollbarState();
  if (stickToBottom.value && !pendingPrependAnchor) {
    scrollToBottom();
  }
  maybeLoadOlderMessagesForShortViewport();
});

// 内部消息内容变化（如图片 Blob 加载完成、异步排版）时，原本贴底则保持贴底。
useResizeObserver(contentRef, () => {
  updateScrollbarState();
  if (stickToBottom.value && !pendingPrependAnchor) {
    scrollToBottom();
  }
});

onBeforeUnmount(() => {
  streamRef.value?.removeEventListener('scroll', handleStreamScroll);
  settleFrameId = cancelFrame(settleFrameId);
  programmaticResetFrameId = cancelFrame(programmaticResetFrameId);
  pendingPrependAnchor = null;
});

/**
 * #716：输入框聚焦时按 ↑ 触发撤回 —— 返回「最新一条可撤回的待读消息 db_id」。
 *
 * 判据（Operator 本人发出 + 已落库 + 不在撤回中）收在 `pending/types.ts` 的共用纯函数里，
 * 与卡片上「撤回」按钮是否显示同源；没有可撤回的条目时返回 null（消费方不拦默认行为）。
 */
function recallLatestPendingId(): number | null {
  return pickLatestRecallablePendingId(pendingItems.value, props.recallingMessageIds ?? []);
}

defineExpose({ recallLatestPendingId });
</script>

<template>
  <div ref="streamRef" class="message-stream" :class="{ 'has-scrollbar': hasScrollbar }">
    <div ref="contentRef" class="message-stream__content">
      <div v-if="loadingOlderMessages" class="history-loader">
        {{ t('chat.loadingOlderMessages') }}
      </div>

      <div
        v-for="(message, index) in streamMessages"
        :key="messageKey(message, index)"
        class="message-row"
        :class="`side-${bubbleSide(message.sender_id)}`"
      >
        <template v-if="bubbleSide(message.sender_id) === 'center'">
          <div class="system-note">
            <MarkdownContent :content="message.content" />
          </div>
        </template>
        <template v-else>
          <div class="message-meta">
            <template v-if="bubbleSide(message.sender_id) === 'left'">
              <img
                class="sender-avatar"
                :class="{ 'avatar-lift': senderAvatarClickable(message.sender_id) }"
                :src="getAgentAvatarUrl(resolveSenderStableName(message.sender_id))"
                :alt="`${resolveSenderDisplayName(message.sender_id)} avatar`"
                :title="senderAvatarHint(message.sender_id)"
                @click="handleSenderAvatarClick(message.sender_id)"
              />
              <span class="sender" :style="{ color: senderColor(resolveSenderStableName(message.sender_id)) }">
                {{ resolveSenderDisplayName(message.sender_id) }}
              </span>
            </template>
            <span class="time">{{ formatTime(message.time) }}</span>
            <span
              v-if="resolveMessageStatus(message) === 'queued'"
              class="msg-status msg-status--queued"
              title="消息排队中，等待 Agent 回复后注入"
            >⏳ 排队中</span>
            <span
              v-else-if="resolveMessageStatus(message) === 'pending-immediate'"
              class="msg-status msg-status--pending-immediate"
              :title="pendingImmediateTooltip()"
            >⚡ {{ t('chat.pendingImmediateLabel') }}</span>
            <span
              v-else-if="resolveMessageStatus(message) === 'immediate'"
              class="msg-status msg-status--immediate"
              title="已立即注入"
            >⚡</span>
            <template v-if="bubbleSide(message.sender_id) === 'right'">
              <span class="sender" :style="{ color: senderColor(resolveSenderStableName(message.sender_id)) }">
                {{ resolveSenderDisplayName(message.sender_id) }}
              </span>
              <img
                class="sender-avatar"
                :class="{ 'avatar-lift': senderAvatarClickable(message.sender_id) }"
                :src="getAgentAvatarUrl(resolveSenderStableName(message.sender_id))"
                :alt="`${resolveSenderDisplayName(message.sender_id)} avatar`"
                :title="senderAvatarHint(message.sender_id)"
                @click="handleSenderAvatarClick(message.sender_id)"
              />
            </template>
          </div>
          <div class="bubble">
            <ChatImageGrid
              v-if="(message.attachments?.length ?? 0) > 0"
              :attachments="message.attachments ?? []"
              :team-id="props.teamId ?? null"
              @open="openImageLightbox"
            />
            <MarkdownContent :content="message.content" />
          </div>
        </template>
      </div>
    </div>

    <ChatWorkingIndicator
      v-if="workingAgent"
      variant="stream"
      :agent-id="workingAgent.id"
      :name="displayName(workingAgent)"
      :avatar-url="getAgentAvatarUrl(workingAgent.name)"
      :dock-bottom="shouldDockWorkingIndicator"
      :above-queue="isWorkingAboveQueue"
      :hide-name="Boolean(isPrivate)"
      @click="emit('clickWorkingAgent', $event)"
    />

    <PendingMessageDock
      v-if="pendingItems.length"
      ref="pendingDockRef"
      :items="pendingItems"
      :escalating-ids="escalatingMessageIds ?? []"
      :can-recall="canRecall ?? false"
      :recalling-ids="recallingMessageIds ?? []"
      @escalate="emit('escalateMessage', $event)"
      @recall="emit('recallMessage', $event)"
      @click-sender="handlePendingSenderClick"
    />
    <ImageLightbox
      v-if="lightboxImages.length > 0"
      :images="lightboxImages"
      :start-index="lightboxIndex"
      @close="closeImageLightbox"
    />
  </div>
</template>

<style scoped>
.message-stream {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.message-stream__content {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex-shrink: 0;
}

.history-loader {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  color: var(--text-secondary);
  font-size: 0.72rem;
  line-height: 1.2;
}

.message-stream::-webkit-scrollbar {
  width: 6px;
}

.message-stream::-webkit-scrollbar-track {
  background: var(--scrollbar-track);
  border-radius: 999px;
}

.message-stream::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border-radius: 999px;
}

.message-stream::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-thumb-hover);
}

.message-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.message-row.side-left {
  align-items: flex-start;
}

.message-row.side-right {
  align-items: flex-end;
}

.message-stream.has-scrollbar .message-row.side-right {
  padding-right: 6px;
}

.message-row.side-center {
  align-items: center;
  padding: 2px 0 4px;
}

.message-meta {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  color: var(--text-secondary);
  font-size: 0.72rem;
  padding: 0 6px;
}

.sender {
  font-weight: 600;
  font-size: 0.84rem;
  line-height: 1;
}

.sender-avatar {
  width: 36px;
  height: 36px;
  box-sizing: border-box;
  border-radius: 10px;
  object-fit: contain;
  flex-shrink: 0;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--border-strong) 30%, transparent);
  background: color-mix(in srgb, var(--surface-elevated) 84%, var(--border-default) 16%);
}

/* 可点击头像的 hover「浮起」走全局 `.avatar-lift`（与会话列表共用同一套）。
   这里只把高亮圈再往里收 1px：消息流头像是 `<img>` 且自带 1px CSS 边框，全局的 -1px
   刚够盖住这层边框，素材自带的 1px 画面描边还会露在圈和画面之间；收到 -2px 才贴得住。 */
.sender-avatar.avatar-lift:hover,
.sender-avatar.avatar-lift:focus-visible {
  outline-offset: -2px;
}

.time {
  color: var(--text-tertiary);
  /* 日期+时钟整体不换行：「2026/10/28 02:07:41」被拆成两行会很难读 */
  white-space: nowrap;
}

.badge-immediate,
.msg-status {
  font-size: 0.72rem;
  line-height: 1;
}

.msg-status--immediate {
  color: #f59e0b;
}

.msg-status--queued {
  color: var(--text-tertiary);
  font-style: italic;
}

.msg-status--pending-immediate {
  color: #f59e0b;
  font-style: italic;
}

.bubble,
.system-note {
  max-width: min(80%, 820px);
  border-radius: 6px;
  padding: 10px 14px;
  line-height: 1.55;
  word-break: break-word;
  overflow-wrap: anywhere;
  font-size: 0.82rem;
}

.bubble {
  background: var(--bubble-left);
  color: var(--bubble-left-text, inherit);
  border: 1px solid var(--chat-bubble-left-border, color-mix(in srgb, var(--border-default) 18%, transparent));
  box-shadow: var(--bubble-shadow, none);
  transition: opacity 0.25s ease;
}

.bubble :deep(.markdown-content) {
  color: inherit;
}

.message-row.side-left .bubble :deep(.markdown-code-block) {
  background: var(--chat-bubble-left-code-bg);
}

.side-right .bubble {
  background: var(--bubble-right);
  color: var(--bubble-right-text);
  border: 1px solid color-mix(in srgb, var(--interactive-focus-border) 22%, transparent);
  box-shadow: var(--bubble-right-shadow, none);
}

.message-row.side-right .bubble :deep(.markdown-content) {
  --markdown-link-color: var(--markdown-link-color-on-accent);
  --markdown-link-hover-color: var(--markdown-link-hover-color-on-accent);
}

.system-note {
  text-align: center;
  color: color-mix(in srgb, var(--text-secondary) 78%, var(--text-primary) 22%);
  background: transparent;
  padding: 0;
  max-width: min(72%, 760px);
  line-height: 1.5;
  font-size: 0.76rem;
  letter-spacing: 0.01em;
}

html.bp-layout-narrow .bubble,
html.bp-layout-narrow .system-note {
  max-width: 100%;
}

html.bp-compact .message-stream {
  gap: 12px;
  padding: 6px 0 10px;
}

html.bp-compact .message-stream__content {
  gap: 12px;
}

html.bp-compact .message-meta {
  gap: 5px;
  padding: 0 2px;
  font-size: 0.7rem;
  flex-wrap: wrap;
}

html.bp-compact .message-stream.has-scrollbar .message-row.side-right {
  padding-right: 0;
}

html.bp-compact .sender {
  font-size: 0.8rem;
}

html.bp-compact .sender-avatar {
  width: 32px;
  height: 32px;
  padding: 8px 4px 0;
  object-position: center bottom;
  border-radius: 9px;
}

html.bp-compact .bubble {
  max-width: min(92%, 640px);
  padding: 10px 12px;
  font-size: 0.8rem;
  line-height: 1.5;
}

html.bp-compact .system-note {
  max-width: 100%;
  font-size: 0.72rem;
  line-height: 1.45;
}
</style>
