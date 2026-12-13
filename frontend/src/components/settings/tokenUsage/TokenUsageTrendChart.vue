<script setup lang="ts">
/**
 * 按天趋势图（#481）：纯 HTML/CSS 柱子 + 手写刻度线，**不引任何图表库**。
 *
 * 为什么不用 SVG：柱子只需要「按比例的高度 + 悬浮读数」，用弹性盒子就能做到，
 * 宽度天然自适应、文字不会跟着拉伸变形（`viewBox` 缩放会把轴标签压扁，除非再手算像素）。
 * 后续要加折线/双轴时再换 SVG，届时本组件的 props 契约不变。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { TokenUsageItem } from '../../../api/stats';
import {
  buildScaleTicks,
  formatExactCount,
  formatTokenCount,
  shortDayLabel,
} from '../../../utils/tokenUsage/format';
import { clampTipOffset } from '../../../utils/tokenUsage/tipPlacement';

const props = withDefaults(
  defineProps<{
    items: TokenUsageItem[];
    /** 横轴最多显示几个日期标签；天多时抽稀显示（每 N 天一个），避免文字叠在一起。 */
    maxAxisLabels?: number;
    /** 已被选中的日期（下钻/高亮用），不影响柱子高度。 */
    highlightKey?: string | null;
    /** 是否在鼠标 hover 时也将提示框收进绘图区（手机端卡片空间有限，避免被裁切）。 */
    containTip?: boolean;
  }>(),
  { maxAxisLabels: 8, highlightKey: null, containTip: false },
);

const { t, locale } = useI18n();

const currentLocale = computed(() => (locale.value === 'en' ? 'en' : 'zh-CN'));

const maxValue = computed(() => props.items.reduce((acc, item) => Math.max(acc, item.total_tokens), 0));

/** 自下而上的刻度值（含 0）。 */
const ticks = computed(() => buildScaleTicks(maxValue.value));

/** 由上到下的刻度（渲染顺序 = 从顶到底）。 */
const ticksTopDown = computed(() => [...ticks.value].reverse());

const axisStep = computed(() => {
  const total = props.items.length;
  if (total <= props.maxAxisLabels) {
    return 1;
  }
  return Math.ceil(total / props.maxAxisLabels);
});

/**
 * 抽稀标签的锚点选在**末尾**（最后一天 = 今天），而不是从第一天往后数。
 *
 * 从前往后 step 取模时，最后一天只能靠「破例补一个」显示，于是它常与上一个标签
 * 挨在一起（12-05 / 12-06 挤成一坨）；从后往前数则天然把「今天」放在最右，
 * 间距均匀，也不需要破例。
 */
const labelIndices = computed(() => {
  const total = props.items.length;
  const indices = new Set<number>();
  for (let i = total - 1; i >= 0; i -= axisStep.value) {
    indices.add(i);
  }
  return indices;
});

/**
 * 柱高百分比。非 0 值给 1.5% 的下限，否则「有调用但占比极小」的天会完全看不见，
 * 被误读成「这天没有数据」。
 */
function barHeight(item: TokenUsageItem): string {
  if (maxValue.value <= 0) {
    return '0%';
  }
  const ratio = item.total_tokens / maxValue.value;
  const percent = Math.max(item.total_tokens > 0 ? 1.5 : 0, ratio * 100);
  return `${percent}%`;
}

function exact(value: number): string {
  return formatExactCount(value, currentLocale.value);
}

function compact(value: number): string {
  return formatTokenCount(value, currentLocale.value);
}

/*
 * 触屏读数（#544）：手机没有 hover，`tabindex` + `:focus-visible` 在手指点击时也不触发
 * （`focus-visible` 是给键盘用的）。但手机上的真实病**不是「读不到」** —— 触屏点击会带出
 * sticky `:hover`，读数其实弹出来了，只是**位置越界被卡片裁掉一半、而且点不掉**
 * （BASE 实测 7 列全部上溢 54.9px、第 5 列还右溢 12.4px；再点同一列关不掉）。
 * 所以修的是两件事：①点击语义（点某一列出读数、再点同一列收起、点图表外也收起）；
 * ②位置越界交给 `utils/tokenUsage/tipPlacement.ts` 的夹取把框收进容器。
 *
 * 只接非鼠标指针：鼠标仍走 CSS `:hover`，PC 的读数位置与交互完全不经过这套代码
 * （PC 上一旦改走夹取，就等于改了它的排版 —— 本单只修手机）。
 */

/** 当前被点开的列；`null` = 没有读数（鼠标端始终是 null）。 */
const activeIndex = ref<number | null>(null);
const chartRef = ref<HTMLElement | null>(null);
const plotRef = ref<HTMLElement | null>(null);

/** 提示框与图表边界之间留的空隙（px）。 */
const TIP_GAP_X = 2;
const TIP_GAP_Y = 4;

function closeTip(): void {
  activeIndex.value = null;
}

/**
 * 把某一列的提示框收进绘图区。
 *
 * 提示框是列的绝对定位子元素，列的宽高等于绘图区宽高，所以这里量到的 rect 就是
 * 「相对列」的坐标；位移写回 CSS 变量后由 `transform` 追加，不改变原定位基准。
 * 先归零再量，避免把上一次的修正量算进基准（否则越点越偏）。
 */
function placeTip(colEl: HTMLElement): void {
  const plot = plotRef.value;
  const tip = colEl.querySelector<HTMLElement>('.token-chart__tip');
  if (!plot || !tip) {
    return;
  }
  tip.style.setProperty('--tip-dx', '0px');
  tip.style.setProperty('--tip-dy', '0px');
  const { dx, dy } = clampTipOffset(tip.getBoundingClientRect(), plot.getBoundingClientRect(), TIP_GAP_X, TIP_GAP_Y);
  tip.style.setProperty('--tip-dx', `${dx}px`);
  tip.style.setProperty('--tip-dy', `${dy}px`);
}

function onColPointerUp(event: Event, index: number): void {
  const pointerType = (event as PointerEvent).pointerType;
  if (pointerType === 'mouse') {
    return;
  }
  const colEl = event.currentTarget as HTMLElement | null;
  if (!colEl) {
    return;
  }
  if (activeIndex.value === index) {
    closeTip();
    return;
  }
  activeIndex.value = index;
  placeTip(colEl);
}

function onColPointerEnter(event: Event): void {
  if (!props.containTip) {
    return;
  }
  const pointerType = (event as PointerEvent).pointerType;
  if (pointerType !== 'mouse') {
    return;
  }
  const colEl = event.currentTarget as HTMLElement | null;
  if (!colEl) {
    return;
  }
  placeTip(colEl);
}

/** 点图表以外的任何地方都收起（触屏上常用的「点空白处关掉气泡」）。 */
function onDocumentPointerDown(event: Event): void {
  const target = event.target as Node | null;
  if (target && chartRef.value?.contains(target)) {
    return;
  }
  closeTip();
}

watch(activeIndex, (value, previous) => {
  if (value !== null && previous === null) {
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
  } else if (value === null && previous !== null) {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
});
</script>

<template>
  <div
    ref="chartRef"
    class="token-chart"
    role="img"
    :aria-label="t('settings.tokenUsage.chart.ariaLabel')"
    @keydown.escape="closeTip"
  >
    <div class="token-chart__body">
      <div class="token-chart__gutter">
        <span v-for="(tick, index) in ticksTopDown" :key="`tick-${index}`" class="token-chart__tick">
          {{ compact(tick) }}
        </span>
      </div>

      <div ref="plotRef" class="token-chart__plot">
        <div class="token-chart__grid" aria-hidden="true">
          <span v-for="(tick, index) in ticksTopDown" :key="`grid-${index}`" class="token-chart__grid-line"></span>
        </div>

        <div class="token-chart__cols">
          <div
            v-for="(item, index) in items"
            :key="String(item.key)"
            class="token-chart__col"
            :class="{
              'is-highlight': highlightKey !== null && String(item.key) === highlightKey,
              'is-zero': item.total_tokens === 0,
              'is-active': activeIndex === index,
            }"
            tabindex="0"
            @pointerenter="onColPointerEnter"
            @pointerup="onColPointerUp($event, index)"
          >
            <span class="token-chart__bar" :style="{ height: barHeight(item) }">
              <span class="token-chart__bar-cap"></span>
            </span>

            <span class="token-chart__tip">
              <span class="token-chart__tip-title">{{ item.label }}</span>
              <span class="token-chart__tip-row">
                <span class="token-chart__tip-key">{{ t('settings.tokenUsage.metric.total') }}</span>
                <span class="token-chart__tip-value">{{ exact(item.total_tokens) }}</span>
              </span>
              <span class="token-chart__tip-row">
                <span class="token-chart__tip-key">{{ t('settings.tokenUsage.metric.prompt') }}</span>
                <span class="token-chart__tip-value">{{ exact(item.prompt_tokens) }}</span>
              </span>
              <span class="token-chart__tip-row">
                <span class="token-chart__tip-key">{{ t('settings.tokenUsage.metric.completion') }}</span>
                <span class="token-chart__tip-value">{{ exact(item.completion_tokens) }}</span>
              </span>
              <span class="token-chart__tip-row">
                <span class="token-chart__tip-key">{{ t('settings.tokenUsage.metric.count') }}</span>
                <span class="token-chart__tip-value">{{ exact(item.count) }}</span>
              </span>
            </span>
          </div>
        </div>
      </div>
    </div>

    <div class="token-chart__axis">
      <span class="token-chart__axis-gutter"></span>
      <div class="token-chart__axis-labels">
        <span
          v-for="(item, index) in items"
          :key="`axis-${String(item.key)}`"
          class="token-chart__axis-label"
        >
          {{ labelIndices.has(index) ? shortDayLabel(item.label || String(item.key ?? '')) : '' }}
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.token-chart {
  display: grid;
  gap: 6px;
  /*
   * 触屏读数「容器内夹取」的追加位移（见 `utils/tokenUsage/tipPlacement.ts`）。
   * 默认 0px：鼠标端（PC）永远读到默认值，位置与修复前逐像素一致；
   * 触屏点击时由脚本写到具体那一列的读数元素上（内联样式优先级高于这里的继承值）。
   */
  --tip-dx: 0px;
  --tip-dy: 0px;
}

.token-chart__body {
  display: flex;
  gap: 8px;
  height: 200px;
}

.token-chart__gutter {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  width: 54px;
  flex: 0 0 auto;
  /* 刻度文字落在网格线上：用「向上平移半个行高」让文字中心对齐刻度线，而不是顶端对齐 */
  transform: translateY(-0.5em);
}

.token-chart__tick {
  color: var(--muted);
  font-size: 0.68rem;
  line-height: 1;
  text-align: right;
  white-space: nowrap;
}

.token-chart__plot {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
}

.token-chart__grid {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  pointer-events: none;
}

.token-chart__grid-line {
  height: 1px;
  background: var(--divider);
  opacity: 0.7;
}

.token-chart__cols {
  position: relative;
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 100%;
}

.token-chart__col {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  height: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  outline: none;
}

.token-chart__bar {
  display: block;
  width: 100%;
  max-width: 34px;
  border-radius: 4px 4px 0 0;
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--accent) 78%, transparent),
    color-mix(in srgb, var(--accent) 34%, transparent)
  );
  transition: filter 0.12s ease;
}

.token-chart__bar-cap {
  display: block;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: var(--accent);
}

.token-chart__col:hover .token-chart__bar,
.token-chart__col:focus-visible .token-chart__bar {
  filter: brightness(1.25) saturate(1.1);
}

/* 峰值柱：只是亮一点点在深色主题下看不出来，改成实色（其余柱子是半透明渐变），一眼能定位 */
.token-chart__col.is-highlight .token-chart__bar {
  background: var(--accent);
  filter: none;
}

/*
 * 0 值的天（后端不返回，由 fillMissingDays 补出来的）只留一根基线刻度，
 * 并压暗到不参与读数比较——否则那 2px 的柱帽会被看成「这天有一点点用量」。
 */
.token-chart__col.is-zero .token-chart__bar-cap {
  opacity: 0.4;
}

.token-chart__col.is-zero .token-chart__bar {
  background: none;
}

.token-chart__col:focus-visible {
  box-shadow: 0 0 0 2px var(--focus-border, var(--accent));
  border-radius: 6px;
}

.token-chart__tip {
  position: absolute;
  bottom: calc(100% - 8px);
  left: 50%;
  /*
   * `--tip-dx/--tip-dy` 是触屏点击时的「容器内夹取」追加位移（见 tipPlacement.ts）。
   * 鼠标端这两个变量恒为 0px，因此 PC 的位置与修复前逐像素一致。
   */
  transform: translate(calc(-50% + var(--tip-dx, 0px)), calc(-6px + var(--tip-dy, 0px)));
  z-index: 5;
  display: grid;
  gap: 2px;
  min-width: 156px;
  padding: 8px 10px;
  border: 1px solid var(--panel-border);
  border-radius: 10px;
  background: var(--surface-elevated, var(--panel-bg));
  box-shadow: 0 10px 24px rgba(0, 0, 0, 0.28);
  color: var(--text-primary);
  font-size: 0.74rem;
  line-height: 1.35;
  opacity: 0;
  visibility: hidden;
  transition: opacity 0.12s ease;
  pointer-events: none;
}

/* 首尾两根柱子：提示框贴边对齐，否则会溢出容器被裁掉 */
.token-chart__col:first-child .token-chart__tip {
  left: 0;
  transform: translate(var(--tip-dx, 0px), calc(-6px + var(--tip-dy, 0px)));
}

.token-chart__col:last-child .token-chart__tip {
  left: auto;
  right: 0;
  transform: translate(var(--tip-dx, 0px), calc(-6px + var(--tip-dy, 0px)));
}

.token-chart__col:hover .token-chart__tip,
.token-chart__col:focus-visible .token-chart__tip {
  opacity: 1;
  visibility: visible;
}

/*
 * 触屏没有 hover：手指点过之后浏览器会把 `:hover` 粘在该列上（sticky hover），
 * 于是旧的「列顶居中」读数会一直挂着 —— 而它正是被卡片裁掉的那一版。
 * 触屏统一交给下面的 `.is-active`（已夹取到图表内）。
 */
@media (hover: none) {
  .token-chart__col:hover .token-chart__tip {
    opacity: 0;
    visibility: hidden;
  }
}

/* 点开的列：读数与柱身高亮（必须排在 sticky-hover 规则之后，同特异性靠顺序取胜） */
.token-chart__col.is-active .token-chart__tip {
  opacity: 1;
  visibility: visible;
}

.token-chart__col.is-active .token-chart__bar {
  filter: brightness(1.25) saturate(1.1);
}

.token-chart__tip-title {
  color: var(--text-strong);
  font-weight: 600;
  margin-bottom: 2px;
}

.token-chart__tip-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.token-chart__tip-key {
  color: var(--muted);
}

.token-chart__tip-value {
  font-variant-numeric: tabular-nums;
}

.token-chart__axis {
  display: flex;
  gap: 8px;
}

.token-chart__axis-gutter {
  width: 54px;
  flex: 0 0 auto;
}

.token-chart__axis-labels {
  display: flex;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}

.token-chart__axis-label {
  flex: 1 1 0;
  min-width: 0;
  text-align: center;
  color: var(--muted);
  font-size: 0.68rem;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
}
</style>
