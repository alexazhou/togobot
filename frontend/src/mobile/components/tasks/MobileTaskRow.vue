<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentTask } from '../../../types';
import { formatRoomListTime } from '../../../utils';
import { taskStatusTone } from './taskView';

/**
 * 任务列表行（#502 起，本单 #508 按参考图补元素）。
 *
 * 一行三段：左侧「标题 + `#编号 · 标签` + 时间」，右侧「执行人头像 + 状态指示」。
 * - `#编号` 与标签都取**任务自身数据**：编号 = `task.id`，标签 = `task.priority`
 *   （库里没有标签/分类字段，拿优先级当标签是唯一可指认的真实字段，不编造）。
 * - 头像规则与 PC 一致：`getAgentAvatarUrl(agent.name)`，名字放在 `alt`/`title` 里，
 *   所以「只给头像不给文字」不会丢可访问信息。
 * - 状态指示与 `status` 一一对应（`taskStatusTone`），颜色只表达状态，不做装饰。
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
const statusLabel = computed(() => t(`agent.taskStatus.${props.task.status}`));
const timeLabel = computed(() => formatRoomListTime(props.task.updated_at ?? props.task.created_at));
const tone = computed(() => taskStatusTone(props.task.status));

/* ------------------------------------------------------------------------- *
 * #581：指示器圆环的「分段数 = 节点数」「百分比 = 已完成阶段占比」
 *
 * 数据来自列表接口补的只读派生字段 `stage_total` / `stage_done`（节点链条数 /
 * 其中 `APPROVED` 的条数，**不含「创建」节点**——创建是工作流图里合成的节点，
 * 不在 `agent_task_stages` 里，Operator 也明说创建节点不算）。
 *
 * 拿不到（老后端 / 该任务缺链 ⇒ `stage_total` 缺省或 0）时**回退旧样式**：
 * 未开始仍是「3.4 3.2」的虚线圆、进行中仍是 70% 弧。不能把「不知道节点数」
 * 当成「0 段」——那会画出一个空环，比旧样式更糟。
 * ------------------------------------------------------------------------- */
const RING_RADIUS = 9.6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** 分段之间沿圆周留的缝（长度，含两端 round 线帽消耗 ≈ 1.7）。 */
const SEGMENT_GAP = 3.4;
/** 20px 图标上最多画到 8 段：再多就分不出段数，宁可回退旧虚线圆。 */
const MAX_SEGMENTS = 8;

/** 节点总数；缺省 / 非正数 ⇒ null（= 不知道，走旧样式）。 */
const stageTotal = computed<number | null>(() => {
  const total = props.task.stage_total;
  return typeof total === 'number' && Number.isFinite(total) && total > 0
    ? Math.floor(total)
    : null;
});

/** 已完成阶段数，夹在 [0, 总数] 里——脏数据（done > total）不能画出 >100% 的弧。 */
const stageDone = computed(() => {
  const total = stageTotal.value;
  const done = props.task.stage_done;
  if (total === null || typeof done !== 'number' || !Number.isFinite(done)) {
    return 0;
  }
  return Math.min(Math.max(Math.floor(done), 0), total);
});

/**
 * 未开始（tone=todo）的分段圆环 `stroke-dasharray`。
 * - `null` ⇒ 用旧虚线圆（不知道节点数 / 段数超过上限 / 段长不够画）；
 * - 1 段 ⇒ 整环（没有缝，一段就是完整一圈）；
 * - N 段 ⇒ 等分圆周，每段前后留 `SEGMENT_GAP`，`dasharray` 两个数会自动重复 N 次。
 */
const todoRingDash = computed<string | null>(() => {
  const total = stageTotal.value;
  if (total === null || total > MAX_SEGMENTS) {
    return null;
  }
  if (total === 1) {
    return `${RING_CIRCUMFERENCE.toFixed(2)} 0`;
  }
  const segment = (RING_CIRCUMFERENCE - SEGMENT_GAP * total) / total;
  if (segment <= 0.6) {
    return null;
  }
  return `${segment.toFixed(2)} ${SEGMENT_GAP}`;
});

/**
 * 进行中（tone=running）的进度弧 `stroke-dasharray`。
 * - `null` ⇒ 一个弧都不画：0% 只留底环（不能画 0 长度的 dash，round 线帽会画出一个小点）；
 * - `'legacy'` ⇒ 拿不到节点数，回退旧的 70% 弧；
 * - 100% ⇒ 整环。
 */
const runningDash = computed<string | null>(() => {
  const total = stageTotal.value;
  if (total === null) {
    return 'legacy';
  }
  const ratio = stageDone.value / total;
  if (ratio <= 0) {
    return null;
  }
  if (ratio >= 1) {
    return `${RING_CIRCUMFERENCE.toFixed(2)} 0`;
  }
  return `${(RING_CIRCUMFERENCE * ratio).toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`;
});
</script>

<template>
  <button type="button" class="mx-task-row" @click="emit('open')">
    <span class="mx-task-row__main">
      <span class="mx-task-row__title">{{ task.title }}</span>
      <span class="mx-task-row__meta">
        <span class="mx-task-row__id">#{{ task.id }}</span>
        <span class="mx-task-row__tag">{{ priorityLabel }}</span>
        <span class="mx-task-row__time">{{ timeLabel }}</span>
      </span>
    </span>

    <img
      v-if="avatarUrl"
      class="mx-task-row__avatar"
      :src="avatarUrl"
      :alt="owner"
      :title="owner"
      loading="lazy"
    >

    <span
      class="mx-task-row__indicator"
      :class="`mx-task-row__indicator--${tone}`"
      role="img"
      :aria-label="statusLabel"
      :title="statusLabel"
    >
      <!-- 已完成：绿勾 -->
      <svg v-if="tone === 'done'" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10.5" fill="currentColor" />
        <path
          d="m7.6 12.4 3 3 5.8-6"
          fill="none"
          stroke="#fff"
          stroke-width="2.1"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>

      <!-- 已取消：灰叉 -->
      <svg v-else-if="tone === 'cancelled'" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="1.6" />
        <path
          d="M8.8 8.8l6.4 6.4M15.2 8.8l-6.4 6.4"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
        />
      </svg>

      <!-- 待开始 / 等待依赖：分段圆环（#581：段数 = 节点数，不含创建节点）；拿不到节点数时退回虚线圆 -->
      <svg v-else-if="tone === 'todo'" viewBox="0 0 24 24" aria-hidden="true">
        <circle
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          :stroke-dasharray="todoRingDash ?? '3.4 3.2'"
          stroke-linecap="round"
          transform="rotate(-90 12 12)"
        />
      </svg>

      <!-- 暂停：竖暂停条 -->
      <svg v-else-if="tone === 'paused'" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="1.6" />
        <path
          d="M10 8.4v7.2M14 8.4v7.2"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>

      <!-- 进行中：蓝色进度环（#581：弧长 = 已完成阶段数 / 总阶段数，缺口留在起点下方）；
           验收两态：橙色整环 -->
      <svg v-else viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9.6" fill="none" stroke="currentColor" stroke-width="2.4" opacity="0.22" />
        <template v-if="tone === 'running'">
          <!-- 0%：只留底环（不画 0 长度的 dash） -->
          <circle
            v-if="runningDash !== null"
            cx="12"
            cy="12"
            :r="RING_RADIUS"
            fill="none"
            stroke="currentColor"
            stroke-width="2.4"
            :stroke-dasharray="runningDash === 'legacy' ? '42.2 18.1' : runningDash"
            stroke-linecap="round"
            transform="rotate(-90 12 12)"
          />
        </template>
        <circle v-else cx="12" cy="12" r="9.6" fill="none" stroke="currentColor" stroke-width="2.4" />
      </svg>
    </span>
  </button>
</template>

<style scoped>
.mx-task-row {
  display: flex;
  align-items: center;
  gap: 10px;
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

.mx-task-row__main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  /* #515：右侧再让 8px。行内 `gap: 10px` 之外，标题/时间与头像之间原来只有 10px，
     两行标题时第二行会一直顶到头像左边（实测 titleRight 299 / avatar 309），
     在 393 视口下读作「文字和图标挤在一起」；让出 8px 后稳定为 18px。 */
  padding-right: 8px;
}

.mx-task-row__title {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-primary);
  font-size: 0.94rem;
  font-weight: 600;
  line-height: 1.35;
  /* 参考图允许两行标题：单行省略会把「手机端任务页：列表可读可用 + 任务详情」压到看不出主旨 */
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.mx-task-row__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.mx-task-row__id,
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
  margin-left: auto;
  white-space: nowrap;
}

.mx-task-row__avatar {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  box-sizing: border-box;
  padding: 2px 1px 0;
  border-radius: 50%;
  background: var(--surface-panel-muted);
  object-fit: contain;
  object-position: center bottom;
}

.mx-task-row__indicator {
  display: inline-flex;
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  color: var(--text-tertiary);
}

.mx-task-row__indicator svg {
  width: 100%;
  height: 100%;
}

/* 状态色只用既有 token：在跑=info、验收=warning、完成=success、取消=tertiary、暂停=warning */
.mx-task-row__indicator--running {
  color: var(--state-info);
}

.mx-task-row__indicator--review {
  color: var(--state-warning);
}

.mx-task-row__indicator--paused {
  color: var(--state-warning);
}

.mx-task-row__indicator--done {
  color: var(--state-success);
}

.mx-task-row__indicator--cancelled {
  color: var(--text-tertiary);
}

.mx-task-row__indicator--todo {
  color: var(--text-tertiary);
}
</style>
