<script setup lang="ts">
/**
 * #558 T7：看板卡片。
 *
 * 视觉语言整体沿用 `AgentTaskCard.vue` 的 token 与徽标配色（step3 §3.3「复用说明」），
 * 只按看板列宽重排：标题 2 行截断 + 右上优先级、元信息行（#id / 处理人 / 验收人）、
 * 父子角标（主任务 `子任务 2/3`，子任务 `父 #120`）。
 *
 * 状态徽标（#624）：原来是文字标签，现改成**手机端同款圆形状态进度环**（`TaskStatusRing`，
 * 一个独立组件，两端共用）。状态文字不丢：仍在该环的 `aria-label`/`title` 上
 * （`agent.taskStatus.<status>`），读屏与 hover 拿到的还是原来的状态名。
 *
 * 拖拽：`draggable` 只写 `dataTransfer`，**不在这里发请求**——落点（T6 侧边栏）
 * 负责 emit，容器组件负责调 API（分层：卡片只做展示 + 交互表达）。
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentAvatarUrl } from '../../../avatar';
import type { AgentTask } from '../../../types';
import type { ChildProgress } from '../../../utils/taskBoard';
import TaskStatusRing from '../../ui/TaskStatusRing.vue';

const props = withDefaults(defineProps<{
  task: AgentTask;
  /** agent_id → 显示名（容器统一查 store，卡片不碰 store）。 */
  agentLabels: Record<number, string>;
  /** agent_id → 头像 URL（容器统一查 store；缺省时回退到按显示名计算）。 */
  agentAvatars?: Record<number, string>;
  /** 主任务的子任务进度（没有子任务时传 null/undefined，不显示角标）。 */
  childProgress?: ChildProgress | null;
  /** 「验收中」列突出当前处理人。 */
  emphasizeReviewer?: boolean;
}>(), {
  agentAvatars: () => ({}),
  childProgress: null,
  emphasizeReviewer: false,
});

const emit = defineEmits<{
  open: [task: AgentTask];
  /** 点头像：打开该 Agent 的活动弹窗（容器负责弹窗，卡片只 emit）。 */
  'open-agent': [agentId: number];
}>();

const { t } = useI18n();

/** 当前处理人：优先 current_owner_id，未指派当前持棒人时回退到 assignee_id。 */
const handlerId = computed(() => props.task.current_owner_id ?? props.task.assignee_id);

const isDone = computed(() => props.task.status === 'DONE');
const isCancelled = computed(() => props.task.status === 'CANCELLED');
const isPending = computed(() => props.task.status === 'PENDING');
const isPaused = computed(() => props.task.status === 'ON_HOLD');
/** ON_HOLD 时把暂停图标与进度环拆开展示：进度环按进行中口径画出当前阶段进度。 */
const progressRingStatus = computed(() => (
  props.task.status === 'ON_HOLD' ? 'IN_PROGRESS' : props.task.status
));
const handlerLabel = computed(() => props.agentLabels[handlerId.value] ?? `#${handlerId.value}`);
const handlerAvatarUrl = computed(
  () => props.agentAvatars[handlerId.value] ?? getAgentAvatarUrl(handlerLabel.value),
);

/** 父任务卡片上的「子任务 done/total」角标；已取消子任务不进分母（口径见 taskBoard.ts）。 */
const childBadge = computed(() => {
  const progress = props.childProgress;
  if (!progress || progress.total <= 0) {
    return '';
  }
  return t('taskBoard.card.childProgress', { done: progress.done, total: progress.total });
});

function handleOpen(): void {
  emit('open', props.task);
}

function handleOpenAgent(): void {
  emit('open-agent', handlerId.value);
}

function handleDragStart(event: DragEvent): void {
  if (!event.dataTransfer) {
    return;
  }
  // 落点（T6 目录树）按 text/plain 里的任务 id 归类，见接口冻结清单 §6。
  event.dataTransfer.setData('text/plain', String(props.task.id));
  event.dataTransfer.effectAllowed = 'move';
}
</script>

<template>
  <article
    class="task-kanban-card"
    :class="{ 'is-cancelled': isCancelled, 'is-done': isDone }"
    :data-task-id="task.id"
    :data-status="task.status"
    role="button"
    tabindex="0"
    draggable="true"
    :title="task.title"
    @click="handleOpen"
    @keydown.enter.prevent="handleOpen"
    @keydown.space.prevent="handleOpen"
    @dragstart="handleDragStart"
  >
    <div class="task-kanban-card__head">
      <div class="task-kanban-card__id-group">
        <span class="task-kanban-card__id">#{{ task.id }}</span>
        <span
          class="task-kanban-card__handler"
          :class="{ 'is-emphasized': emphasizeReviewer }"
          data-testid="card-handler"
        >
          <span
            class="task-kanban-card__avatar-wrap avatar-lift"
            role="button"
            tabindex="0"
            :title="t('common.viewAgentStatus', { name: handlerLabel })"
            :aria-label="t('common.viewAgentStatus', { name: handlerLabel })"
            data-testid="card-handler-avatar-btn"
            @click.stop="handleOpenAgent"
            @keydown.enter.stop.prevent="handleOpenAgent"
          >
            <img
              class="task-kanban-card__avatar"
              :src="handlerAvatarUrl"
              :alt="handlerLabel"
              draggable="false"
              data-testid="card-handler-avatar"
            />
          </span>
          <span class="task-kanban-card__handler-name">{{ handlerLabel }}</span>
        </span>
      </div>
      <div class="task-kanban-card__badges">
        <span
          v-if="isPending"
          class="task-kanban-card__pending-icon"
          role="img"
          :title="t('agent.taskStatus.PENDING')"
          :aria-label="t('agent.taskStatus.PENDING')"
          data-testid="card-pending-icon"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M4.2 2.5h7.6M4.2 13.5h7.6M5.2 2.5v2.3L8 8l2.8-3.2V2.5M5.2 13.5v-2.3L8 8l2.8 3.2v2.3"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <span
          v-else-if="isPaused"
          class="task-kanban-card__paused-icon"
          role="img"
          :title="t('agent.taskStatus.ON_HOLD')"
          :aria-label="t('agent.taskStatus.ON_HOLD')"
          data-testid="card-paused-icon"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="1.6" />
            <rect x="9" y="8" width="2.2" height="8" rx="0.8" fill="currentColor" />
            <rect x="12.8" y="8" width="2.2" height="8" rx="0.8" fill="currentColor" />
          </svg>
        </span>
        <TaskStatusRing
          :status="progressRingStatus"
          :label="t(`agent.taskStatus.${task.status}`)"
          :stage-total="task.stage_total"
          :stage-done="task.stage_done"
          :size="16"
          data-testid="card-status-ring"
        />
        <span class="task-kanban-card__priority" :data-priority="task.priority">
          {{ t(`taskBoard.priority.${task.priority}`) }}
        </span>
      </div>
    </div>

    <h5 class="task-kanban-card__title" :class="{ 'is-cancelled': isCancelled }">
      {{ task.title || t('common.unknown') }}
    </h5>

    <div v-if="childBadge || task.parent_id !== null" class="task-kanban-card__foot">
      <span v-if="childBadge" class="task-kanban-card__relation" data-testid="card-child-progress">
        {{ childBadge }}
      </span>
      <span
        v-else-if="task.parent_id !== null"
        class="task-kanban-card__relation"
        data-testid="card-parent-ref"
      >{{ t('taskBoard.card.parentTask', { id: task.parent_id }) }}</span>
    </div>
  </article>
</template>

<style scoped>
.task-kanban-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 82%, white 18%);
  border-radius: 8px;
  background: var(--surface-panel-muted);
  cursor: grab;
  transition:
    border-color 160ms ease,
    background 160ms ease,
    box-shadow 160ms ease;
}

.task-kanban-card:hover,
.task-kanban-card:focus-visible {
  border-color: var(--room-card-border-active);
  background: var(--interactive-selected);
  outline: none;
}

.task-kanban-card:active {
  cursor: grabbing;
}

.task-kanban-card.is-cancelled {
  opacity: 0.82;
}

.task-kanban-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.task-kanban-card__id-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
}

.task-kanban-card__badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}

.task-kanban-card__pending-icon,
.task-kanban-card__paused-icon {
  width: 15px;
  height: 15px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--warning-text, #d97706);
  flex: 0 0 auto;
}

.task-kanban-card__paused-icon {
  width: 16px;
  height: 16px;
  color: var(--status-warning, #f59e0b);
}

.task-kanban-card__pending-icon svg,
.task-kanban-card__paused-icon svg {
  width: 100%;
  height: 100%;
  display: block;
}

.task-kanban-card__title {
  margin: 0;
  min-width: 0;
  color: var(--text-strong);
  font-size: 0.8rem;
  line-height: 1.35;
  font-weight: 600;
  /* 最多 2 行截断：`-webkit-line-clamp` 在不支持的环境退化成单行 ellipsis，不会破坏布局 */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.task-kanban-card__title.is-cancelled {
  text-decoration: line-through;
  text-decoration-thickness: 1.5px;
  text-decoration-color: color-mix(in srgb, var(--text-secondary) 82%, transparent);
  color: var(--text-secondary);
}

.task-kanban-card__priority {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  min-height: 16px;
  padding: 0 5px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
  border-radius: 5px;
  background: var(--surface-pill);
  color: var(--text-secondary);
  font-size: 0.64rem;
  font-weight: 600;
  white-space: nowrap;
}

.task-kanban-card__priority[data-priority='HIGH'] {
  border-color: color-mix(in srgb, var(--danger) 26%, var(--panel-border) 74%);
  background: color-mix(in srgb, var(--danger) 10%, var(--surface-pill) 90%);
  color: var(--danger);
}

.task-kanban-card__priority[data-priority='NORMAL'] {
  border-color: color-mix(in srgb, var(--good) 24%, var(--panel-border) 76%);
  background: color-mix(in srgb, var(--good) 10%, var(--surface-pill) 90%);
  color: var(--good);
}

.task-kanban-card__priority[data-priority='LOW'] {
  border-color: color-mix(in srgb, var(--text-secondary) 18%, var(--panel-border) 82%);
  background: color-mix(in srgb, var(--text-secondary) 7%, var(--surface-pill) 93%);
  color: var(--text-secondary);
}

.task-kanban-card__id {
  flex: 0 0 auto;
  font-size: 0.68rem;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.task-kanban-card__handler {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: var(--text-secondary);
  font-size: 0.7rem;
  line-height: 1.25;
}

.task-kanban-card__handler.is-emphasized {
  color: var(--warn);
  font-weight: 600;
}

.task-kanban-card__avatar-wrap {
  display: inline-flex;
  flex: 0 0 auto;
  border-radius: 999px;
  line-height: 0;
}

.task-kanban-card__avatar {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  object-fit: cover;
}

.task-kanban-card__handler-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-kanban-card__foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.task-kanban-card__relation {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: 0.67rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.task-kanban-card__relation {
  color: var(--muted);
  font-size: 0.68rem;
  white-space: nowrap;
}
</style>
