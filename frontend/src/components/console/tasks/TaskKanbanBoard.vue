<script setup lang="ts">
/**
 * #558 T7：看板主体（横向滚动容器 + 列编排）。
 *
 * 列宽策略（step1 §4.3）：每列 `min-width: 268px`，宽屏下 `flex: 1` 均分铺满；
 * 空间不足（窄屏或开启第 5 列）时容器出现**横向滚动条**，而不是把列压窄挤变形。
 * 高度由父容器给（`height: 100%` + `min-height: 0`），每列内部各自纵向滚动。
 */
import { useI18n } from 'vue-i18n';
import type { AgentTask } from '../../../types';
import type { ChildProgress, TaskBoardColumn, TaskBoardColumnKey } from '../../../utils/taskBoard';
import TaskKanbanColumn from './TaskKanbanColumn.vue';

withDefaults(defineProps<{
  columns: Array<{ column: TaskBoardColumn; tasks: AgentTask[] }>;
  agentLabels: Record<number, string>;
  agentAvatars?: Record<number, string>;
  childProgress: Map<number, ChildProgress>;
  /** 单列保底可读宽度。 */
  columnMinWidth?: number;
  /** 各列的服务端全量计数（缺省回退各列已加载 tasks.length）。 */
  columnCounts?: Partial<Record<TaskBoardColumnKey, number>>;
}>(), {
  agentAvatars: () => ({}),
  columnMinWidth: 248,
  columnCounts: undefined,
});

const emit = defineEmits<{
  open: [task: AgentTask];
  'open-agent': [agentId: number];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="task-kanban-board" data-testid="kanban-board">
    <div class="task-kanban-board__track">
      <TaskKanbanColumn
        v-for="item in columns"
        :key="item.column.key"
        class="task-kanban-board__column"
        :style="{ minWidth: `${columnMinWidth}px` }"
        :column="item.column"
        :tasks="item.tasks"
        :agent-labels="agentLabels"
        :agent-avatars="agentAvatars"
        :child-progress="childProgress"
        :total-count="columnCounts?.[item.column.key] ?? null"
        @open="emit('open', $event)"
        @open-agent="emit('open-agent', $event)"
      />
      <p v-if="columns.length === 0" class="task-kanban-board__empty">
        {{ t('taskBoard.emptyBoard') }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.task-kanban-board {
  flex: 1;
  min-width: 0;
  min-height: 0;
  /* 横向滚动只发生在这里：列自身不收缩，空间不够就出滚动条 */
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior: contain;
}

.task-kanban-board::-webkit-scrollbar {
  height: 7px;
}

.task-kanban-board::-webkit-scrollbar-track {
  background: var(--scrollbar-track);
  border-radius: 999px;
}

.task-kanban-board::-webkit-scrollbar-thumb {
  min-width: 48px;
  border-radius: 999px;
  background: var(--scrollbar-thumb);
}

.task-kanban-board::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-thumb-hover);
}

.task-kanban-board__track {
  display: flex;
  align-items: stretch;
  gap: 0;
  height: 100%;
  min-height: 0;
  padding: 0;
}

.task-kanban-board__column {
  /* flex: 1 均分；min-width 由 props 给（268px），所以空间不足时整体横向滚动 */
  flex: 1 1 0;
  min-height: 0;
}

.task-kanban-board__empty {
  margin: auto;
  color: var(--muted);
  font-size: 0.8rem;
}
</style>
