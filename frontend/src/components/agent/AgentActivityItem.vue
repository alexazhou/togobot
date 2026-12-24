<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { getTeamAgents, getTeamRooms } from '../../realtime/runtimeStore';
import type { AgentActivity } from '../../types';
import AgentActivityToken from './AgentActivityToken.vue';
import ActivityBashResult from './activity/ActivityBashResult.vue';
import ActivityChatReply from './activity/ActivityChatReply.vue';
import ActivityEditDiff from './activity/ActivityEditDiff.vue';
import ActivityReasoning from './activity/ActivityReasoning.vue';
import ActivityReceivedMessages from './activity/ActivityReceivedMessages.vue';
import ActivityToolResult from './activity/ActivityToolResult.vue';
import {
  buildActivityView,
  resolveTaskRoomNameFromRooms,
  splitMiddleEllipsis,
  type Translate,
} from './activity/activityViewModel';

const { t } = useI18n();

const props = defineProps<{
  activity: AgentActivity;
}>();

// 发言内容（send_chat_msg / chat_reply）默认展开，长内容仍可手动收起。
const chatReplyCollapsed = ref(false);

const activityView = computed(() => buildActivityView({
  activity: props.activity,
  t: t as unknown as Translate,
  resolveTaskRoomName: (teamId, taskRoomId) =>
    resolveTaskRoomNameFromRooms(getTeamRooms(teamId), taskRoomId, getTeamAgents(teamId)),
}));

const toolArgsParts = computed(() =>
  activityView.value.showToolArguments
    ? splitMiddleEllipsis(activityView.value.toolArguments)
    : null,
);
</script>

<template>
  <article
    class="agent-activity-item"
    :class="{
      'agent-activity-item--expanded': activityView.expandedContent,
      'agent-activity-item--message': activityView.expandedMessage,
      'agent-activity-item--tool-result': activityView.expandedToolResult,
      'agent-activity-item--bash-result': activityView.executeBashResult,
      'agent-activity-item--edit-diff': Boolean(activityView.editDiff),
    }"
    :data-status="activity.status"
    :data-activity-type="activity.activity_type"
  >
    <div
      class="agent-activity-item__row"
      :class="{ 'agent-activity-item__row--reasoning': Boolean(activityView.reasoningContent) }"
    >
      <span class="agent-activity-item__state-anchor" tabindex="0">
        <span class="agent-activity-item__state" :data-status="activity.status">{{ activityView.stateSymbol }}</span>
        <span class="agent-activity-item__state-popover">
          <span class="agent-activity-item__state-row">
            <span class="agent-activity-item__state-row-left">
              <span class="agent-activity-item__state-title">{{ activityView.title }}</span>
              <span class="agent-activity-item__state-meta agent-activity-item__state-meta--strong">{{ activityView.durationText }}</span>
            </span>
            <span class="agent-activity-item__state-meta">{{ activityView.startedAtText }}</span>
          </span>
          <span v-if="activityView.exitCode" class="agent-activity-item__state-extra">
            {{ activityView.exitCode }}
          </span>
        </span>
      </span>
      <ActivityReasoning
        v-if="activityView.reasoningContent"
        :content="activityView.reasoningContent"
      />
      <strong v-if="activityView.inlineTitle" class="agent-activity-item__title">{{ activityView.title }}</strong>
      <span
        v-if="activityView.showToolName"
        class="agent-activity-item__chip agent-activity-item__chip--mono"
        :class="{ 'agent-activity-item__chip--danger': activity.status === 'failed' }"
        :title="activityView.displayToolName"
      >{{ activityView.displayToolName }}</span>
      <span
        v-if="activityView.execEnvBadge"
        class="agent-activity-item__chip agent-activity-item__chip--env"
        :title="activityView.execEnvBadgeTitle"
        data-exec-env="container"
      >{{ activityView.execEnvBadge }}</span>
      <span
        v-if="activityView.showToolArguments"
        class="agent-activity-item__summary agent-activity-item__summary--code agent-activity-item__tool-args"
        :class="{ 'agent-activity-item__tool-args--middle-ellipsis': Boolean(toolArgsParts) }"
        :title="activityView.toolArguments"
      >
        <template v-if="toolArgsParts">
          <span class="agent-activity-item__tool-args-head">{{ toolArgsParts.head }}</span><span class="agent-activity-item__tool-args-tail">{{ toolArgsParts.tail }}</span>
        </template>
        <template v-else>{{ activityView.toolArguments }}</template>
      </span>
      <span
        v-if="activityView.showModelInLlmInfer"
        class="agent-activity-item__chip agent-activity-item__chip--mono"
        :title="activityView.model"
      >{{ activityView.model }}</span>
      <span
        v-if="activityView.retryHistoryText"
        class="agent-activity-item__chip agent-activity-item__chip--danger"
        :title="activityView.retryHistoryText"
      >{{ activityView.retryHistoryText }}</span>
      <span
        v-if="activityView.sendMessagePrefix"
        class="agent-activity-item__direction"
        aria-hidden="true"
      >➡️</span>
      <span
        v-if="activityView.sendMessagePrefix"
        class="agent-activity-item__chip"
        :title="activityView.sendMessagePrefix"
      >{{ activityView.sendMessagePrefix }}</span>
      <span
        v-if="activityView.startChatTarget"
        class="agent-activity-item__chip"
        :title="activityView.startChatTarget"
      >{{ activityView.startChatTarget }}</span>
      <span
        v-if="activityView.taskTitle"
        class="agent-activity-item__chip"
        :title="activityView.taskTitle"
      >{{ activityView.taskTitle }}</span>
      <span
        v-if="activityView.retryText"
        class="agent-activity-item__summary agent-activity-item__summary--danger"
        :title="activityView.retryText"
      >{{ activityView.retryText }}</span>
      <span
        v-if="activityView.showSummary"
        class="agent-activity-item__summary"
        :class="{
          'agent-activity-item__summary--code': activityView.summaryIsCode,
          'agent-activity-item__summary--bash-description': activityView.executeBashResult && Boolean(activityView.executeBashDescription),
        }"
        :title="activityView.summaryTitle"
      >{{ activityView.summary }}</span>
      <span
        v-if="activityView.showModelOutsideLlmInfer"
        class="agent-activity-item__chip agent-activity-item__chip--mono"
        :title="activityView.model"
      >{{ activityView.model }}</span>
      <span
        v-if="activityView.showMetadataToolName"
        class="agent-activity-item__chip agent-activity-item__chip--mono"
        :title="activityView.metadataToolName"
      >{{ activityView.metadataToolName }}</span>
      <AgentActivityToken :activity="activity" />
      <span v-if="activityView.taskRoomLabel" class="agent-activity-item__tail">
        <span
          class="agent-activity-item__finish-turn-room"
          :title="activityView.taskRoomLabel"
        >{{ activityView.taskRoomLabel }}</span>
      </span>
    </div>
    <ActivityChatReply
      v-if="activityView.sendChatMsgContent && !activityView.sendChatMsgError"
      :content="activityView.sendChatMsgContent"
      :collapsed="chatReplyCollapsed"
      :collapsible="activityView.sendChatMsgTruncated"
      @toggle="chatReplyCollapsed = !chatReplyCollapsed"
    />
    <p v-if="activityView.sendChatMsgError" class="agent-activity-item__error">调用失败：{{ activityView.sendChatMsgError }}</p>
    <p v-if="activityView.showRetryErrorMessage" class="agent-activity-item__error">{{ activityView.retryErrorText }}</p>
    <ActivityBashResult
      v-if="activityView.executeBashResult"
      :command="activityView.executeBashCommand"
      :stdout="activityView.stdout"
      :stderr="activityView.stderr"
    />
    <ActivityEditDiff
      v-else-if="activityView.editDiff"
      :diff="activityView.editDiff"
    />
    <ActivityToolResult
      v-else-if="activityView.expandedToolResult || activityView.image"
      :content="activityView.toolResult"
      :image="activityView.image"
      :dedicated="activityView.toolResultDedicated"
      :markdown="activityView.toolResultDedicated"
    />
    <ActivityReceivedMessages
      v-if="activityView.showReceivedMessages"
      :messages="activityView.receivedMessages"
    />
    <p v-if="activityView.showErrorMessage" class="agent-activity-item__error">{{ activity.error_message }}</p>
    <ActivityChatReply
      v-if="activityView.chatReplyContent"
      :content="activityView.chatReplyContent"
      :collapsed="chatReplyCollapsed"
      :collapsible="activityView.chatReplyIsLong"
      @toggle="chatReplyCollapsed = !chatReplyCollapsed"
    />
  </article>
</template>

<style scoped>
.agent-activity-item {
  display: grid;
  gap: 3px;
  padding: 6px 8px;
  border-radius: 10px;
  background: var(--surface-activity-item);
  border: 1px solid var(--border-activity-item);
  flex-shrink: 0;
  position: relative;
  min-width: 0;
  overflow-wrap: anywhere;
}

.agent-activity-item:hover,
.agent-activity-item:focus-within {
  z-index: 50;
}

.agent-activity-item[data-status='started'] {
  background: var(--surface-activity-item-active);
  border-color: var(--border-subtle);
}

.agent-activity-item[data-status='failed'] {
  border-color: var(--border-danger-item);
  background: var(--surface-danger-item);
  --activity-danger-fg: var(--danger);
  --activity-bash-fg: var(--danger);
}

.agent-activity-item__row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: nowrap;
  overflow: visible;
}

.agent-activity-item__row--reasoning {
  align-items: flex-start;
}

.agent-activity-item__state-anchor {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  outline: none;
}

.agent-activity-item__row--reasoning .agent-activity-item__state-anchor,
.agent-activity-item--expanded .agent-activity-item__state-anchor {
  margin-top: 0.18rem;
}

.agent-activity-item__state {
  flex: none;
  width: 14px;
  text-align: center;
  font-size: 0.78rem;
  font-weight: 600;
  line-height: 1;
  color: var(--muted);
}

.agent-activity-item__state[data-status='started'],
.agent-activity-item__state[data-status='succeeded'] {
  color: var(--good);
}

.agent-activity-item__state[data-status='failed'],
.agent-activity-item__state[data-status='cancelled'] {
  color: var(--danger, #f85149);
}

.agent-activity-item__state-popover {
  position: absolute;
  top: 50%;
  left: calc(100% + 12px);
  z-index: 100;
  display: grid;
  gap: 8px;
  min-width: 236px;
  max-width: 280px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--border-activity-popover);
  background: var(--surface-activity-popover);
  box-shadow:
    var(--activity-shadow-popover),
    inset 0 1px 0 var(--activity-inset-highlight);
  opacity: 0;
  visibility: hidden;
  transform: translateY(-50%) translateX(-4px);
  pointer-events: auto;
  transition:
    opacity 120ms ease,
    transform 120ms ease,
    visibility 120ms ease;
}

.agent-activity-item__state-anchor:hover .agent-activity-item__state-popover,
.agent-activity-item__state-anchor:focus-visible .agent-activity-item__state-popover,
.agent-activity-item__state-anchor:focus-within .agent-activity-item__state-popover {
  opacity: 1;
  visibility: visible;
  transform: translateY(-50%) translateX(0);
}

.agent-activity-item__state-title {
  color: var(--text-strong);
  font-size: 0.78rem;
  line-height: 1.25;
  font-weight: 600;
  white-space: nowrap;
}

.agent-activity-item__state-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
}

.agent-activity-item__state-row-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.agent-activity-item__state-meta {
  color: var(--text);
  font-size: 0.72rem;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  opacity: 0.88;
}

.agent-activity-item__state-meta--strong {
  font-weight: 600;
  opacity: 1;
}

.agent-activity-item__state-extra {
  color: var(--muted);
  font-size: 0.7rem;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.agent-activity-item__title {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 18px;
  color: var(--text-strong);
  font-size: 0.82rem;
  line-height: 1;
  font-weight: 600;
}

.agent-activity-item__row span {
  color: var(--text-strong);
  font-size: 0.7rem;
  line-height: 1.2;
}

.agent-activity-item__chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  max-width: 180px;
  min-width: 0;
  height: 18px;
  padding: 0 6px;
  line-height: 1;
  border-radius: 4px;
  background: var(--surface-chip);
  color: var(--text-strong);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agent-activity-item__chip--mono {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.66rem;
  padding-bottom: 1px;
}

.agent-activity-item__chip--danger {
  background: var(--surface-chip-danger);
  color: var(--danger);
}

.agent-activity-item__chip--env {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.66rem;
  font-variant-numeric: tabular-nums;
  font-weight: 400;
  padding-bottom: 1px;
  max-width: 140px;
  border: 1px solid color-mix(in srgb, var(--state-info) 24%, var(--border-default) 76%);
  background: color-mix(in srgb, var(--state-info) 12%, var(--surface-panel) 88%);
  color: color-mix(in srgb, var(--state-info) 84%, var(--text-primary) 16%);
}

.agent-activity-item__direction {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 18px;
  color: var(--text-secondary);
  font-size: 0.76rem;
  line-height: 1;
}

.agent-activity-item__tail {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: none;
  min-width: max-content;
  padding-left: 8px;
}

.agent-activity-item__tail > * {
  flex: none;
}

.agent-activity-item[data-activity-type='tool_call'] .agent-activity-item__tail {
  flex: 0 1 auto;
  min-width: 0;
}

.agent-activity-item__finish-turn-room {
  min-width: 0;
  max-width: 220px;
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-activity-item__summary {
  min-width: 0;
  flex: 1 1 0;
  color: var(--text-description);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agent-activity-item__tool-args {
  flex: 1 1 0;
  min-width: 0;
  max-width: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agent-activity-item__tool-args--middle-ellipsis {
  display: inline-flex;
  align-items: center;
  text-overflow: clip;
}

.agent-activity-item__row .agent-activity-item__tool-args span {
  color: inherit;
  font-size: inherit;
  line-height: inherit;
}

.agent-activity-item__tool-args-head {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-activity-item__tool-args-tail {
  flex: 0 0 auto;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-activity-item[data-status='started'] .agent-activity-item__summary {
  color: var(--muted);
}

.agent-activity-item__summary--code {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.69rem;
  font-weight: 600;
  color: var(--muted);
}

.agent-activity-item__summary--danger {
  color: var(--danger);
}

.agent-activity-item__error {
  margin: 0;
  color: var(--danger);
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.35;
  padding-left: 22px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agent-activity-item[data-status='failed'] .agent-activity-item__title {
  color: var(--text-danger-strong);
}

.agent-activity-item[data-status='failed'] .agent-activity-item__row span {
  color: var(--text-danger-muted);
}

.agent-activity-item[data-status='failed'] .agent-activity-item__summary,
.agent-activity-item[data-status='failed'] :deep(.agent-activity-item__tool-result) {
  color: var(--danger);
}

.agent-activity-item[data-status='failed'] .agent-activity-item__chip {
  background: var(--surface-chip-danger);
  color: var(--danger);
}

.agent-activity-item--expanded .agent-activity-item__row {
  flex-wrap: nowrap;
  align-items: flex-start;
}

.agent-activity-item--expanded .agent-activity-item__summary:not(.agent-activity-item__tool-args) {
  flex: 1 1 auto;
  min-width: 0;
  padding-left: 0;
  white-space: pre-wrap;
  overflow: visible;
  text-overflow: clip;
  font-size: 0.8rem;
  line-height: 1.55;
  color: var(--text-description);
}

.agent-activity-item--expanded .agent-activity-item__tail {
  margin-left: auto;
  width: auto;
  padding-left: 8px;
}

.agent-activity-item--message .agent-activity-item__row {
  flex-wrap: wrap;
  align-items: flex-start;
}

.agent-activity-item--message .agent-activity-item__summary {
  flex: 1 0 100%;
  order: 10;
  padding-left: 22px;
}

.agent-activity-item--message .agent-activity-item__tail {
  order: 11;
}

.agent-activity-item--tool-result .agent-activity-item__row,
.agent-activity-item--edit-diff .agent-activity-item__row {
  flex-wrap: nowrap;
  align-items: center;
}

.agent-activity-item--tool-result .agent-activity-item__summary {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.2;
  color: var(--text-description);
}

/*
 * bash 描述与左侧 18px chip 保持中线对齐。
 * 选择器写成 `__summary.__summary--bash-description`（3 个类）不是为了冗余：
 *   `.agent-activity-item--expanded .agent-activity-item__summary:not(.…__tool-args)` 也是 3 个类，
 *   只靠书写顺序压不住它。而 execute_bash 只要有 description/command 就带 `--expanded`
 *   （activityViewModel 的 `hasExecuteBashDetails` → `expandedContent`），于是展开态那条把
 *   描述改成 `white-space: pre-wrap; overflow: visible`、行高 1.55，本规则只剩 height:18px 生效
 *   → 长描述折到第二行、溢出 18px 的行盒，压到下面的 `$ command` / 输出上（手机端截图）。
 *   加一个类把特异性抬到同级、再靠后面的书写顺序覆盖。
 */
.agent-activity-item--bash-result .agent-activity-item__summary.agent-activity-item__summary--bash-description {
  align-self: center;
  height: 18px;
  line-height: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
