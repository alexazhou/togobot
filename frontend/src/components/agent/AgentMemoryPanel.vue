<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  MEMORY_STAR_SUMMARY_LIMIT,
  MEMORY_STAR_TOTAL_LIMIT as STAR_TOTAL_LIMIT,
  useAgentMemories,
} from '../../composables/useAgentMemories';
import { formatBackendDateTime } from '../../utils';
import type { AgentMemory } from '../../types';
import ErrorBanner from '../ui/ErrorBanner.vue';

/**
 * Agent 个人卡片「记忆」Tab —— **纯只读**查阅面板。
 *
 * 后端只提供查询接口（`GET /agents/<id>/memories.json`），记忆的增删改一律由
 * Agent 在对话中自治完成（step1 §2.2 已定），所以这里刻意没有新建/编辑/删除按钮。
 *
 * 星标统计口径：固定取**该 Agent 全部 ACTIVE 记忆**的占用数，不受 tab 筛选影响。
 * 否则切到「已归档」时星标数会变成 0，看起来像额度被清空了。
 */
const props = defineProps<{
  open: boolean;
  agentId: number | null;
}>();

const emit = defineEmits<{
  'count-change': [count: number];
}>();

const { t } = useI18n();

type MemoryFilter = 'active' | 'archived' | 'all';

const filter = ref<MemoryFilter>('active');
/** 展开正文的记忆 id 集合（卡片内原地展开，不弹二级窗口）。 */
const expandedIds = ref<Set<number>>(new Set());

const {
  memories,
  loading,
  errorMessage,
  starredStats,
  activeCount,
  archivedCount,
} = useAgentMemories({
  agentId: () => props.agentId,
  enabled: () => props.open,
  onError: () => t('agent.memoryLoadFailed'),
  onReset: () => {
    expandedIds.value = new Set();
  },
});

const starUsageLabel = computed(() => t('agent.memoryStarUsage', {
  total: starredStats.value.total,
  totalLimit: STAR_TOTAL_LIMIT,
  summary: starredStats.value.summary,
  summaryLimit: MEMORY_STAR_SUMMARY_LIMIT,
}));

const visibleMemories = computed(() => {
  if (filter.value === 'archived') {
    return memories.value.filter((memory) => memory.status === 'archived');
  }
  if (filter.value === 'active') {
    return memories.value.filter((memory) => memory.status === 'active');
  }
  return memories.value;
});

const memoryCountLabel = computed(() => t('agent.memoryCount', { count: visibleMemories.value.length }));

/** 无记忆时的提示文案随筛选变化，避免「全部」筛到空列表却说「暂无长期记忆」。 */
const emptyLabel = computed(() => t('agent.noMemories'));

watch(
  () => [props.open, props.agentId, visibleMemories.value.length] as const,
  ([open, agentId, len]) => {
    emit('count-change', !open || agentId === null ? 0 : len);
  },
  { immediate: true },
);

function toggleExpanded(id: number): void {
  const next = new Set(expandedIds.value);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  expandedIds.value = next;
}

function isExpanded(id: number): boolean {
  return expandedIds.value.has(id);
}

function starBadgeHint(memory: AgentMemory): string {
  if (memory.star_level === 'summary') {
    return t('agent.memoryStarSummaryHint');
  }
  if (memory.star_level === 'title') {
    return t('agent.memoryStarTitleHint');
  }
  return '';
}

function updatedAtLabel(memory: AgentMemory): string {
  const formatted = formatBackendDateTime(memory.updated_at);
  return formatted ? t('agent.memoryUpdatedAt', { time: formatted }) : '';
}

function setFilter(next: MemoryFilter): void {
  filter.value = next;
}
</script>

<template>
  <div class="agent-memory-panel-body">
    <div class="agent-memory-toolbar">
      <div class="agent-memory-filter">
        <button
          type="button"
          class="agent-memory-filter__btn"
          :class="{ 'is-active': filter === 'active' }"
          @click="setFilter('active')"
        >{{ t('agent.memoryFilterActive') }} ({{ activeCount }})</button>
        <button
          type="button"
          class="agent-memory-filter__btn"
          :class="{ 'is-active': filter === 'archived' }"
          @click="setFilter('archived')"
        >{{ t('agent.memoryFilterArchived') }} ({{ archivedCount }})</button>
        <button
          type="button"
          class="agent-memory-filter__btn"
          :class="{ 'is-active': filter === 'all' }"
          @click="setFilter('all')"
        >{{ t('agent.memoryFilterAll') }} ({{ memories.length }})</button>
      </div>
      <span class="agent-memory-stars" :data-full="starredStats.total >= STAR_TOTAL_LIMIT">
        {{ starUsageLabel }}
      </span>
    </div>

    <ErrorBanner v-if="errorMessage" :message="errorMessage" />
    <div v-else-if="loading && !memories.length" class="loading-card">{{ t('agent.loadingMemories') }}</div>
    <div v-else-if="!loading && !visibleMemories.length" class="agent-activity-empty">
      {{ emptyLabel }}
    </div>
    <div v-else class="agent-memory-list sidebar-scroll">
      <article
        v-for="memory in visibleMemories"
        :key="memory.id"
        class="agent-memory-card"
        :class="{
          'is-archived': memory.status === 'archived',
          'is-starred': memory.star_level !== 'none',
        }"
        :data-memory-id="memory.id"
        :data-star-level="memory.star_level"
        :data-status="memory.status"
      >
        <header class="agent-memory-card__head" @click="toggleExpanded(memory.id)">
          <span
            v-if="memory.star_level !== 'none'"
            class="agent-memory-card__star"
            :data-star-level="memory.star_level"
            :title="starBadgeHint(memory)"
            :aria-label="starBadgeHint(memory)"
            role="img"
          >
            <i class="fa-solid fa-star" aria-hidden="true"></i>
          </span>
          <span class="agent-memory-card__title" :title="memory.title">{{ memory.title }}</span>
          <span v-if="memory.status === 'archived'" class="agent-memory-card__archived">
            {{ t('agent.memoryArchived') }}
          </span>
          <span class="agent-memory-card__meta">
            <span class="agent-memory-card__id">#{{ memory.id }}</span>
            <span v-if="updatedAtLabel(memory)" class="agent-memory-card__time">{{ updatedAtLabel(memory) }}</span>
          </span>
        </header>

        <p class="agent-memory-card__summary">{{ memory.summary }}</p>

        <div class="agent-memory-card__tags">
          <template v-if="memory.tags.length">
            <span v-for="tag in memory.tags" :key="tag" class="agent-memory-card__tag">{{ tag }}</span>
          </template>
          <button
            type="button"
            class="agent-memory-card__toggle"
            :aria-expanded="isExpanded(memory.id)"
            @click="toggleExpanded(memory.id)"
          >
            {{ isExpanded(memory.id) ? t('agent.memoryCollapse') : t('agent.memoryExpand') }}
          </button>
        </div>

        <pre v-if="isExpanded(memory.id)" class="agent-memory-card__content">{{ memory.content }}</pre>
      </article>
    </div>
  </div>
</template>

<style scoped>
.agent-memory-panel-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

.agent-memory-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
  padding: 8px 12px 4px;
}

.agent-memory-filter {
  display: flex;
  gap: 6px;
}

.agent-memory-filter__btn {
  padding: 3px 10px;
  border-radius: 99px;
  border: 1px solid var(--panel-border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}

.agent-memory-filter__btn:hover {
  background: color-mix(in srgb, var(--surface-soft) 60%, transparent);
  color: var(--text-primary);
}

.agent-memory-filter__btn.is-active {
  background: color-mix(in srgb, var(--interactive-selected) 22%, var(--surface-pill) 78%);
  border-color: color-mix(in srgb, var(--interactive-selected) 34%, var(--panel-border) 66%);
  color: var(--text-strong);
}

.agent-memory-stars {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.agent-memory-stars[data-full='true'] {
  color: var(--banner-error-text);
}

.agent-memory-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 0;
}

.agent-memory-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--panel-border);
  border-radius: 12px;
  background: var(--surface-soft);
}

.agent-memory-card.is-starred {
  border-color: color-mix(in srgb, var(--accent) 32%, var(--panel-border) 68%);
}

.agent-memory-card.is-archived {
  opacity: 0.78;
}

/* 标题行不换行：标题过长时自身截断（省略号），保证右侧时间不会被挤到下一行。 */
.agent-memory-card__head {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

/* 星标等级用颜色区分：概要级黄金星，标题级白银星；文字标签保留在 title / aria-label。 */
.agent-memory-card__star {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  font-size: 12px;
  line-height: 1;
}

.agent-memory-card__star[data-star-level='summary'] {
  color: var(--state-warning);
}

.agent-memory-card__star[data-star-level='title'] {
  color: color-mix(in srgb, var(--text-secondary) 55%, #ffffff 45%);
}

/* `min-width: 0` 是截断的前提：flex 子项默认 min-width:auto 会拒绝收缩。 */
.agent-memory-card__title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--text-strong);
}

.agent-memory-card__archived {
  flex-shrink: 0;
  padding: 1px 8px;
  border-radius: 99px;
  font-size: 11px;
  border: 1px solid var(--panel-border);
  color: var(--text-secondary);
}

.agent-memory-card__meta {
  flex-shrink: 0;
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

.agent-memory-card__summary {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  word-break: break-word;
}

.agent-memory-card__tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  color: var(--muted);
}

.agent-memory-card__tag {
  padding: 1px 8px;
  border-radius: 99px;
  border: 1px solid var(--panel-border);
}

/* 与标签同一行、贴右：`margin-left: auto` 吃掉标签行剩余空间；
   无标签时这一行只剩按钮，仍然靠右（模板里该行常驻渲染）。 */
.agent-memory-card__toggle {
  margin-left: auto;
  flex-shrink: 0;
  padding: 2px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.agent-memory-card__toggle:hover {
  background: color-mix(in srgb, var(--surface-pill) 70%, transparent);
  color: var(--text-primary);
}

/* 保留换行与空格：正文常含步骤列表 / 代码块形态，按普通文本折叠会读不出结构。 */
.agent-memory-card__content {
  margin: 0;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--surface-pill);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 320px;
  overflow: auto;
}

.agent-activity-empty {
  min-height: 120px;
  display: grid;
  place-items: center;
  color: var(--muted);
  margin: 0 0 10px;
}

.loading-card {
  padding: 14px;
  border: 1px solid var(--panel-border);
  border-radius: 14px;
  background: var(--surface-soft);
}

/* 视觉参数（圆角/背景/边框/文字色/内边距）由 ui/ErrorBanner.vue 提供，
   这里只留本面板的排版外边距。 */
.error-banner {
  margin: 0 10px 10px;
}
</style>
