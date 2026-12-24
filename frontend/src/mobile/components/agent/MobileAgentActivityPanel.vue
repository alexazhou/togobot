<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { superviseAgent } from '../../../api';
import AgentActivityItem from '../../../components/agent/AgentActivityItem.vue';
import PendingMessageDock from '../../../components/chat/pending/PendingMessageDock.vue';
import { useAgentActivityFeed } from '../../../composables/useAgentActivityFeed';
import MobileChatComposer from '../chat/MobileChatComposer.vue';
import {
  describeRejectedImages,
  uploadImagesForSend,
  useChatImageAttachments,
} from '../../../composables/useChatImageAttachments';
import SettingsSection from '../settings/SettingsSection.vue';

/**
 * 手机端「运行活动」面板（#514）。
 *
 * 与 PC `AgentActivityPanel` + `AgentActivityDialog` 对齐同一套模型：
 * - 列表按 `id` 升序排列（旧在上、新在下），自动贴底跟随；
 * - 向上滚动到顶部时自动加载更早一页（`before_id` 游标），并保持滚动位置不跳；
 * - 实时活动通过 `useAgentActivities` 合并更新；
 * - 底部提供待读督导区（`PendingMessageDock`）与指令输入框（`superviseAgent`）。
 */
const props = withDefaults(defineProps<{
  agentId: number;
  teamId?: number | null;
}>(), {
  teamId: null,
});

const { t } = useI18n();

const PAGE_SIZE = 20;

const listRef = ref<HTMLElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);

const superviseDraft = ref('');
const supervising = ref(false);
const superviseError = ref('');
/** #716：撤回成功但带图片附件的提示（「N 张图片需重新选择」），与发送失败提示分行显示。 */
const superviseRecallNotice = ref('');

/**
 * #528：督导指令也支持带图（设计 §3.2 —— 房间对话页与 Agent 督导页共用同一个 composer，
 * 这里同样在「真正发消息的那一层」持有图片状态机）。
 */
const superviseImages = useChatImageAttachments();

const superviseCanSend = computed(() => superviseImages.canSend(superviseDraft.value));

const superviseImageNotice = computed(() => describeRejectedImages(superviseImages.rejected.value, t));

function handleRetryImage(localId: string): void {
  const currentTeamId = props.teamId ?? null;
  if (currentTeamId === null) {
    return;
  }
  void superviseImages.retryUpload(currentTeamId, localId);
}

const {
  visibleActivities,
  loading,
  loadingOlder: loadingMore,
  failed,
  pendingItems,
  escalatingPendingIds,
  recallingPendingIds,
  notifyControlRoom,
  reload: load,
  handleScroll,
  handlePendingEscalate,
  handlePendingRecall,
  recallLatestPending,
  scrollToBottom,
} = useAgentActivityFeed({
  agentId: () => props.agentId,
  teamId: () => props.teamId ?? null,
  pageSize: PAGE_SIZE,
  listRef,
  contentRef,
  onError: () => t('agent.loadFailed'),
  onPendingRecallNotice: handleRecallNotice,
  onPendingRecalled: handleRecalled,
});

/** #716：撤回的即时提示。`error` 类复用发送失败那一行，`image` 类单独一行（不是错误）。 */
function handleRecallNotice(message: string, kind: 'image' | 'error'): void {
  if (kind === 'image') {
    superviseRecallNotice.value = message;
    return;
  }
  superviseError.value = message;
}

/** #716：撤回成功 → 空草稿（且无待发图片）时回填原文（高度由 composer 的 watch(draft) 自己重算）。 */
function handleRecalled(snapshot: { content: string; attachmentCount: number }): void {
  if (superviseDraft.value.trim() !== '' || superviseImages.items.value.length > 0) {
    return;
  }
  if (!snapshot.content) {
    return;
  }
  superviseDraft.value = snapshot.content;
}

async function sendSupervise(): Promise<void> {
  const text = superviseDraft.value.trim();
  const hasImages = superviseImages.items.value.length > 0;
  if (supervising.value || (!text && !hasImages)) {
    return;
  }
  supervising.value = true;
  superviseError.value = '';

  try {
    // 与房间对话页同一口径：发送时机统一上传，失败保留草稿与已选图片（可重试，不重传已成功项）。
    const uploadResult = await uploadImagesForSend(superviseImages, props.teamId ?? null, t);
    if (!uploadResult.ok) {
      superviseError.value = uploadResult.errorMessage;
      return;
    }

    const result = await superviseAgent(props.agentId, text, true, uploadResult.resourceIds);
    superviseDraft.value = '';
    superviseImages.clear();
    if (result && typeof result.room_id === 'number') {
      notifyControlRoom(result.room_id);
    }
    await scrollToBottom();
  } catch (error) {
    superviseError.value = error instanceof Error ? error.message : String(error);
  } finally {
    supervising.value = false;
  }
}

onBeforeUnmount(() => {
  // 预览用的 blob: 地址必须显式释放（#528 §4.1）。
  superviseImages.dispose();
});
</script>

<template>
  <div class="mx-activity-pane">
    <div ref="listRef" class="mx-activity-scroll" @scroll="handleScroll">
      <div class="mx-agent-panel">
        <p v-if="loading" class="mx-hint">{{ t('agent.loadingActivities') }}</p>
        <SettingsSection v-else-if="failed">
          <p class="mx-hint mx-hint--error">{{ t('agent.loadFailed') }}</p>
          <button type="button" class="mx-cell-action mx-cell-action--primary mx-agent-panel__retry" @click="load">
            {{ t('common.refresh') }}
          </button>
        </SettingsSection>
        <p v-else-if="visibleActivities.length === 0 && !pendingItems.length" class="mx-hint">
          {{ t('agent.noActivities') }}
        </p>

        <div v-else ref="contentRef" class="mx-section">
          <!--
            #572：这个槽位**高度恒定、始终在文档流里**，只在加载时填文字：
            原来提示块只在 `loadingMore` 时插入/抽走，每翻一页列表高度就跳一行，
            而 `loadOlder` 量的 `previousScrollHeight` 是提示还没插入时的高度 → 锚点漂一行。
            （试过给提示做绝对定位浮层：高度不跳了，但会盖住第一条活动 —— 视觉验收不过。）
          -->
          <p class="mx-activity-loading-older">{{ loadingMore ? t('agent.loadingEarlierActivities') : '' }}</p>
          <ul class="mx-agent-panel__list mx-activity-list">
            <li
              v-for="activity in visibleActivities"
              :key="activity.id"
              class="mx-activity"
              :data-status="activity.status"
              :data-type="activity.activity_type"
            >
              <AgentActivityItem :activity="activity" />
            </li>
          </ul>
        </div>
      </div>
    </div>

    <!-- #573：手机端这一处的观感（左右与下方输入行对齐、内边距/上下间距）在本组件内定点覆盖，
         不改共用组件本身（桌面活动面板与聊天页两处保持原样）。 -->
    <PendingMessageDock
      v-if="pendingItems.length > 0"
      class="mx-activity-pending"
      :items="pendingItems"
      :escalating-ids="escalatingPendingIds"
      :can-recall="true"
      :recalling-ids="recallingPendingIds"
      @escalate="handlePendingEscalate"
      @recall="handlePendingRecall"
    />

    <MobileChatComposer
      v-model="superviseDraft"
      chrome="wechat"
      :sending="supervising"
      :send-error="superviseError"
      :attachments="superviseImages.items.value"
      :can-send="superviseCanSend"
      :image-notice="superviseRecallNotice || superviseImageNotice"
      :can-recall-on-up="true"
      :placeholder="t('agent.supervise.mobilePlaceholder')"
      :send-label="t('agent.supervise.send')"
      @submit="sendSupervise"
      @recall-key="recallLatestPending"
      @add-images="superviseImages.addFiles"
      @remove-image="superviseImages.remove"
      @retry-image="handleRetryImage"
    />
  </div>
</template>

<style scoped>
.mx-activity-pane {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* #572：「加载更早」槽位 —— **高度恒定**（有没有在加载都占同样高），列表高度不因此跳动。 */
.mx-activity-loading-older {
  height: 20px;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  font-size: 0.72rem;
  line-height: 1.5;
  text-align: center;
}

.mx-activity-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  /* #577：底部 10px→4px。这一档内边距与下面 dock 的上内边距相加才是「最后一条活动 → 待发送条」的
     可见间隙：#573 只量了 dock 那一半，漏算了这里（真机可见 14px）。 */
  padding: 8px 12px 4px;
}

/*
 * #573：手机端待发送条（Operator 截图 resource 77）三处观感修正 —— 只在这一处覆盖：
 * - 宽度：`PendingMessageBar` 自己是 width:100%，而下方输入行（`.mx-composer`）左右各有 12px
 *   内边距 → 之前条子贴着屏幕边，看起来比输入框「宽一圈」。这里给 dock 补上同一档左右内边距，
 *   让待发送条的左右边界与输入框那一行对齐。
 * - 边距：条内左右内边距 12px → 14px，文字/按钮不再贴边。
 * - 间距：dock 的上下留白收紧（8px→4px 上、2px→2px 下），离上方活动列表更近。
 * 共用组件（桌面活动面板 / 聊天页）不动：它们的既有样式与本处覆盖互不影响。
 */
.mx-activity-pending.mx-activity-pending {
  /* #577：上 4px→2px（+ 上方滚动区 padding-bottom 4px = 可见间隙 6px）。 */
  padding: 2px 12px 2px;
}

.mx-activity-pending :deep(.pending-message-bar) {
  gap: 10px;
  padding: 10px 14px;
}

.mx-activity-pending :deep(.pending-message-dock__list) {
  gap: 4px;
}

.mx-activity-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mx-activity :deep(.agent-activity-item) {
  padding: 8px 10px;
}

/*
 * #579：这里原来有一条「整体给活动行开换行」的 blanket 规则（#514 建面板起就有，本意是给长
 * chip / summary 留出口）。它把 `execute_bash` 的 `--bash-description` 这种 `flex: 1 1 auto`
 * 的长摘要整段顶到第二行 —— Operator 截图里第一行只剩「执行命令」chip，标题掉到第二行。
 * 删掉它，手机端回到与桌面一致的基础行为：共用组件 `.agent-activity-item__row` 本身就是
 * `flex-wrap: nowrap` + summary 单行省略。`--message` 类型该有的换行不受影响（那条来自共用组件
 * 自己的 `.agent-activity-item--message` 规则）。
 */

/* 模型推理行保持单行：空间不足时压缩中间的模型名徽标（省略号截断），避免 token 数换行。 */
.mx-activity[data-type='llm_infer'] :deep(.agent-activity-item__row) {
  flex-wrap: nowrap;
}

.mx-activity[data-type='llm_infer'] :deep(.agent-activity-item__chip) {
  display: inline-block;
  flex: 0 1 auto;
  min-width: 0;
  line-height: 17px;
}

/* #537 思考条目：✓ 与 💭 正文保持同一行（与 PC 一致），长文本在正文块内折行（首行带 💭，续行不额外缩进）。
   #579 删掉面板的 blanket wrap 之后，这一条与桌面基础行为一致、已成显式冗余；保留它不改变任何行为，
   只是把「思考条目必须单行」写在原地（也是 #537 既有用例的锚点）。 */
.mx-activity[data-type='reasoning'] :deep(.agent-activity-item__row) {
  flex-wrap: nowrap;
}

/* #614 折叠控件：视觉 32px（触屏友好、又不至于盖住正文），命中区用 `::after` 撑到 44×44
   （iOS HIG）。锚定右下角，所以 44×44 的伪元素整块都在折叠块内部，不会被
   `overflow: hidden` 裁掉。 */
.mx-activity :deep(.agent-activity-item__chat-reply-toggle) {
  width: 32px;
  height: 32px;
}

.mx-activity :deep(.agent-activity-item__chat-reply-toggle::after) {
  content: '';
  position: absolute;
  right: 0;
  bottom: 0;
  width: 44px;
  height: 44px;
}
</style>
