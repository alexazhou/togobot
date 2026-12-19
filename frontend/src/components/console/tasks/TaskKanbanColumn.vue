<script setup lang="ts">
/**
 * #558 T7：看板单列。
 *
 * 三个布局约束来自 step1 §4.3：
 * 1. **列头吸顶**：滚动列内卡片时列标题与数量始终可见；
 * 2. **列内独立纵向滚动**：每列自己的 `overflow-y`，不带动其它列；
 * 3. **终态列分批**：`已完成` / `已取消` 先渲染 `batchSize`（30）条，点「加载更多」再加一批，
 *    避免历史项目几百条终态任务一次渲染把面板拖卡。
 *
 * 空列不隐藏：渲染虚线空槽 + 轻文案，保持列结构稳定（step1 §4.3「空态表现」）。
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentTask } from '../../../types';
import type { ChildProgress, TaskBoardColumn } from '../../../utils/taskBoard';
import TaskKanbanCard from './TaskKanbanCard.vue';

const props = withDefaults(defineProps<{
  column: TaskBoardColumn;
  tasks: AgentTask[];
  agentLabels: Record<number, string>;
  agentAvatars?: Record<number, string>;
  childProgress: Map<number, ChildProgress>;
  /** 终态列每批渲染条数（step1 §4.3「如 30 条」）。 */
  batchSize?: number;
  /** 列头显示的总数（无客户端筛选时优先用服务端全量口径，缺省回退 tasks.length）。 */
  totalCount?: number | null;
}>(), {
  agentAvatars: () => ({}),
  batchSize: 30,
  totalCount: null,
});

const emit = defineEmits<{
  open: [task: AgentTask];
  'open-agent': [agentId: number];
}>();

const { t } = useI18n();

const SCROLL_LOAD_THRESHOLD = 120;

const bodyRef = ref<HTMLElement | null>(null);
const visibleCount = ref(props.batchSize);

/** 非终态列全量渲染；终态列只渲染已加载批次。 */
const visibleTasks = computed(() => (
  props.column.terminal ? props.tasks.slice(0, visibleCount.value) : props.tasks
));

const hasMore = computed(() => props.column.terminal && props.tasks.length > visibleTasks.value.length);

/**
 * 换目录/换筛选导致任务整体换了一批时，把批次数复位到初始值。
 *
 * 判据不是「长度变了」（WS 增删一条也会变），而是「首条 id 变了或列表变短到不足一批」——
 * 否则用户已经点过「加载更多」之后，任何一条实时推送都会把列表缩回去、滚动位置跳掉。
 */
watch(
  () => props.tasks,
  (next, previous) => {
    const nextFirst = next[0]?.id ?? null;
    const previousFirst = previous?.[0]?.id ?? null;
    if (nextFirst !== previousFirst || next.length < props.batchSize) {
      visibleCount.value = props.batchSize;
    }
  },
);

function loadMore(): void {
  visibleCount.value += props.batchSize;
}

function handleBodyScroll(): void {
  if (!hasMore.value) {
    return;
  }
  const el = bodyRef.value;
  if (!el) {
    return;
  }
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_LOAD_THRESHOLD) {
    loadMore();
  }
}
</script>

<template>
  <section class="task-kanban-column" :data-column="column.key">
    <header class="task-kanban-column__head">
      <h4 class="task-kanban-column__title">{{ t(`taskBoard.column.${column.key}`) }}</h4>
      <span class="task-kanban-column__count" data-testid="column-count">{{ totalCount ?? tasks.length }}</span>
    </header>

    <div ref="bodyRef" class="task-kanban-column__body" @scroll.passive="handleBodyScroll">
      <p v-if="visibleTasks.length === 0" class="task-kanban-column__empty">
        {{ t(`taskBoard.emptyColumn.${column.key}`) }}
      </p>
      <TaskKanbanCard
        v-for="task in visibleTasks"
        :key="task.id"
        :task="task"
        :agent-labels="agentLabels"
        :agent-avatars="agentAvatars"
        :child-progress="childProgress.get(task.id) ?? null"
        :emphasize-reviewer="column.key === 'review'"
        @open="emit('open', $event)"
        @open-agent="emit('open-agent', $event)"
      />
      <button
        v-if="hasMore"
        type="button"
        class="task-kanban-column__more"
        data-testid="column-load-more"
        @click="loadMore"
      >
        {{ t('taskBoard.loadMore', { count: tasks.length - visibleTasks.length }) }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.task-kanban-column {
  display: flex;
  flex-direction: column;
  min-width: 0;
  /* 列本身不限高：高度由看板容器给，列内 body 自己滚 */
  min-height: 0;
  flex: 1 1 0;
  border-right: 1px solid color-mix(in srgb, var(--panel-border) 76%, transparent);
  background: transparent;
  overflow: hidden;
}

.task-kanban-column:last-child {
  border-right: none;
}

.task-kanban-column__head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px 7px;
  border-bottom: 1px solid color-mix(in srgb, var(--panel-border) 55%, transparent);
  background: color-mix(in srgb, var(--surface-panel) 94%, transparent);
  backdrop-filter: blur(2px);
}

.task-kanban-column__title {
  margin: 0;
  color: var(--text-strong);
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.task-kanban-column__count {
  display: inline-flex;
  align-items: center;
  min-width: 20px;
  min-height: 18px;
  padding: 0 6px;
  justify-content: center;
  border-radius: 999px;
  background: var(--surface-pill);
  color: var(--text-secondary);
  font-size: 0.7rem;
  font-variant-numeric: tabular-nums;
}

.task-kanban-column__body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.task-kanban-column__empty {
  margin: 4px 0;
  padding: 14px 8px;
  border: 1px dashed color-mix(in srgb, var(--panel-border) 70%, transparent);
  border-radius: 8px;
  color: var(--muted);
  font-size: 0.72rem;
  text-align: center;
}

.task-kanban-column__more {
  margin: 2px 0;
  padding: 6px 8px;
  border: 1px dashed color-mix(in srgb, var(--panel-border-strong) 62%, transparent);
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.72rem;
  cursor: pointer;
  transition: border-color 140ms ease, color 140ms ease;
}

.task-kanban-column__more:hover,
.task-kanban-column__more:focus-visible {
  border-color: var(--room-card-border-active);
  color: var(--text-strong);
  outline: none;
}
</style>
