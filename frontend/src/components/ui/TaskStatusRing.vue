<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentTaskStatus } from '../../types';
import {
  LEGACY_RUNNING_DASH,
  LEGACY_TODO_DASH,
  RING_RADIUS,
  taskStatusRingModel,
} from './taskStatusRing';

/**
 * 任务**状态指示环**（#624：从 `MobileTaskRow.vue` 抽出来的独立组件，手机端与 PC 看板共用）。
 *
 * Operator 2026-12-18 01:44：「把手机版本中，任务列表的圆形进度条，也放到 PC 版上吧，
 * 取代原来的文字标签。另外这个组件是一个单独的 vue 组件吗？如果不是的话拆分成一个单独的
 * vue 组件」——所以这里是**一份**实现，两端不再各画一套。
 *
 * 视觉语义（沿用 #508 / #581，#643 改两处口径，未改配色）：
 * - `done` 绿勾 / `cancelled` 灰叉 / `paused` 暂停条；
 * - `review`（待验收·验收中，#643）**也按段数画**：段数 = 节点总数（含创建节点），
 *   已完成段实色、未完成段淡色；拿不到段数时回退原来的橙色整环；
 * - `todo`（待开始·等待依赖）分段圆环：**段数 = 节点总数（含创建节点）**；
 * - `running`（进行中）进度弧：**弧长 = 已完成阶段数 / 总阶段数**；
 * - 拿不到 `stage_total`（老后端 / 缺链）时回退旧样式（虚线圆 / 70% 弧 / 橙色整环），不画空环。
 *
 * 无障碍：状态含义不靠图形**单独**承载 —— 根节点 `role="img"` + `aria-label`/`title`
 * 都取 `agent.taskStatus.<status>` 的真实文案（8 个状态各有自己的文案，同一图形不等于
 * 状态被抹平）。文字标签被取代后，读屏与 hover 拿到的仍是原来的状态文字。
 */
const props = withDefaults(defineProps<{
  /** 任务状态（决定图形与颜色）。 */
  status: AgentTaskStatus;
  /** 节点总数（`task.stage_total`）；缺省/0 ⇒ 不知道，走回退样式。 */
  stageTotal?: number | null;
  /** 已完成阶段数（`task.stage_done`）。 */
  stageDone?: number | null;
  /** 读屏/悬停文案；缺省取 `agent.taskStatus.<status>`。 */
  label?: string;
  /** 直径（px）。手机行 20、PC 看板卡片 16。 */
  size?: number;
}>(), {
  stageTotal: null,
  stageDone: null,
  label: '',
  size: 20,
});

const { t } = useI18n();

const model = computed(() => taskStatusRingModel(props.status, props.stageTotal, props.stageDone));
/** 状态文案：状态含义的唯一承载（文字标签被取代后靠它保留）。 */
const statusLabel = computed(() => props.label || t(`agent.taskStatus.${props.status}`));
</script>

<template>
  <span
    class="task-status-ring"
    :class="`task-status-ring--${model.tone}`"
    role="img"
    :aria-label="statusLabel"
    :title="statusLabel"
    :style="{ width: `${size}px`, height: `${size}px` }"
  >
    <!-- 已完成：绿勾 -->
    <svg v-if="model.tone === 'done'" viewBox="0 0 24 24" aria-hidden="true">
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
    <svg v-else-if="model.tone === 'cancelled'" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="1.6" />
      <path
        d="M8.8 8.8l6.4 6.4M15.2 8.8l-6.4 6.4"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
      />
    </svg>

    <!-- 待开始 / 等待依赖：分段圆环（#581：段数 = 节点总数；#643 起含创建节点；已完成段深绿）；拿不到节点数时退回虚线圆 -->
    <svg v-else-if="model.tone === 'todo'" viewBox="0 0 24 24" aria-hidden="true">
      <circle
        cx="12"
        cy="12"
        :r="RING_RADIUS"
        fill="none"
        stroke="currentColor"
        stroke-width="2.8"
        :stroke-dasharray="model.todoDash ?? LEGACY_TODO_DASH"
        :stroke-dashoffset="model.todoDash ? model.segmentDashOffset : 0"
        transform="rotate(-90 12 12)"
      />
      <circle
        v-if="model.todoDoneDash"
        cx="12"
        cy="12"
        :r="RING_RADIUS"
        fill="none"
        stroke="#16a34a"
        stroke-width="2.8"
        :stroke-dasharray="model.todoDoneDash"
        :stroke-dashoffset="model.segmentDashOffset"
        transform="rotate(-90 12 12)"
      />
    </svg>

    <!-- 待验收 / 验收中：按段数画（已完成段深绿、进行中段浅绿、未开始段浅灰） -->
    <svg v-else-if="model.tone === 'review'" viewBox="0 0 24 24" aria-hidden="true">
      <template v-if="model.reviewDash">
        <circle
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="var(--text-tertiary)"
          stroke-width="2.8"
          :stroke-dasharray="model.reviewDash"
          transform="rotate(-90 12 12)"
          opacity="0.32"
        />
        <circle
          v-if="model.runningActiveDash"
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="#4ade80"
          stroke-width="2.8"
          :stroke-dasharray="model.runningActiveDash"
          transform="rotate(-90 12 12)"
        />
        <circle
          v-if="model.reviewDoneDash"
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="#16a34a"
          stroke-width="2.8"
          :stroke-dasharray="model.reviewDoneDash"
          transform="rotate(-90 12 12)"
        />
      </template>
      <template v-else>
        <circle cx="12" cy="12" r="9.6" fill="none" stroke="currentColor" stroke-width="2.4" opacity="0.22" />
        <circle cx="12" cy="12" r="9.6" fill="none" stroke="currentColor" stroke-width="2.4" />
      </template>
    </svg>

    <!-- 暂停：竖暂停条 -->
    <svg v-else-if="model.tone === 'paused'" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="1.6" />
      <path
        d="M10 8.4v7.2M14 8.4v7.2"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
      />
    </svg>

    <!-- 进行中：分段进度环（总段数 = 步骤数；已完成段深绿，进行中段浅绿，未开始段浅灰） -->
    <svg v-else viewBox="0 0 24 24" aria-hidden="true">
      <template v-if="model.runningTrackDash">
        <circle
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="var(--text-tertiary)"
          stroke-width="2.8"
          :stroke-dasharray="model.runningTrackDash"
          transform="rotate(-90 12 12)"
          opacity="0.32"
        />
        <circle
          v-if="model.runningActiveDash"
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="#4ade80"
          stroke-width="2.8"
          :stroke-dasharray="model.runningActiveDash"
          transform="rotate(-90 12 12)"
        />
        <circle
          v-if="model.runningDoneDash"
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="#16a34a"
          stroke-width="2.8"
          :stroke-dasharray="model.runningDoneDash"
          transform="rotate(-90 12 12)"
        />
      </template>
      <template v-else>
        <circle cx="12" cy="12" r="9.6" fill="none" stroke="currentColor" stroke-width="2.4" opacity="0.22" />
        <circle
          cx="12"
          cy="12"
          :r="RING_RADIUS"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          :stroke-dasharray="LEGACY_RUNNING_DASH"
          stroke-linecap="round"
          transform="rotate(-90 12 12)"
        />
      </template>
    </svg>
  </span>
</template>

<style scoped>
.task-status-ring {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  vertical-align: middle;
  /* 直径由 `size` prop 内联下发（默认 20px）。不用 CSS 变量：手机端的样式变量守卫
     （#512 reused-pc-styles）只认 CSS 里声明的自定义属性，内联下发的变量会被判成
     「手机端没定义」。 */
  width: 20px;
  height: 20px;
  color: var(--text-tertiary);
}

.task-status-ring svg {
  display: block;
  width: 100%;
  height: 100%;
}

/* 状态色只用既有 token：在跑=info、验收=info（已完成段绿+进行中段蓝）、完成=success、取消=tertiary、暂停=warning */
.task-status-ring--running {
  color: var(--state-info);
}

.task-status-ring--review {
  color: var(--state-info);
}

.task-status-ring--paused {
  color: var(--state-warning);
}

.task-status-ring--done {
  color: var(--state-success);
}

.task-status-ring--cancelled {
  color: var(--text-tertiary);
}

.task-status-ring--todo {
  color: var(--text-tertiary);
}
</style>
