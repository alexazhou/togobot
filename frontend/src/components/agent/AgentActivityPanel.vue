<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAgentActivityFeed } from '../../composables/useAgentActivityFeed';
import type {
  PendingRecallNoticeKind,
  RecalledMessageSnapshot,
} from '../../composables/usePendingMessageRecall';
import AgentActivityItem from './AgentActivityItem.vue';
import PendingMessageDock from '../chat/pending/PendingMessageDock.vue';
import ErrorBanner from '../ui/ErrorBanner.vue';

const props = defineProps<{
  open: boolean;
  agentId: number | null;
  /** 该 Agent 所属 team，用于定位控制房与读游标。 */
  teamId?: number | null;
}>();

const emit = defineEmits<{
  followChange: [boolean];
  /** #716：撤回的即时提示（图片需重选 / 已被读取 / 失败），由宿主决定显示在哪一行。 */
  recallNotice: [message: string, kind: PendingRecallNoticeKind];
  /** #716：撤回成功，附被撤回消息的快照（宿主在草稿为空时回填）。 */
  recalled: [snapshot: RecalledMessageSnapshot];
}>();

const { t } = useI18n();

const activityListRef = ref<HTMLElement | null>(null);
const activityContentRef = ref<HTMLElement | null>(null);

const {
  visibleActivities,
  loading: activitiesLoading,
  loadingOlder: activitiesLoadingOlder,
  errorMessage: activitiesErrorMessage,
  stickToBottom,
  pendingItems,
  escalatingPendingIds,
  recallingPendingIds,
  notifyControlRoom,
  handleScroll: handleActivityListScroll,
  handlePendingEscalate,
  handlePendingRecall,
  recallLatestPending,
  scrollToBottom: scrollActivitiesToBottom,
} = useAgentActivityFeed({
  agentId: () => props.agentId,
  teamId: () => props.teamId ?? null,
  open: () => props.open,
  pageSize: 50,
  listRef: activityListRef,
  contentRef: activityContentRef,
  onFollowChange: (value) => emit('followChange', value),
  onError: () => t('agent.loadFailed'),
  onPendingRecallNotice: (message, kind) => emit('recallNotice', message, kind),
  onPendingRecalled: (snapshot) => emit('recalled', snapshot),
});

const activityFollowing = stickToBottom.following;
const hasNewActivitiesBelow = stickToBottom.hasNewContent;

defineExpose({ notifyControlRoom, recallLatestPending });
</script>

<template>
  <div class="agent-activity-panel-body">
    <ErrorBanner v-if="activitiesErrorMessage" :message="activitiesErrorMessage" />
    <div v-else-if="activitiesLoading && !visibleActivities.length" class="loading-card">{{ t('agent.loadingActivities') }}</div>
    <!--
      空态只在「既没有活动、也没有待读」时出现：督导后第一帧活动表还是空的，但待读卡片
      已经在下面了，这时说「暂无活动记录」会自相矛盾。
    -->
    <div
      v-else-if="!activitiesLoading && !visibleActivities.length && !pendingItems.length"
      class="agent-activity-empty"
    >
      {{ t('agent.noActivities') }}
    </div>
    <div v-else-if="!visibleActivities.length" class="agent-activity-list-spacer"></div>
    <div
      v-else
      ref="activityListRef"
      class="agent-activity-list sidebar-scroll"
      :class="{ 'agent-activity-list--with-pending': pendingItems.length > 0 }"
      :data-activity-follow="activityFollowing ? '1' : '0'"
      @scroll="handleActivityListScroll"
    >
      <div ref="activityContentRef" class="agent-activity-list__content">
        <!--
          #572：与手机端同一处修法 —— 这个槽位**高度恒定、始终在文档流里**，只在加载时填文字。
          原来提示块只在 `activitiesLoadingOlder` 时插入/抽走，列表高度跟着跳一行，锚点也漂
          （见 `useAgentActivityFeed.loadOlder` 里 `previousScrollHeight` 的量取时点）。
        -->
        <div class="agent-activity-list__loading-more">
          {{ activitiesLoadingOlder ? t('agent.loadingEarlierActivities') : '' }}
        </div>
        <AgentActivityItem
          v-for="activity in visibleActivities"
          :key="activity.id"
          :activity="activity"
        />
      </div>
    </div>
    <button
      v-if="hasNewActivitiesBelow"
      type="button"
      class="agent-activity-new-below"
      @click="stickToBottom.scrollToLatest()"
    >{{ t('agent.newActivitiesBelow') }}</button>
    <!--
      待读区固定在活动列表与输入框之间：它不在列表的滚动容器里，所以不会被历史分页影响，
      也不会随列表一起滚走。条目标题、展开、折叠、限高全由共用组件负责。
    -->
    <PendingMessageDock
      v-if="pendingItems.length"
      class="agent-activity-pending"
      :items="pendingItems"
      :escalating-ids="escalatingPendingIds"
      :can-recall="true"
      :recalling-ids="recallingPendingIds"
      @escalate="handlePendingEscalate"
      @recall="handlePendingRecall"
    />
  </div>
</template>

<style scoped>
.agent-activity-panel-body {
  position: relative;
  min-height: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
}

.agent-activity-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: visible;
  /* 滚动条走廊：向右伸进 stage 预留的 10px，滚动条占 6px，
     余下 4px 作为条目右缘与滚动条之间的间距，使卡片右缘与底部分隔线对齐。 */
  margin-right: -10px;
  padding: 0 4px 0 0;
  scroll-padding-bottom: 16px;
  box-sizing: border-box;
}

.agent-activity-list__content {
  display: flex;
  flex-direction: column;
  gap: 4px;
  /* 底部 6px：supervise 分隔线定在自身顶部 -2px，最后一条卡片到分隔线的视觉间距
     正好是 6 - 2 = 4px，与条目之间的 gap 一致。不能再小，否则会贴线。 */
  padding: 4px 0 6px;
}

/* 有待读条紧跟其后时收窄到条目间距：此时下方是待读条而不是分隔线。 */
.agent-activity-list--with-pending .agent-activity-list__content {
  padding-bottom: 4px;
}

/* #572：槽位**高度恒定**（是否在加载都占同样高）—— 提示出现/消失都不改变列表内容高度。 */
.agent-activity-list__loading-more {
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  font-size: 0.72rem;
  line-height: 1.5;
  text-align: center;
}

/*
 * 待读区：贴在活动列表下方、输入框上方。
 *
 * 间距必须与列表内部同一个节奏（条目之间 4px），所以要把 dock 自带的内边距
 * （8px 上 / 2px 下）清零，否则叠加后比列表条目之间的缝隙大一截。
 * `.agent-activity-pending` 与 `.pending-message-dock` 是同一个元素，组合选择器
 * 提高优先级才能压过子组件自己的 scoped 样式。
 */
.agent-activity-pending.agent-activity-pending {
  flex-shrink: 0;
  /* 不能留左右外边距：活动条目是通栏的，留 2px 会让待读条右边短一截。 */
  margin: 0 0 8px;
  padding: 0;
}

/*
 * 待读卡片与活动条目同属一个列表语境，外观必须一致：`PendingMessageBar` 的默认样式
 * 是给聊天页「悬浮待读条」用的（14px 圆角 + `--chat-floating-message-bg`），放进活动
 * 列表会像另一套设计。这里只在活动面板语境下把它对齐 `.agent-activity-item` 的口径，
 * 聊天页不受影响。
 */
.agent-activity-pending :deep(.pending-message-bar) {
  padding: 6px 8px;
  border-radius: 10px;
  background: var(--surface-activity-item);
  border-color: var(--border-activity-item);
}

.agent-activity-pending :deep(.pending-message-dock__list) {
  gap: 4px;
  /* `.sidebar-scroll` 自带 4px 右内边距（给滚动条让位），但活动列表这边已被
     `.agent-activity-list` 的 `padding: 0` 覆盖。这里也清零，待读条才能和
     活动条目、输入分隔线右缘对齐，否则右边短 4px。 */
  padding-right: 0;
}

/* IDLE 状态下新内容到达时的可见出口：点一下回到底部并恢复跟随。 */
.agent-activity-new-below {
  position: absolute;
  left: 50%;
  bottom: 10px;
  transform: translateX(-50%);
  z-index: 5;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--panel-border);
  background: var(--surface-elevated);
  color: var(--text-strong);
  font-size: 0.72rem;
  font-weight: 600;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
  cursor: pointer;
}

.agent-activity-new-below:hover {
  border-color: var(--border-subtle, var(--panel-border));
  color: var(--accent, var(--text-strong));
}

.agent-activity-empty {
  min-height: 120px;
  display: grid;
  place-items: center;
  color: var(--muted);
  margin: 0 0 10px;
}

/* 有未读但还没有活动：占住列表区剩余空间，把待读区顶到底部。 */
.agent-activity-list-spacer {
  flex: 1;
  min-height: 0;
}

.loading-card {
  padding: 14px;
  border: 1px solid var(--panel-border);
  border-radius: 14px;
  background: var(--surface-soft);
}

/* 视觉参数由 ui/ErrorBanner.vue 提供，这里只留本面板的排版外边距。 */
.error-banner {
  margin: 0 0 10px;
}
</style>
