<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentAvatarUrl } from '../../avatar';
import type { AgentTaskEvent, AgentTaskEventKind, AgentTaskStatus } from '../../types';
import { MIGRATION_CONTENT_PREFIX } from '../../types';
import { formatBackendDateTime } from '../../utils';
import MarkdownContent from '../ui/MarkdownContent.vue';
import TaskAttachmentList from './TaskAttachmentList.vue';

const props = defineProps<{
  events: AgentTaskEvent[];
  total: number;
  loading?: boolean;
  loadingMore?: boolean;
  hasMore?: boolean;
  error?: string;
  /** 帖子作者展示名（父组件用自己的成员表解析）。 */
  actorLabel: (id: number) => string;
  /** 帖子作者头像 URL（可选；返回空时回退到首字圆形徽标）。 */
  actorAvatar?: (id: number) => string | null;
  /**
   * 事件附件（#788）预览/下载所属团队；省略则附件只读展示（点不开预览）。
   */
  teamId?: number | null;
}>();

const emit = defineEmits<{
  'load-more': [];
  retry: [];
  'open-agent': [agentId: number];
}>();

const { t } = useI18n();

/** 系统 / 操作者不是团队成员，在组件内拦截，不交给父组件解析。 */
const SYSTEM_ACTOR_ID = -2;
const OPERATOR_ACTOR_ID = -1;

function eventKind(event: AgentTaskEvent): AgentTaskEventKind {
  if (event.from_status !== null && event.to_status !== null) {
    return 'transition';
  }
  if (event.from_status === null && event.to_status === null) {
    return 'comment';
  }
  // (null, 非null)：创建 / 存量迁移快照
  return event.content.startsWith(MIGRATION_CONTENT_PREFIX) ? 'snapshot' : 'create';
}

function actorName(event: AgentTaskEvent): string {
  if (event.actor_id === SYSTEM_ACTOR_ID) {
    return t('agent.taskEventActorSystem');
  }
  if (event.actor_id === OPERATOR_ACTOR_ID) {
    return t('agent.taskEventActorOperator');
  }
  return props.actorLabel(event.actor_id);
}

function actorInitial(event: AgentTaskEvent): string {
  const name = actorName(event).trim();
  return name ? name.slice(0, 1).toUpperCase() : '?';
}

function actorAvatarUrl(event: AgentTaskEvent): string | null {
  if (event.actor_id === OPERATOR_ACTOR_ID) {
    return getAgentAvatarUrl('OPERATOR');
  }
  if (event.actor_id <= 0) {
    return null;
  }
  return props.actorAvatar?.(event.actor_id) ?? null;
}

function actorRoleClass(event: AgentTaskEvent): string {
  if (event.actor_id === OPERATOR_ACTOR_ID) return 'is-operator';
  if (event.actor_id === SYSTEM_ACTOR_ID) return 'is-system';
  return 'is-agent';
}

function handleAvatarOpen(event: AgentTaskEvent): void {
  if (event.actor_id > 0) {
    emit('open-agent', event.actor_id);
  }
}

function statusLabel(status: AgentTaskStatus): string {
  return t(`agent.taskStatus.${status}`);
}

/** 快照事件的 content 带迁移前缀，展示时剥掉（前缀只用于识别，不是给人看的）。 */
function eventContent(event: AgentTaskEvent, kind: AgentTaskEventKind): string {
  const content = event.content ?? '';
  if (kind === 'snapshot' && content.startsWith(MIGRATION_CONTENT_PREFIX)) {
    return content.slice(MIGRATION_CONTENT_PREFIX.length).trim();
  }
  return content;
}

const hasEvents = computed(() => props.events.length > 0);

const COLLAPSE_CHAR_THRESHOLD = 180;
const COLLAPSE_LINE_THRESHOLD = 4;

const expandedEventIds = ref<Set<number>>(new Set());
const overflowingEventIds = ref<Set<number>>(new Set());
const bodyRefs = new Map<number, HTMLElement>();

function setBodyRef(eventId: number, el: unknown): void {
  if (el instanceof HTMLElement) {
    bodyRefs.set(eventId, el);
  } else {
    bodyRefs.delete(eventId);
  }
}

function isLongContent(content: string): boolean {
  if (content.length > COLLAPSE_CHAR_THRESHOLD) {
    return true;
  }
  return content.split('\n').length > COLLAPSE_LINE_THRESHOLD;
}

function isExpanded(eventId: number): boolean {
  return expandedEventIds.value.has(eventId);
}

function canToggleExpand(event: AgentTaskEvent, content: string): boolean {
  return isExpanded(event.id) || overflowingEventIds.value.has(event.id) || isLongContent(content);
}

function toggleExpanded(eventId: number): void {
  const next = new Set(expandedEventIds.value);
  if (next.has(eventId)) {
    next.delete(eventId);
  } else {
    next.add(eventId);
  }
  expandedEventIds.value = next;
}

function measureOverflows(): void {
  const next = new Set<number>();
  for (const [id, el] of bodyRefs.entries()) {
    if (!isExpanded(id) && el.scrollHeight > el.clientHeight + 2) {
      next.add(id);
    }
  }
  overflowingEventIds.value = next;
}

onMounted(() => {
  void nextTick(measureOverflows);
});

watch(
  () => props.events,
  () => {
    void nextTick(measureOverflows);
  },
  { deep: true },
);
</script>

<template>
  <section class="task-timeline">
    <header class="task-timeline__head">
      <p class="task-timeline__title">{{ t('agent.taskEventsLabel') }}</p>
      <span v-if="total > 0" class="task-timeline__total">
        {{ t('agent.taskEventsTotal', { count: total }) }}
      </span>
    </header>

    <div v-if="error" class="task-timeline__error">
      <span>{{ error }}</span>
      <button type="button" class="task-timeline__retry" @click="emit('retry')">
        {{ t('agent.taskEventsRetry') }}
      </button>
    </div>

    <div v-else-if="loading && !hasEvents" class="task-timeline__empty">
      {{ t('common.loading') }}
    </div>

    <div v-else-if="!hasEvents" class="task-timeline__empty">
      {{ t('agent.taskEventsEmpty') }}
    </div>

    <template v-else>
      <button
        v-if="hasMore"
        type="button"
        class="task-timeline__more"
        :disabled="loadingMore"
        @click="emit('load-more')"
      >
        {{ loadingMore ? t('agent.taskEventsLoadingMore') : t('agent.taskEventsLoadMore') }}
      </button>

      <ol class="task-timeline__list">
        <li
          v-for="(event, index) in events"
          :key="event.id"
          class="task-timeline__item"
          :data-kind="eventKind(event)"
          :data-actor="actorRoleClass(event)"
        >
          <div class="task-timeline__post-head">
            <div class="task-timeline__post-author">
              <span
                class="task-timeline__avatar"
                :class="[actorRoleClass(event), { 'avatar-lift': event.actor_id > 0 }]"
                :role="event.actor_id > 0 ? 'button' : undefined"
                :tabindex="event.actor_id > 0 ? 0 : undefined"
                :aria-hidden="event.actor_id > 0 ? undefined : 'true'"
                :title="event.actor_id > 0 ? t('common.viewAgentStatus', { name: actorName(event) }) : undefined"
                :aria-label="event.actor_id > 0 ? t('common.viewAgentStatus', { name: actorName(event) }) : undefined"
                data-testid="timeline-actor-avatar"
                @click.stop="handleAvatarOpen(event)"
                @keydown.enter.stop.prevent="handleAvatarOpen(event)"
              >
                <img
                  v-if="actorAvatarUrl(event)"
                  class="task-timeline__avatar-img"
                  :src="actorAvatarUrl(event)!"
                  :alt="actorName(event)"
                  draggable="false"
                />
                <template v-else>{{ actorInitial(event) }}</template>
              </span>
              <span class="task-timeline__actor">{{ actorName(event) }}</span>

              <template v-if="eventKind(event) === 'transition'">
                <span class="task-timeline__status">{{ statusLabel(event.from_status!) }}</span>
                <span class="task-timeline__arrow" aria-hidden="true">→</span>
                <span class="task-timeline__status" :data-to="event.to_status">
                  {{ statusLabel(event.to_status!) }}
                </span>
              </template>
              <span v-else class="task-timeline__kind">
                {{ t(`agent.taskEventKind.${eventKind(event)}`) }}
              </span>
            </div>

            <div class="task-timeline__post-meta">
              <span class="task-timeline__time">{{ formatBackendDateTime(event.created_at) }}</span>
              <span class="task-timeline__floor">#{{ index + 1 }}</span>
            </div>
          </div>

          <div
            v-if="eventContent(event, eventKind(event))"
            class="task-timeline__detail"
          >
            <div
              :ref="(el) => setBodyRef(event.id, el)"
              class="task-timeline__detail-body"
              :class="{
                'is-collapsed': !isExpanded(event.id) && canToggleExpand(event, eventContent(event, eventKind(event))),
              }"
            >
              <MarkdownContent
                class="task-timeline__detail-text"
                :content="eventContent(event, eventKind(event))"
              />
            </div>
            <div
              v-if="canToggleExpand(event, eventContent(event, eventKind(event)))"
              class="task-timeline__expand-row"
            >
              <button
                type="button"
                class="task-timeline__expand-btn"
                :aria-expanded="isExpanded(event.id)"
                @click="toggleExpanded(event.id)"
              >
                {{ isExpanded(event.id) ? t('agent.taskEventCollapse') : t('agent.taskEventExpand') }}
              </button>
            </div>
          </div>

          <!-- #788：事件附件独立于正文渲染 —— 纯附件评论（content 为空）也能看见挂的东西。 -->
          <div v-if="event.attachments && event.attachments.length > 0" class="task-timeline__attachments">
            <TaskAttachmentList :attachments="event.attachments" :team-id="teamId ?? null" compact />
          </div>
        </li>
      </ol>
    </template>
  </section>
</template>

<style scoped>
.task-timeline {
  margin-top: 16px;
}

.task-timeline__attachments {
  margin-top: 6px;
  padding-left: 2px;
}

.task-timeline__head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 10px;
}

.task-timeline__title {
  margin: 0;
  color: var(--text-strong);
  font-size: 0.78rem;
  font-weight: 700;
}

.task-timeline__total {
  color: var(--muted);
  font-size: 0.7rem;
}

.task-timeline__empty {
  padding: 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-soft) 84%, transparent);
  color: var(--muted);
  font-size: 0.78rem;
}

.task-timeline__error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--danger) 10%, var(--surface-soft) 90%);
  color: var(--danger);
  font-size: 0.78rem;
}

.task-timeline__retry {
  padding: 4px 10px;
  border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font-size: 0.72rem;
  cursor: pointer;
}

.task-timeline__more {
  width: 100%;
  margin-bottom: 8px;
  padding: 6px 10px;
  border: 1px dashed color-mix(in srgb, var(--panel-border) 82%, transparent);
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.74rem;
  cursor: pointer;
}

.task-timeline__more:hover:not(:disabled) {
  background: color-mix(in srgb, var(--surface-soft) 80%, transparent);
  color: var(--text-strong);
}

.task-timeline__more:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.task-timeline__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
}

/* 简洁论坛楼层：去掉边框卡片，直接用横线分割 */
.task-timeline__item {
  padding: 10px 2px;
  border-bottom: 1px solid color-mix(in srgb, var(--panel-border) 68%, transparent);
}

.task-timeline__item:first-child {
  padding-top: 2px;
}

.task-timeline__item:last-child {
  border-bottom: 0;
  padding-bottom: 2px;
}

.task-timeline__post-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
}

.task-timeline__post-author {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.task-timeline__avatar {
  flex: 0 0 22px;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  overflow: hidden;
  background: color-mix(in srgb, var(--surface-soft) 92%, var(--panel-border) 8%);
  color: var(--text-secondary);
  font-size: 0.66rem;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.task-timeline__avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.task-timeline__avatar.is-operator {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
  color: var(--accent);
}

.task-timeline__avatar.is-system {
  background: color-mix(in srgb, var(--text-secondary) 14%, transparent);
  color: var(--muted);
}

.task-timeline__actor {
  color: var(--text-strong);
  font-size: 0.76rem;
  font-weight: 600;
}

.task-timeline__kind {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--surface-pill);
  color: var(--text-secondary);
  font-size: 0.68rem;
}

.task-timeline__item[data-kind='comment'] .task-timeline__kind {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
}

.task-timeline__item[data-kind='snapshot'] .task-timeline__kind {
  color: var(--muted);
}

.task-timeline__status {
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
  color: var(--text-secondary);
  font-size: 0.68rem;
}

.task-timeline__arrow {
  color: var(--muted);
  font-size: 0.7rem;
}

.task-timeline__post-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  margin-left: auto;
}

.task-timeline__time {
  color: var(--muted);
  font-size: 0.68rem;
  font-variant-numeric: tabular-nums;
}

.task-timeline__floor {
  color: var(--muted);
  font-size: 0.66rem;
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}

/* 帖子正文：默认限制最大高度，超出折叠并支持展开/收起 */
.task-timeline__detail {
  margin-top: 7px;
  padding-left: 30px;
}

.task-timeline__detail-body {
  position: relative;
}

.task-timeline__detail-body.is-collapsed {
  max-height: 120px;
  overflow: hidden;
}

.task-timeline__expand-row {
  margin-top: 4px;
  display: flex;
  justify-content: flex-end;
}

.task-timeline__expand-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
}

.task-timeline__expand-btn:hover {
  text-decoration: underline;
}

.task-timeline__detail-text {
  color: var(--text-primary);
  font-size: 0.78rem;
  line-height: 1.55;
  word-break: break-word;
}

/* markdown 段间距收紧 */
.task-timeline__detail-text :deep(* + p),
.task-timeline__detail-text :deep(* + blockquote),
.task-timeline__detail-text :deep(* + ul),
.task-timeline__detail-text :deep(* + ol),
.task-timeline__detail-text :deep(* + .markdown-code-block),
.task-timeline__detail-text :deep(* + table) {
  margin-top: 0.35em;
}

.task-timeline__detail-text :deep(h1),
.task-timeline__detail-text :deep(h2),
.task-timeline__detail-text :deep(h3),
.task-timeline__detail-text :deep(h4),
.task-timeline__detail-text :deep(h5),
.task-timeline__detail-text :deep(h6) {
  margin-top: 0.5em;
}

.task-timeline__detail-text :deep(li + li) {
  margin-top: 0.15em;
}
</style>
