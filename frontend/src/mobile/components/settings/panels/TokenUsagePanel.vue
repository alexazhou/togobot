<script setup lang="ts">
/**
 * 设置面板 ·「用量统计」（#512，对齐 PC `tokenUsage/TokenUsageSettingsSection.vue`）。
 *
 * **只读仪表盘**，没有任何写操作。与 PC 是同一份数据（`GET /stats/token-usage.json`）、
 * 同一套计算工具（`utils/tokenUsage/format.ts`：日期区间、补零、刻度、一致性校验），
 * 以及**同一张趋势图组件**（`components/settings/tokenUsage/TokenUsageTrendChart.vue`）——
 * 所以手机与 PC 看到的数字与图形是同一个来源，不存在两套口径。
 *
 * 形态上的手机化（不减少能力）：
 * - 表格/多列排行 → 竖排排行行（名 + 条形比例 + 数值），点行下钻；
 * - 图标卡横排 → 2×2 指标卡；
 * - 趋势图复用 PC 组件，只把横轴标签抽稀到 5 个（393px 放 8 个会挤在一起）。
 *
 * 两条 PC 已定的语义**必须保留**，否则读数是错的：
 * 1. 趋势数据必须 `fillMissingDays` 补零 —— 后端只返回有行的日期，不补零会把「中间没调用的一天」
 *    画成相邻两根柱子，峰谷读数失真；
 * 2. 自定义区间非法（不完整/起止颠倒）时**不发请求**，并把上一次结果清空，
 *    不让旧数据冒充当前条件的结果。
 */
import { useI18n } from 'vue-i18n';
import {
  TOKEN_USAGE_DIMENSIONS as DIMENSIONS,
  TOKEN_USAGE_RANGE_PRESETS as RANGE_PRESETS,
  type TokenUsageDimension as Dimension,
  useTokenUsageStats,
} from '../../../../composables/settings/useTokenUsageStats';
import { formatExactCount, formatTokenCount } from '../../../../utils/tokenUsage/format';
import TokenUsageTrendChart from '../../../../components/settings/tokenUsage/TokenUsageTrendChart.vue';

const { t, locale } = useI18n();

const {
  currentLocale,
  preset,
  customFrom,
  customTo,
  dimension,
  filterTeamId,
  filterAgentId,
  isLoading,
  errorMessage,
  rangeError,
  rangeErrorText,
  dimensionItems,
  isModelDimension,
  rankedItems,
  unattributableItem,
  total,
  trendItems,
  consistency,
  extremes,
  hasAnyData,
  scannedRows,
  skippedRows,
  isEmpty,
  emptyReason,
  activeRangeText,
  filterChips,
  skippedSummary,
  peakLabel,
  valleyLabel,
  load,
  selectPreset,
  selectDimension: baseSelectDimension,
  canDrill,
  drillLabel,
  drill,
  clearFilters,
  itemLabel,
  statusTag,
  statusTagClass,
  statusTagText,
  statusTagTitle,
  inferredNote,
  rankBarWidth: barWidth,
} = useTokenUsageStats({
  t: (key, params) => t(key, params ?? {}),
  locale,
});

function selectDimension(next: Dimension): void {
  baseSelectDimension(next, { resetFilters: true });
}
</script>

<template>
  <div class="mx-stack">
    <!-- 范围 -->
    <section class="mx-card">
      <p class="mx-card__desc">{{ t('settings.tokenUsage.desc') }}</p>

      <div class="mx-segmented" role="group" :aria-label="t('settings.tokenUsage.range.label')">
        <button
          v-for="item in RANGE_PRESETS"
          :key="item"
          type="button"
          class="mx-segmented__item"
          :class="{ 'is-active': preset === item }"
          @click="selectPreset(item)"
        >
          {{ t(`settings.tokenUsage.range.${item}`) }}
        </button>
      </div>

      <div v-if="preset === 'custom'" class="mx-panel-block">
        <label class="mx-kv-row">
          <span class="mx-kv-row__label">{{ t('settings.tokenUsage.range.from') }}</span>
          <input v-model="customFrom" type="date" class="mx-kv-row__input" />
        </label>
        <label class="mx-kv-row">
          <span class="mx-kv-row__label">{{ t('settings.tokenUsage.range.to') }}</span>
          <input v-model="customTo" type="date" class="mx-kv-row__input" />
        </label>
      </div>

      <p v-if="rangeErrorText" class="mx-inline-error">{{ rangeErrorText }}</p>
      <p v-else class="mx-card__meta">{{ activeRangeText }}</p>
    </section>

    <!-- 合计 -->
    <section class="mx-card">
      <div v-if="isLoading" class="mx-metric-grid">
        <span v-for="i in 4" :key="i" class="mx-skeleton mx-skeleton--metric" />
      </div>
      <div v-else class="mx-metric-grid">
        <div class="mx-metric">
          <span class="mx-metric__label">{{ t('settings.tokenUsage.metric.total') }}</span>
          <span class="mx-metric__value">{{ formatTokenCount(total.total_tokens, currentLocale) }}</span>
        </div>
        <div class="mx-metric">
          <span class="mx-metric__label">{{ t('settings.tokenUsage.metric.prompt') }}</span>
          <span class="mx-metric__value">{{ formatTokenCount(total.prompt_tokens, currentLocale) }}</span>
        </div>
        <div class="mx-metric">
          <span class="mx-metric__label">{{ t('settings.tokenUsage.metric.completion') }}</span>
          <span class="mx-metric__value">{{ formatTokenCount(total.completion_tokens, currentLocale) }}</span>
        </div>
        <div class="mx-metric">
          <span class="mx-metric__label">{{ t('settings.tokenUsage.metric.count') }}</span>
          <span class="mx-metric__value">{{ formatExactCount(total.count, currentLocale) }}</span>
        </div>
      </div>

      <p v-if="!consistency.ok" class="mx-inline-error">
        {{ t('settings.tokenUsage.consistency.mismatch', { fields: Object.keys(consistency.diffs).join(', ') }) }}
      </p>
    </section>

    <!-- 维度 + 排行 -->
    <section class="mx-card">
      <div class="mx-segmented" role="group" :aria-label="t('settings.tokenUsage.dimension.label')">
        <button
          v-for="item in DIMENSIONS"
          :key="item"
          type="button"
          class="mx-segmented__item"
          :class="{ 'is-active': dimension === item }"
          @click="selectDimension(item)"
        >
          {{ t(`settings.tokenUsage.dimension.${item}`) }}
        </button>
      </div>

      <div v-if="filterChips.length" class="mx-chip-row">
        <span class="mx-chip-row__label">{{ t('settings.tokenUsage.filter.active') }}</span>
        <span v-for="chip in filterChips" :key="chip.key" class="mx-chip">{{ chip.label }}</span>
        <button type="button" class="mx-chip mx-chip--action" @click="clearFilters">
          {{ t('settings.tokenUsage.filter.clear') }}
        </button>
      </div>

      <p v-if="isLoading" class="mx-empty">{{ t('common.loading') }}</p>

      <template v-else-if="errorMessage">
        <p class="mx-inline-error">{{ errorMessage }}</p>
        <button type="button" class="mx-cell-action mx-cell-action--primary" @click="load">
          {{ t('settings.tokenUsage.error.retry') }}
        </button>
      </template>

      <template v-else-if="isEmpty">
        <p class="mx-empty">{{ t('settings.tokenUsage.empty.title') }}</p>
        <p class="mx-empty mx-empty--sub">
          {{ emptyReason === 'noRows-but-skipped'
            ? t('settings.tokenUsage.empty.skipped', { rows: formatExactCount(scannedRows, currentLocale), skipped: formatExactCount(skippedRows, currentLocale) })
            : t('settings.tokenUsage.empty.noRows') }}
        </p>
        <p class="mx-empty mx-empty--sub">{{ t('settings.tokenUsage.empty.hint') }}</p>
      </template>

      <!-- 排行（day 维度不显示排行，直接看图） -->
      <ul v-else-if="dimension !== 'day'" class="mx-rank">
        <li v-for="item in rankedItems" :key="String(item.key)">
          <button
            type="button"
            class="mx-rank__row"
            :class="{ 'is-drillable': canDrill(item) }"
            :disabled="!canDrill(item)"
            :title="canDrill(item) ? drillLabel() : undefined"
            @click="drill(item)"
          >
            <span class="mx-rank__head">
              <span class="mx-rank__name">
                <span class="mx-rank__label">{{ itemLabel(item) }}</span>
                <!-- #548：推算值必须与精确值可区分 -->
                <span
                  v-if="statusTag(item)"
                  class="mx-rank__tag"
                  :class="`mx-rank__tag--${statusTagClass(item)}`"
                  :title="statusTagTitle(item)"
                  data-test="model-status-tag"
                >{{ statusTagText(item) }}</span>
              </span>
              <span class="mx-rank__value">{{ formatTokenCount(item.total_tokens, currentLocale) }}</span>
            </span>
            <span class="mx-rank__bar" aria-hidden="true">
              <span class="mx-rank__fill" :style="{ width: barWidth(item) }" />
            </span>
            <span class="mx-rank__meta">
              {{ t('settings.tokenUsage.metric.countUnit', { count: formatExactCount(item.count, currentLocale) }) }}
              <span v-if="inferredNote(item)" class="mx-rank__inferred" data-test="model-inferred-note">
                · {{ inferredNote(item) }}
              </span>
            </span>
          </button>
        </li>
      </ul>

      <!-- #548：「不可归属」是历史行的合计，不是模型 —— 单独一块、不参与名次 -->
      <div v-if="unattributableItem" class="mx-unattributable" data-test="model-unattributable">
        <div class="mx-unattributable__row">
          <span class="mx-unattributable__name">{{ itemLabel(unattributableItem) }}</span>
          <span class="mx-unattributable__value">
            {{ formatTokenCount(unattributableItem.total_tokens, currentLocale) }}
          </span>
        </div>
        <span class="mx-unattributable__meta">
          {{ t('settings.tokenUsage.metric.countUnit', { count: formatExactCount(unattributableItem.count, currentLocale) }) }}
        </span>
        <p class="mx-unattributable__note">
          {{ t('settings.tokenUsage.modelStatus.unattributableNote') }}
        </p>
      </div>

      <p v-if="isModelDimension" class="mx-rank__legend" data-test="model-status-legend">
        {{ t('settings.tokenUsage.modelStatus.legend') }}
      </p>
    </section>

    <!-- 趋势图：排行维度下也显示（跟着过滤条件走） -->
    <section v-if="!isLoading && !errorMessage && trendItems.length" class="mx-card mx-card--chart">
      <h4 class="mx-card__title">{{ t('settings.tokenUsage.chart.title') }}</h4>
      <div class="mx-chart-wrap">
        <TokenUsageTrendChart
          :items="trendItems"
          :highlight-key="extremes.peak ? String(extremes.peak.key) : null"
          :max-axis-labels="5"
          contain-tip
        />
      </div>
      <p class="mx-card__meta">
        {{ t('settings.tokenUsage.chart.peak', { label: peakLabel, value: formatExactCount(extremes.peak?.total_tokens ?? 0, currentLocale) }) }}
        <template v-if="extremes.valley">
          ·
          {{ t('settings.tokenUsage.chart.valley', { label: valleyLabel, value: formatExactCount(extremes.valley.total_tokens, currentLocale) }) }}
        </template>
      </p>
    </section>

    <p v-if="skippedSummary && !isLoading" class="mx-note">{{ skippedSummary }}</p>
  </div>
</template>

<style scoped>
.mx-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mx-card {
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
}

.mx-card--chart {
  overflow: visible;
  padding-bottom: 8px;
}

.mx-card__title {
  margin: 0;
  padding: 12px 14px 10px;
  color: var(--text-primary);
  font-size: 0.9rem;
}

.mx-chart-wrap {
  padding: 8px 10px 0;
}

.mx-card__desc {
  margin: 0;
  padding: 12px 14px 4px;
  color: var(--text-tertiary);
  font-size: 0.76rem;
  line-height: 1.5;
}

.mx-card__meta {
  margin: 0;
  padding: 8px 14px 12px;
  color: var(--text-tertiary);
  font-size: 0.74rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.mx-field-row {
  display: flex;
  gap: 8px;
  border-top: 1px solid var(--border-subtle);
}

.mx-field--half {
  flex: 1 1 0;
  min-width: 0;
  border-top: 0;
}

.mx-skeleton--metric {
  height: 62px;
  border-radius: 12px;
}

.mx-chip-row__label {
  align-self: center;
  color: var(--text-tertiary);
  font-size: 0.74rem;
}

.mx-chip--action {
  border: 0;
  color: var(--state-success);
  font-family: inherit;
  cursor: pointer;
}

.mx-rank {
  margin: 0;
  padding: 0;
  list-style: none;
}

.mx-rank__row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-sizing: border-box;
  width: 100%;
  padding: 12px 14px;
  border: 0;
  border-top: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  text-align: left;
  cursor: default;
  -webkit-tap-highlight-color: transparent;
}

.mx-rank__row.is-drillable {
  cursor: pointer;
}

.mx-rank__row.is-drillable:active {
  background: var(--mx-row-selected-bg);
}

.mx-rank__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.mx-rank__name {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.88rem;
  font-weight: 600;
}

/* 名字过长时自己截断，标记不被挤掉（#548）。 */
.mx-rank__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 归属质量标记：推算 / 含推算 / 无法解析。精确值不加标记。 */
.mx-rank__tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 0.68rem;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.mx-rank__tag--inferred {
  color: var(--state-warning);
  background: var(--state-warning-track);
}

.mx-rank__tag--mixed {
  color: var(--state-warning);
  background: color-mix(in srgb, var(--state-warning-track) 62%, transparent);
}

.mx-rank__tag--unresolved {
  color: var(--state-danger);
  background: color-mix(in srgb, var(--state-danger) 16%, transparent);
}

.mx-rank__inferred {
  color: var(--state-warning);
}

/* #548：「不可归属（历史）」单列，不参与名次。 */
.mx-unattributable {
  margin: 10px 14px 4px;
  padding: 10px 12px;
  border: 1px dashed var(--border-subtle);
  border-radius: 10px;
  background: var(--surface-soft, transparent);
}

.mx-unattributable__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 0.84rem;
}

.mx-unattributable__name {
  /* 这一格不是模型名而是整句说明，窄屏下**换行**而不是省略号（信息不丢）。 */
  min-width: 0;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.mx-unattributable__value {
  flex: none;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.mx-unattributable__meta {
  display: block;
  margin-top: 2px;
  color: var(--text-secondary);
  font-size: 0.78rem;
}

.mx-unattributable__note {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: 0.74rem;
  line-height: 1.45;
}

.mx-rank__legend {
  margin: 10px 14px 4px;
  color: var(--muted);
  font-size: 0.74rem;
  line-height: 1.45;
}

.mx-rank__value {
  flex: none;
  color: var(--text-secondary);
  font-size: 0.84rem;
  font-variant-numeric: tabular-nums;
}

.mx-rank__bar {
  display: block;
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--surface-panel-muted);
}

.mx-rank__fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--state-success);
}

.mx-rank__meta {
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.mx-retry {
  width: auto;
  min-width: 120px;
  margin: 0 auto 14px;
  display: block;
}

.mx-empty--sub {
  padding-top: 0;
  font-size: 0.8rem;
}

.mx-note {
  margin: 0;
  padding: 0 4px;
  color: var(--text-tertiary);
  font-size: 0.72rem;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
</style>
