<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import ChatAgentFailedBar from '../../components/chat/ChatAgentFailedBar.vue';
import ChatWorkingIndicator from '../../components/chat/ChatWorkingIndicator.vue';
import MobileChatComposer from '../components/chat/MobileChatComposer.vue';
import MobileBackButton from '../components/MobileBackButton.vue';
import MobileBottomSheet from '../components/MobileBottomSheet.vue';
import MobileMessageList from '../components/chat/MobileMessageList.vue';
import PendingMessageDock from '../../components/chat/pending/PendingMessageDock.vue';
import { buildPendingKey, pickLatestRecallablePendingId } from '../../components/chat/pending/types';
import type { PendingMessageItem } from '../../components/chat/pending/types';
import {
  isUnreadPrivateMessage as isUnreadByReadCursor,
  resolvePendingStatus,
  OPERATOR_ID,
  SYSTEM_ID,
} from '../../realtime/readCursor';
import type { ReadCursorContext } from '../../realtime/readCursor';
import { resolveSenderAvatarName } from '../components/chat/senderAvatarName';
import { useKeyboardViewport } from '../composables/useKeyboardViewport';
import { useMobileBack } from '../composables/useMobileBack';
import { useMobileRuntime } from '../composables/useMobileRuntime';
import {
  useAgentStatus,
  useRoomMessageHistory,
  useRoomMessages,
  useTeamAgents,
  useTeamRooms,
} from '../../realtime/selectors';
import { loadOlderRoomMessagesState, loadRoomMessagesState } from '../../realtime/runtimeActions';
import { setActiveRealtimeContext } from '../../realtime/runtimeStore';
import {
  useRoomChatController,
  useWsReconnectRefresh,
} from '../../composables/useRoomChatController';
import { resumeAgent } from '../../api';
import { showGlobalSuccessToast } from '../../appUiState';
import { getAgentAvatarUrl } from '../../avatar';
import { displayName } from '../../utils';
import { roomDisplayName } from '../../utils/roomDisplay';
import { canOperatorComposeInRoom, isTeamEnabledFlag, resolveComposerNotice } from '../../utils/composerAccess';
import { findTeamById } from '../../teamStore';

/**
 * 手机端对话页（#501）。
 *
 * 只做「接线」，三块能力全部复用 PC 那套底层，不复制、不改公共文件：
 * - 历史消息：`loadRoomMessagesState` 取最近一页；`loadOlderRoomMessagesState` 上翻取更早（两者都带
 *   `has_more`、都会去重排序写进 store）；
 * - 实时：`useRoomMessages` 是 runtimeStore 的计算属性，WS 推来的消息由 store 追加，
 *   页面**不把消息快照进本地 ref** —— 所以「无需刷新即可见」是接线正确性的直接结果；
 * - 发送：`postRoomMessage` 走现成接口，失败保留草稿（再按发送即重试），不做静默丢弃。
 *
 * 键盘：iOS 弹键盘时布局视口不变，输入条会被盖住。这里用 `visualViewport.height` 给页面
 * 设高度（`--mx-vv-height`），键盘一开页面就缩短到可见区域，输入条自然贴在键盘上沿。
 */
const props = defineProps<{ roomId: number }>();

const router = useRouter();
const { t } = useI18n();
const { teamId } = useMobileRuntime();

const rooms = useTeamRooms(teamId);
const agents = useTeamAgents(teamId);
const messages = useRoomMessages(() => props.roomId);
const history = useRoomMessageHistory(() => props.roomId);

const room = computed(() => rooms.value.find((item) => item.room_id === props.roomId) ?? null);

/**
 * #630：不能发言的房间**禁止输入**（对齐 PC `ConsoleChatPanel` 的观察模式）。
 *
 * 判定与文案口径都在 `utils/composerAccess`（与 PC 同一份实现）：
 * - 团队停用 → `chat.teamDisabled`；
 * - 房间成员里没有 Operator（典型是**两个 Agent 之间的私聊房**，如「小美-小马哥」）→
 *   `chat.observeMode`。这类房间后端 `can_post_message` 本来就会 400，不该让用户输完
 *   点发送再吃一个「请求失败」全局弹窗。
 * 提示非空时 `MobileChatComposer` 只渲染提示、**不渲染输入框与发送键**（同 PC
 * `ChatComposer` 的 `composer-hint`），所以那条「可输入 → 点发送 → 400」的路径不存在。
 */
const currentTeam = computed(() => findTeamById(teamId.value ?? null));
const teamEnabled = computed(() => isTeamEnabledFlag(currentTeam.value?.enabled));
const canOperatorCompose = computed(() => canOperatorComposeInRoom(room.value));
const composerNotice = computed(() => resolveComposerNotice({
  teamEnabled: teamEnabled.value,
  room: room.value,
  t: (key) => t(key),
}));

const roomTitle = computed(() => (
  room.value ? roomDisplayName(room.value, agents.value) : ''
));

const roomMembers = computed(() => {
  const current = room.value;
  if (!current) {
    return [];
  }
  const memberIds = new Set(current.agents.map((id) => Number(id)));
  return agents.value
    .filter((agent): agent is typeof agent & { id: number } => (
      typeof agent.id === 'number' && agent.id > 0 && memberIds.has(agent.id)
    ))
    .map((agent) => ({
      id: agent.id,
      /** 展示名：给界面显示（成员抽屉、标题）。 */
      name: displayName(agent),
      /** #535：内部名 `agent.name` —— 头像哈希只认它，才与 PC 端同一张图。 */
      stableName: agent.name,
      avatarUrl: getAgentAvatarUrl(agent.name),
    }));
});

/**
 * #535：给消息流用的 `sender_id → 内部名` 表。
 * 头像按名字哈希取图，PC 传 `agent.name`；手机端消息原先只带 `sender_display_name`（展示名），
 * 于是内部名 ≠ 展示名的成员（18 个里 14 个）两端头像不同。这里把内部名传下去。
 */
const memberNames = computed(() => roomMembers.value.map((member) => ({
  id: member.id,
  name: member.stableName,
})));

// 头像取图复用 src/avatar.ts（与 PC 同一条规则：/avatars/NNN.png，由 agent 名哈希得出）。
// 1:1 聊天优先取房间内非操作者 Agent（避免轮次指针命中操作者时显示成操作者头像）。
const headerAgent = computed(() => {
  const current = room.value;
  if (!current) {
    return null;
  }
  const members = roomMembers.value;
  if (members.length === 1) {
    return members[0];
  }
  const matchedByTitle = members.find((member) => member.name === roomTitle.value);
  if (matchedByTitle) {
    return matchedByTitle;
  }
  const turnAgentId = current.current_turn_agent_id;
  if (typeof turnAgentId === 'number' && turnAgentId > 0) {
    const turnMember = members.find((member) => member.id === turnAgentId);
    if (turnMember) {
      return turnMember;
    }
  }
  return members[0] ?? null;
});

const memberCount = computed(() => room.value?.agents.length ?? 0);
const isControlRoom = computed(() => room.value?.tags?.includes('CONTROL') ?? false);
const controlAgentId = computed(() => (
  isControlRoom.value ? (room.value?.agents.find((id) => id > 0) ?? null) : null
));
const controlAgentStatus = useAgentStatus(controlAgentId);
const isControlAgentFailed = computed(() => (
  isControlRoom.value
  && controlAgentId.value !== null
  && controlAgentStatus.value === 'failed'
  && !composerNotice.value
));
const resumingControlAgent = ref(false);
const membersDrawerOpen = ref(false);

async function handleResumeControlAgent(): Promise<void> {
  const agentId = controlAgentId.value;
  if (agentId === null || resumingControlAgent.value) {
    return;
  }
  resumingControlAgent.value = true;
  try {
    await resumeAgent(agentId);
    showGlobalSuccessToast(t('agent.resumeSuccess'));
  } catch (error) {
    console.error(error);
  } finally {
    resumingControlAgent.value = false;
  }
}

/**
 * #536：「处理中」标记 —— 判定口径**照抄 PC**（`ChatPanel.workingAgent`）：
 * 房间在调度中（`state === 'scheduling'`）+ 当前轮到某 Agent（`current_turn_agent_id`）
 * + 该 Agent 状态为 `active`，三者同时成立才显示。
 *
 * 为什么不在手机端另发明一套：两端同一房间出现「PC 显示处理中、手机端不显示」正是本单要消除的形态，
 * 判定必须同源（同一个 `room.state` / `current_turn_agent_id` / `useAgentStatus`）。
 */
const isScheduling = computed(() => room.value?.state === 'scheduling');
const currentTurnAgentId = computed(() => room.value?.current_turn_agent_id ?? null);
const turnAgentStatus = useAgentStatus(currentTurnAgentId);
const workingAgent = computed(() => {
  if (!isScheduling.value) {
    return null;
  }
  const agentId = currentTurnAgentId.value;
  if (agentId === null || turnAgentStatus.value !== 'active') {
    return null;
  }
  // 成员表里查不到就不显示（PC 同样用 memberProfiles.find，取不到即 null）。
  return roomMembers.value.find((member) => member.id === agentId) ?? null;
});

const pageRef = useTemplateRef<HTMLElement>('pageRef');
const listRef = useTemplateRef<InstanceType<typeof MobileMessageList>>('listRef');

const draft = ref('');

const {
  sending,
  sendError,
  imageAttachments,
  canSendMessage,
  imageNotice,
  handleAddImages,
  handleRemoveImage,
  handleRetryImage,
  handleSubmit,
  escalatingMessageIds,
  handleEscalateMessage,
  recallingMessageIds,
  handleRecallMessage,
} = useRoomChatController({
  teamId,
  roomId: () => props.roomId,
  draft,
  canCompose: canOperatorCompose,
  t: (key, params) => t(key, params ?? {}),
  canRecall: () => isControlRoom.value,
  findMessage: (dbId) => messages.value.find((item) => item.db_id === dbId) ?? null,
  onSent: async () => {
    await nextTick();
    await listRef.value?.scrollToBottom(true);
  },
});

const loadingInitial = ref(false);
const loadError = ref('');

/**
 * #582：待读浮层的数据（与 PC `MessageStream.pendingItems` 同一条口径）。
 *
 * 判定只用 `realtime/readCursor.ts` 的共用纯函数，手机端不另写一套：
 * - `isUnreadByReadCursor`：私聊 + 存在接收方 AI 读游标 + `seq >= 读游标` ⇒ 该消息还在「待读」；
 *   群聊 / 部门房（`isPrivate` 为假）恒不成立 ⇒ 这些房间不会出现浮层，也就没有「立即引导」；
 * - `resolvePendingStatus`：加急过的 → `pending-immediate`（⚡ 将尽快注入），其余 → `queued`（⏳ 排队中）。
 *
 * #587：待读消息**不再出现在消息流里**（与 PC `MessageStream.streamMessages` 对齐），只在浮层显示 ——
 * 见下面 `streamMessages`。`pendingItems` 仍从**全量** `messages` 里挑，所以「摘掉的」与「浮层里的」
 * 是同一批消息（同一份 `readCursorCtx`、同一个纯函数），不会出现「两边都不显示」的漏网。
 */
const readCursorCtx = computed<ReadCursorContext>(() => ({
  isPrivate: room.value?.room_type === 'private',
  roomAgents: room.value?.agents ?? [],
  agentReadIndex: room.value?.agent_read_index ?? {},
}));

/**
 * #587：消息流（气泡列表）的入参 —— 待读消息被摘掉，只在待读浮层里出现。
 *
 * 照 PC `MessageStream.streamMessages` 的同一条判据（`!isUnreadPrivateMessage(message, ctx)`），
 * 判定本身仍只在 `realtime/readCursor.ts` 实现一次，两端共用：
 * - 私聊 + 接收方 AI 未读 ⇒ 摘出消息流（群里 / 部门房 `isPrivate` 为假，恒不成立 ⇒ 不摘）；
 * - Agent 读到之后读游标前进 ⇒ 该消息自动回到消息流（computed 依赖 `agent_read_index`）；
 * - 被摘空时列表不显示「暂无消息」空态，靠 `:has-hidden-pending` 告诉列表「还有内容在浮层里」。
 */
const streamMessages = computed(() => {
  const context = readCursorCtx.value;
  return messages.value.filter((message) => !isUnreadByReadCursor(message, context));
});

/** 待读条目里的发送者展示信息；口径同消息流（`resolveSenderAvatarName` 与消息气泡共用）。 */
function pendingSender(senderId: number) {
  const member = roomMembers.value.find((item) => item.id === senderId) ?? null;
  return {
    displayName: senderId === OPERATOR_ID
      ? 'OPERATOR'
      : senderId === SYSTEM_ID
        ? 'SYSTEM'
        : member?.name ?? String(senderId),
    avatarUrl: getAgentAvatarUrl(resolveSenderAvatarName(senderId, member?.stableName)),
    // 与 PC 一致：只有指向 Agent（正数 id 且在成员表里）才可点头像跳转。
    clickable: senderId > 0 && member !== null,
  };
}

const pendingItems = computed<PendingMessageItem[]>(() => {
  const context = readCursorCtx.value;
  return messages.value
    .filter((message) => isUnreadByReadCursor(message, context))
    .map((message, index) => ({
      key: buildPendingKey(message, index),
      message,
      status: resolvePendingStatus(message, context) ?? 'queued',
      sender: pendingSender(message.sender_id),
    }));
});

/** 待读卡片的头像点击：只认成员表里的 Agent，Operator / SYSTEM 不可点（与 PC `handlePendingSenderClick` 一致）。 */
function handlePendingSenderClick(senderId: number): void {
  if (senderId <= 0 || !roomMembers.value.some((member) => member.id === senderId)) {
    return;
  }
  openAgentCard(senderId);
}

/**
 * #716：输入框聚焦 + 空草稿按 ↑ → 撤回「最新一条可撤回的待读消息」。
 * 判据与卡片「撤回」按钮同源（`pickLatestRecallablePendingId`）；没有可撤回者则什么都不做。
 */
function handleRecallKey(): void {
  const dbId = pickLatestRecallablePendingId(pendingItems.value, recallingMessageIds.value);
  if (dbId !== null) {
    handleRecallMessage(dbId);
  }
}

/**
 * 首屏/切房装载。`force` 用于「加载失败后重试」与「同一房间再进来重新对齐」。
 * 失败不静默：页面保留错误条 + 刷新按钮，同时不影响已经拿到的历史消息。
 */
async function loadInitial(): Promise<void> {
  const currentTeamId = teamId.value;
  if (currentTeamId === null) {
    return;
  }
  loadingInitial.value = true;
  loadError.value = '';
  try {
    await loadRoomMessagesState(currentTeamId, props.roomId);
    // 告诉 store「我现在正在这个房间」：未读数清零、以及后续实时事件的归属判断。
    setActiveRealtimeContext(currentTeamId, props.roomId);
    await nextTick();
    await listRef.value?.scrollToBottom();
  } catch (error) {
    loadError.value = t('console.loadFailed');
    console.error('[mobile][chat] load messages failed', error);
  } finally {
    loadingInitial.value = false;
  }
}

useWsReconnectRefresh(() => teamId.value !== null, () => {
  void loadInitial();
});

/** 上翻加载更早一页；`loadOlderRoomMessagesState` 内部已做「没有更多/正在加载」的短路。 */
async function handleLoadOlder(): Promise<void> {
  const currentTeamId = teamId.value;
  if (currentTeamId === null) {
    return;
  }
  try {
    await loadOlderRoomMessagesState(currentTeamId, props.roomId);
  } catch (error) {
    // 历史翻页失败不覆盖主列表（已加载的消息仍然可用），只在控制台留证据。
    console.error('[mobile][chat] load older messages failed', error);
  }
}

const goBack = useMobileBack({ name: 'mobile-rooms' }, { allowedBackPaths: ['/rooms', '/'] });

/**
 * 点消息里的 Agent 头像/名字 → 开该 Agent 的活动卡片（#514）。
 *
 * 用 `push` 而不是 `replace`：卡片是叠在聊天页之上的一层，返回时应当回到
 * **这个房间**（`router.back()` 回到本页，`props.roomId` 不变，不需要重载消息）。
 */
function openAgentCard(agentId: number): void {
  if (!Number.isInteger(agentId) || agentId <= 0) {
    return;
  }
  void router.push({ name: 'mobile-agent-card', params: { agentId: String(agentId) } });
}

useKeyboardViewport(pageRef, {
  onResize: () => {
    // 键盘弹出后列表可视高度变小：贴回底部，避免用户要在盲区里手动找最后一条。
    void listRef.value?.scrollToBottom();
  },
});

/**
 * #539：处理中标记出现/消失时，**原本贴底**的用户要跟着贴回底部。
 *
 * 补的是 #536 漏掉的那一步：标记（`.mx-working`）在消息流**之外**（列表与输入条之间），
 * 它一出现列表可视高度就少掉这一行（真页面实测 −40px = 标记 36 + 间距 4），
 * 原本停在底部的人最后一条会被裁掉一截，直到再滚动或收到新消息。PC 侧对应实现是
 * `MessageStream.vue` 的 `watch(() => props.workingAgent)`：先取「是否贴底」→ `nextTick()` → `scrollToBottom()`。
 *
 * 三个口径说明：
 * 1. **只跟随贴底的人**：用列表自己的 `isNearBottom()`（96px 内，见 `MobileMessageList`），
 *    正在往上翻历史的人一律不动——「一律滚到底」会把人的阅读位置抢走，PC 也不是这么做的。
 * 2. **只在「有 ↔ 无」切换时动作**：watch 的是 `Boolean(workingAgent)`，换人（A→B）不触发。
 *    换人不改变标记高度、贴底的人本来就在底部，滚与不滚结果相同，省掉一次无意义的吸附。
 * 3. **`flush: 'pre'` 是判据的一部分**：回调跑在 DOM 更新之前，此刻 `isNearBottom()`
 *    读到的还是**标记出现前**的几何；放到更新后就变成「已经被裁掉 36px 之后」的位置，
 *    贴底的人会被误判成「不在底部」从而永远不跟随（与 PC 先读 `stickToBottom` 再 `nextTick` 同序）。
 */
watch(
  () => Boolean(workingAgent.value),
  async () => {
    const stickToBottom = listRef.value?.isNearBottom() ?? false;
    if (!stickToBottom) {
      return;
    }
    await nextTick();
    await listRef.value?.scrollToBottom();
  },
  { flush: 'pre' },
);

onBeforeUnmount(() => {
  // 离开房间后不再把新消息算到这个房间的未读上。
  setActiveRealtimeContext(teamId.value, null);
});

// 团队就绪（可能晚于页面挂载）或房间 id 变化时装载一次。
watch(
  () => [teamId.value, props.roomId] as const,
  ([currentTeamId]) => {
    if (currentTeamId === null) {
      return;
    }
    void loadInitial();
  },
  { immediate: true },
);
</script>

<template>
  <section ref="pageRef" class="mx-page mx-page--detail mx-chat-page">
    <header class="mx-page__header mx-page__header--detail">
      <MobileBackButton @click="goBack" />

      <img
        v-if="headerAgent"
        class="mx-chat__avatar"
        :src="headerAgent.avatarUrl"
        :alt="headerAgent.name"
        width="44"
        height="44"
      />

      <div class="mx-page__title-block">
        <h1 class="mx-page__title mx-page__title--detail">{{ roomTitle || t('chat.noRoom') }}</h1>
        <p v-if="room && !isControlRoom" class="mx-page__subtitle">
          {{ t('room.membersCount', { count: memberCount }) }}
        </p>
      </div>

      <button
        v-if="isControlRoom"
        type="button"
        class="mx-chat__members-btn"
        data-test="control-room-properties"
        :aria-label="t('agent.properties')"
        :title="t('agent.properties')"
        :disabled="controlAgentId === null"
        @click="controlAgentId !== null && openAgentCard(controlAgentId)"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path d="M4 7h16M4 12h16M4 17h16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          <circle cx="9" cy="7" r="2.1" fill="var(--mx-page-bg)" stroke="currentColor" stroke-width="1.7" />
          <circle cx="15" cy="12" r="2.1" fill="var(--mx-page-bg)" stroke="currentColor" stroke-width="1.7" />
          <circle cx="10" cy="17" r="2.1" fill="var(--mx-page-bg)" stroke="currentColor" stroke-width="1.7" />
        </svg>
      </button>
      <button
        v-else-if="roomMembers.length"
        type="button"
        class="mx-chat__members-btn"
        :aria-label="t('room.membersCount', { count: memberCount })"
        @click="membersDrawerOpen = true"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <circle cx="9" cy="8.5" r="3" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M3.5 19c0-2.9 2.5-4.6 5.5-4.6s5.5 1.7 5.5 4.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          <circle cx="16.5" cy="9.5" r="2.3" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M16 14.6c2.3.3 4.2 1.7 4.2 4.1" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
      </button>
    </header>

    <!-- #587：传入的是**摘掉待读消息后**的消息流（`streamMessages`），待读的只在下面浮层里出现；
         `:has-hidden-pending` 告诉列表「流被摘空 ≠ 房间空」，别弹「暂无消息」空态。 -->
    <MobileMessageList
      ref="listRef"
      :messages="streamMessages"
      :has-hidden-pending="pendingItems.length > 0"
      :has-more-history="history.hasMoreHistory"
      :loading-history="history.loadingHistory"
      :loading-initial="loadingInitial"
      :load-error="loadError"
      :team-id="teamId"
      :member-names="memberNames"
      @load-older="handleLoadOlder"
      @retry-load="loadInitial"
      @open-agent="openAgentCard"
    />

    <!-- #536：处理中标记。放在列表与输入条之间（不入滚动内容）：
         列表高度变化时不会挤动用户正在看的历史，键盘展开态下也始终在输入条上方可见。 -->
    <ChatWorkingIndicator
      v-if="workingAgent"
      variant="bar"
      :agent-id="workingAgent.id"
      :name="workingAgent.name"
      :avatar-url="workingAgent.avatarUrl"
      :hide-name="room?.room_type === 'private'"
      @click="openAgentCard"
    />

    <!-- #582：私聊待读浮层（与 PC `MessageStream` 同一条路：`PendingMessageDock` + `@escalate` →
         `useRoomChatController.handleEscalateMessage` → `escalateMessageToImmediate`）。
         放在「处理中标记」与输入条之间：PC 上「处理中」在待读队列上方，两端顺序一致；
         群聊/部门房 `pendingItems` 恒为空 ⇒ 这层不渲染，也就没有「立即引导」入口。
         升级失败由控制器写 `sendError`（`chat.escalateFailed`），在输入条上方可读提示。 -->
    <PendingMessageDock
      v-if="pendingItems.length"
      class="mx-chat-pending"
      :items="pendingItems"
      :escalating-ids="escalatingMessageIds"
      :can-recall="isControlRoom"
      :recalling-ids="recallingMessageIds"
      @escalate="handleEscalateMessage"
      @recall="handleRecallMessage"
      @click-sender="handlePendingSenderClick"
    />

    <ChatAgentFailedBar
      v-if="isControlAgentFailed && controlAgentId !== null"
      class="mx-chat-failed"
      :agent-id="controlAgentId"
      :resuming="resumingControlAgent"
      @retry="handleResumeControlAgent"
      @inspect="openAgentCard(controlAgentId)"
    />

    <MobileChatComposer
      v-model="draft"
      chrome="wechat"
      :sending="sending"
      :send-error="sendError"
      :notice="composerNotice"
      :mention-candidates="roomMembers"
      :attachments="imageAttachments.items.value"
      :can-send="canSendMessage"
      :image-notice="imageNotice"
      :can-recall-on-up="isControlRoom"
      @submit="handleSubmit"
      @recall-key="handleRecallKey"
      @add-images="handleAddImages"
      @remove-image="handleRemoveImage"
      @retry-image="handleRetryImage"
    />

    <MobileBottomSheet
      v-if="membersDrawerOpen"
      :title="`${roomTitle} · ${t('room.membersCount', { count: memberCount })}`"
      @close="membersDrawerOpen = false"
    >
      <ul class="mx-chat-drawer__list">
        <li v-for="member in roomMembers" :key="member.id">
          <button
            type="button"
            class="mx-chat-drawer__item"
            @click="membersDrawerOpen = false; openAgentCard(member.id)"
          >
            <img class="mx-chat-drawer__avatar" :src="member.avatarUrl" :alt="member.name" width="36" height="36" />
            <span class="mx-chat-drawer__name">{{ member.name }}</span>
            <span class="mx-chat-drawer__chevron" aria-hidden="true">›</span>
          </button>
        </li>
      </ul>
    </MobileBottomSheet>
  </section>
</template>

<style scoped>
/* 头像图本身就是「底色 + 半身像」的方形图，直接铺满圆角方块即可。
   之前加了 `padding: 10px 5px 0` + `--surface-chip` 底色 + `contain`，
   方块图缩小后在框里露出一圈灰边（同样的坑在会话行 `.mx-row__avatar-img` 也踩过）。 */
.mx-chat__avatar {
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  border-radius: 13px;
  object-fit: cover;
}

/* 键盘弹起时页面收到可见区域高度（--mx-vv-height），没有键盘时 100% 跟随应用壳。
 * 必须同时写 `flex: 0 0 auto`：`.mx-page` 自带 `flex: 1 1 auto`，在应用壳这个 flex column 里
 * 会被拉伸回整屏高度，光设 height 是无效的（真浏览器 393×852 实测过：设了 532px 仍是 852px）。 */
.mx-chat-page {
  flex: 0 0 auto;
  height: var(--mx-vv-height, 100%);
}

/*
 * #582：待读浮层在消息页的观感（与活动面板 #573/#577 同一套定点覆盖，不改共用组件本身）。
 * 左右 10px 对齐输入条（`chrome="wechat"` 的 `.mx-composer--wechat` 侧内边距 10px）与
 * 「处理中」条（`.mx-working` 左右 margin 10px）；上下收到 4/2，与相邻两条各自留 8px。
 * 选择器写两遍是为了压过 `PendingMessageDock` 自己的 scoped 声明（同 #577 的做法）。
 */
.mx-chat-pending.mx-chat-pending {
  padding: 4px 10px 2px;
}

.mx-chat-pending :deep(.pending-message-bar) {
  gap: 10px;
  padding: 10px 14px;
}

.mx-chat-pending :deep(.pending-message-dock__list) {
  gap: 4px;
}

.mx-chat__members-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  margin-left: auto;
  border: 0;
  border-radius: 11px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.mx-chat__members-btn:active {
  background: var(--surface-panel-muted);
}

.mx-chat-drawer__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.mx-chat-drawer__item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 8px;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.mx-chat-drawer__item:active {
  background: var(--surface-panel-muted);
}

.mx-chat-drawer__avatar {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  object-fit: cover;
}

.mx-chat-drawer__name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 0.92rem;
  font-weight: 500;
}

.mx-chat-drawer__chevron {
  font-size: 1.2rem;
  color: var(--text-tertiary);
}
</style>
