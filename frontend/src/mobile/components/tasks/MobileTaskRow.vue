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
/**
 * #744：暂停（ON_HOLD）时在状态环旁加一个独立的暂停图标 —— 与 PC 看板卡片
 * `card-paused-icon` 同一语义（两条圆角竖条），因为两种终端的 `TaskStatusRing` 对
 * `paused` 都画普通分段圆环，光看环分不出「暂停」。
 */
const isPaused = computed(() => props.task.status === 'ON_HOLD');
/**
 * #747：等待依赖（PENDING）时加沙漏图标 —— 与 PC 看板 `card-pending-icon` 同一语义
 * （`PENDING` 在手机端环上与 `TODO` 共用「待开始」分段环，光看环分不出「在等依赖」）。
 * 与 `ON_HOLD` 的暂停图标互斥：行内最多只出现一个（按 `task.status` 二选一）。
 */
const isPending = computed(() => props.task.status === 'PENDING');
</script>

<template>
  <button type="button" class="mx-task-row" @click="emit('open')">
    <span class="mx-task-row__title">{{ task.title }}</span>
    <span class="mx-task-row__footer">
      <span class="mx-task-row__meta">
        <span class="mx-task-row__id">#{{ task.id }}</span>
        <span class="mx-task-row__tag" :data-priority="task.priority">{{ priorityLabel }}</span>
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

        <span
          v-if="isPending"
          class="mx-task-row__pending-icon"
          role="img"
          :title="t('agent.taskStatus.PENDING')"
          :aria-label="t('agent.taskStatus.PENDING')"
          data-testid="row-pending-icon"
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
          v-if="isPaused"
          class="mx-task-row__paused-icon"
          role="img"
          :title="t('agent.taskStatus.ON_HOLD')"
          :aria-label="t('agent.taskStatus.ON_HOLD')"
          data-testid="row-paused-icon"
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M5.5 3.5v9M10.5 3.5v9"
              stroke="currentColor"
              stroke-width="2.1"
              stroke-linecap="round"
            />
          </svg>
        </span>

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

/*
 * 优先级 tag 的配色（#671）。
 *
 * 之前是 `background: var(--surface-chip)` + `color: var(--text-secondary)`：深色主题下
 * `--surface-chip = --border-strong = #315a7e`（蓝底）+ `#8095ac` 亮字，对比只有 2.35:1，
 * 且三档优先级长得一模一样。
 *
 * 现在照 PC 看板 `.task-kanban-card__priority` 的**同一套语义**取值：HIGH = danger 红、
 * NORMAL = success 绿、LOW = 中性灰；底色一律是「语义色 10% 叠在 --surface-pill 上」。
 * 语义色用 tokens.css 的原名（`--state-danger` / `--state-success`），不依赖别名层
 * （PC 的 `--danger` 就是 `var(--state-danger)`，见 theme/legacy-aliases.css）。
 * 未知值（类型只有三档，防御性）落回中性灰，不会再回到蓝底。
 */
.mx-task-row__tag {
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--text-secondary) 7%, var(--surface-pill) 93%);
  color: var(--text-secondary);
  font-size: 0.66rem;
  white-space: nowrap;
}

.mx-task-row__tag[data-priority='HIGH'] {
  background: color-mix(in srgb, var(--state-danger) 10%, var(--surface-pill) 90%);
  color: var(--state-danger);
}

.mx-task-row__tag[data-priority='NORMAL'] {
  background: color-mix(in srgb, var(--state-success) 10%, var(--surface-pill) 90%);
  color: var(--state-success);
}

/*
 * 浅色主题：上面的 10% 混色底本身是浅的，danger / success 原色在上面只有 3.24 / 2.81:1
 * （PC 看板浅色同值）。手机端 tag 是 0.66rem 小字，低于 WCAG AA 的 4.5:1 ⇒ 把文字
 * 往 `--text-primary` 压一档（60% 语义色 + 40% text-primary），实测 5.40 / 4.68:1，
 * 色相仍是红 / 绿。深色主题不动（本来就 4.75 / 6.37:1）。
 */
:root[data-theme='light'] .mx-task-row__tag[data-priority='HIGH'] {
  color: color-mix(in srgb, var(--state-danger) 60%, var(--text-primary) 40%);
}

:root[data-theme='light'] .mx-task-row__tag[data-priority='NORMAL'] {
  color: color-mix(in srgb, var(--state-success) 60%, var(--text-primary) 40%);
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

/*
 * #744：暂停图标（与 PC 看板 card-paused-icon 同形：16 viewBox 两条圆角竖条，页面 18px）。
 * 18px 夹在头像 21px 与状态环 24px 之间，落在同一个 24px 高的 icons 行内、由 flex 居中，
 * 不会重叠或溢出。颜色用 warning 语义色 + 22% text-primary 压深一档：
 * 深色主题 #d2a55f → 混后 #d3b27e（对 --surface-page 约 9:1）；
 * 浅色主题 #e19812 白底只有 2.4:1，混后 #b7821d 约 3.4:1（图形对象 ≥3:1 的可读线）。
 */
.mx-task-row__paused-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  color: color-mix(in srgb, var(--state-warning) 78%, var(--text-primary) 22%);
}

.mx-task-row__paused-icon svg {
  display: block;
  width: 100%;
  height: 100%;
}

/*
 * #747：等待依赖（PENDING）沙漏图标。与 PC 看板 `card-pending-icon` 同形
 * （16 viewBox：上下两条横档 + 两段漏斗，stroke-width 1.4），尺寸 / 位置 / 配色
 * 与上面 #744 的暂停图标同规格（18px、`flex: 0 0 auto`、同一个 warning 混色）。
 * 两种状态互斥（按 `task.status` 二选一），因此图标区宽度不变，不会顶动头像与状态环。
 */
.mx-task-row__pending-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  color: color-mix(in srgb, var(--state-warning) 78%, var(--text-primary) 22%);
}

.mx-task-row__pending-icon svg {
  display: block;
  width: 100%;
  height: 100%;
}
</style>
