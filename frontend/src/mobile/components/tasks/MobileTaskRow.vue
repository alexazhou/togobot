<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentTask } from '../../../types';
import { formatRoomListTime } from '../../../utils';
import TaskStatusRing from '../../../components/ui/TaskStatusRing.vue';

/**
 * 任务列表行（#502 起，本单 #508 按参考图补元素）。
 *
 * 一行三段：左侧「标题 + `#编号 · 标签` + 时间」，右侧「执行人头像 + 状态指示」。
 * - `#编号` 与标签都取**任务自身数据**：编号 = `task.id`，标签 = `task.priority`
 *   （库里没有标签/分类字段，拿优先级当标签是唯一可指认的真实字段，不编造）。
 * - 头像规则与 PC 一致：`getAgentAvatarUrl(agent.name)`，名字放在 `alt`/`title` 里，
 *   所以「只给头像不给文字」不会丢可访问信息。
 * - 状态指示是独立组件 `TaskStatusRing`（#624 从本文件抽出：手机端与 PC 看板卡片共用一份
 *   实现）；图形与颜色只由 `status` / `stage_total` / `stage_done` 决定，不做装饰。
 *
 * 视觉沿用 #492 定下的「通栏行 + 1px 分割线 + 无外层卡片」；整行是一个只读按钮。
 */
const props = defineProps<{
  task: AgentTask;
  /** 负责人展示名（空串则不渲染头像）。 */
  owner: string;
  /** 负责人头像地址（取不到则空串，不渲染）。 */
  avatarUrl: string;
}>();

const emit = defineEmits<{ open: [] }>();

const { t } = useI18n();

const priorityLabel = computed(() => t(`agent.taskPriority.${props.task.priority}`));
const timeLabel = computed(() => formatRoomListTime(props.task.updated_at ?? props.task.created_at));
</script>

<template>
  <button type="button" class="mx-task-row" @click="emit('open')">
    <span class="mx-task-row__title">{{ task.title }}</span>
    <span class="mx-task-row__footer">
      <span class="mx-task-row__meta">
        <span class="mx-task-row__id">#{{ task.id }}</span>
        <span class="mx-task-row__tag">{{ priorityLabel }}</span>
        <span class="mx-task-row__time">{{ timeLabel }}</span>
      </span>

      <span class="mx-task-row__icons">
        <img
          v-if="avatarUrl"
          class="mx-task-row__avatar"
          :src="avatarUrl"
          :alt="owner"
          :title="owner"
          loading="lazy"
        >

        <TaskStatusRing
          :status="task.status"
          :stage-total="task.stage_total"
          :stage-done="task.stage_done"
          :size="24"
        />
      </span>
    </span>
  </button>
</template>

<style scoped>
.mx-task-row {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
  width: 100%;
  padding: 12px 16px;
  border: 0;
  border-bottom: 1px solid var(--mx-row-divider);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  -webkit-tap-highlight-color: transparent;
}

.mx-task-row:active {
  background: var(--surface-panel-muted);
}

.mx-task-row__title {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-primary);
  font-size: 0.94rem;
  font-weight: 600;
  line-height: 1.35;
  /* 允许两行标题，占满整行宽度 */
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.mx-task-row__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

.mx-task-row__meta {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.mx-task-row__id {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.74rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.mx-task-row__tag {
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: 7px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 0.66rem;
  white-space: nowrap;
}

.mx-task-row__time {
  flex: 0 0 auto;
  white-space: nowrap;
}

.mx-task-row__icons {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  height: 24px;
  gap: 8px;
  line-height: 0;
}

.mx-task-row__avatar {
  display: block;
  flex: 0 0 auto;
  width: 21px;
  height: 21px;
  box-sizing: border-box;
  padding: 0;
  border-radius: 50%;
  background: var(--surface-panel-muted);
  object-fit: contain;
  object-position: center center;
}
</style>
