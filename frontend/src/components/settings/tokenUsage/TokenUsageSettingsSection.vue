<script setup lang="ts">
/**
 * Token 用量统计（#481）。设置页体系内的一个 section：入口在左侧导航，返回上一级走面包屑。
 *
 * 页面结构（自顶向下）：
 *   1. 时间范围（今天 / 近 7 天 / 近 30 天 / 自定义）——**所有区块共用同一窗口**
 *   2. 合计卡（prompt / completion / total / 调用条数）——始终对应当前维度与当前下钻条件
 *   3. 维度切换 + 排行列表（团队 / agent / 模型）或按天趋势图
 *   4. 按天趋势图（选排行维度时**始终显示**，跟着下钻条件一起变）
 *   5. 口径说明（模型归属、跳过行）
 *
 * 数据来源只有 #480 的 `GET /stats/token-usage.json`；本页不写任何本地缓存，
 * 因为「合计 == 分项之和」这条不变式只有在同一批响应里才成立。
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  TOKEN_USAGE_DIMENSIONS as DIMENSIONS,
  TOKEN_USAGE_RANGE_PRESETS as RANGE_PRESETS,
  useTokenUsageStats,
} from '../../../composables/settings/useTokenUsageStats';
import SettingsBreadcrumb from '../SettingsBreadcrumb.vue';
import TokenUsageTrendChart from './TokenUsageTrendChart.vue';
import type { SettingsBreadcrumbItem } from '../types';

defineProps<{
  breadcrumbItems: SettingsBreadcrumbItem[];
}>();

const emit = defineEmits<{
  navigateBreadcrumb: [key: string];
}>();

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
  load,
  selectPreset,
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
  rankBarWidth,
  exact,
  compact,
} = useTokenUsageStats({
  t: (key, params) => t(key, params ?? {}),
  locale,
});

const extremeRows = computed(() => {
  const rows: { kind: 'peak' | 'valley'; label: string; value: string }[] = [];
  if (extremes.value.peak) {
    rows.push({
      kind: 'peak',
      label: t('settings.tokenUsage.chart.peakLabel'),
      value: `${extremes.value.peak.label} · ${exact(extremes.value.peak.total_tokens)} tokens`,
    });
  }
  if (extremes.value.valley) {
    rows.push({
      kind: 'valley',
      label: t('settings.tokenUsage.chart.valleyLabel'),
      value: `${extremes.value.valley.label} · ${exact(extremes.value.valley.total_tokens)} tokens`,
    });
  }
  return rows;
});
</script>

<template>
  <section id="tokenUsage" class="config-section token-usage">
    <SettingsBreadcrumb :items="breadcrumbItems" @navigate="emit('navigateBreadcrumb', $event)" />

    <header class="tu-head">
      <div class="tu-head__title-group">
        <h4>{{ t('settings.tokenUsage.title') }}</h4>
        <span v-if="!rangeError" class="tu-range-badge">{{ activeRangeText }}</span>
      </div>
      <div class="tu-head__controls">
        <div class="tu-segmented" role="group" :aria-label="t('settings.tokenUsage.range.label')">
          <button
            v-for="item in RANGE_PRESETS"
            :key="item"
            type="button"
            class="tu-segmented__item"
            :class="{ 'is-active': preset === item }"
            :aria-pressed="preset === item"
            @click="selectPreset(item)"
          >
            {{ t(`settings.tokenUsage.range.${item}`) }}
          </button>
        </div>
        <button type="button" class="ghost-button tu-refresh" :disabled="isLoading || rangeError !== null" @click="load">
          {{ isLoading ? t('common.loading') : t('common.refresh') }}
        </button>
      </div>
    </header>

    <div v-if="preset === 'custom'" class="tu-custom-bar">
      <div class="tu-custom">
        <label class="tu-custom__field">
          <span class="tu-custom__label">{{ t('settings.tokenUsage.range.from') }}</span>
          <input v-model="customFrom" type="date" class="tu-input" />
        </label>
        <span class="tu-custom__dash">—</span>
        <label class="tu-custom__field">
          <span class="tu-custom__label">{{ t('settings.tokenUsage.range.to') }}</span>
          <input v-model="customTo" type="date" class="tu-input" />
        </label>
      </div>
    </div>

    <p v-if="rangeError" class="tu-range-error" role="alert">{{ rangeErrorText }}</p>

    <p v-if="errorMessage" class="tu-error" role="alert">
      <span>{{ errorMessage }}</span>
      <button type="button" class="ghost-button tu-error__retry" @click="load">
        {{ t('settings.tokenUsage.error.retry') }}
      </button>
    </p>

    <div v-if="isLoading" class="tu-loading" aria-busy="true">
      <div class="tu-loading__cards">
        <span v-for="index in 4" :key="`sk-${index}`" class="tu-skeleton tu-skeleton--card"></span>
      </div>
      <span class="tu-skeleton tu-skeleton--chart"></span>
    </div>

    <template v-else-if="!rangeError">
      <div class="tu-cards">
        <div class="tu-card tu-card--primary">
          <span class="tu-card__label">{{ t('settings.tokenUsage.metric.total') }}</span>
          <strong class="tu-card__value" :title="exact(total.total_tokens)">
            {{ compact(total.total_tokens) }}
          </strong>
          <span class="tu-card__hint">{{ exact(total.total_tokens) }}</span>
        </div>
        <div class="tu-card">
          <span class="tu-card__label">{{ t('settings.tokenUsage.metric.prompt') }}</span>
          <strong class="tu-card__value" :title="exact(total.prompt_tokens)">
            {{ compact(total.prompt_tokens) }}
          </strong>
          <span class="tu-card__hint">{{ exact(total.prompt_tokens) }}</span>
        </div>
        <div class="tu-card">
          <span class="tu-card__label">{{ t('settings.tokenUsage.metric.completion') }}</span>
          <strong class="tu-card__value" :title="exact(total.completion_tokens)">
            {{ compact(total.completion_tokens) }}
          </strong>
          <span class="tu-card__hint">{{ exact(total.completion_tokens) }}</span>
        </div>
        <div class="tu-card">
          <span class="tu-card__label">{{ t('settings.tokenUsage.metric.count') }}</span>
          <strong class="tu-card__value" :title="exact(total.count)">{{ exact(total.count) }}</strong>
        </div>
      </div>

      <p v-if="!consistency.ok" class="tu-mismatch" role="alert">
        {{ t('settings.tokenUsage.consistency.mismatch', { fields: Object.keys(consistency.diffs).join(', ') }) }}
      </p>

      <div class="tu-view-bar">
        <div class="tu-segmented tu-segmented--sm" role="group" :aria-label="t('settings.tokenUsage.dimension.label')">
          <button
            v-for="item in DIMENSIONS"
            :key="item"
            type="button"
            class="tu-segmented__item"
            :class="{ 'is-active': dimension === item }"
            :aria-pressed="dimension === item"
            @click="dimension = item"
          >
            {{ t(`settings.tokenUsage.dimension.${item}`) }}
          </button>
        </div>

        <div v-if="filterChips.length" class="tu-chips">
          <span class="tu-chips__label">{{ t('settings.tokenUsage.filter.active') }}</span>
          <span v-for="chip in filterChips" :key="chip.key" class="tu-chip">{{ chip.label }}</span>
          <button type="button" class="ghost-button tu-chips__clear" @click="clearFilters">
            {{ t('settings.tokenUsage.filter.clear') }}
          </button>
        </div>
      </div>

      <div v-if="isEmpty" class="tu-panel">
        <p class="tu-empty">
          <strong>{{ t('settings.tokenUsage.empty.title') }}</strong>
          <span v-if="emptyReason === 'noRows-but-skipped'">
            {{ t('settings.tokenUsage.empty.skipped', {
              rows: exact(scannedRows),
              skipped: exact(skippedRows),
            }) }}
          </span>
          <span v-else>{{ t('settings.tokenUsage.empty.noRows') }}</span>
          <span class="tu-empty__hint">{{ t('settings.tokenUsage.empty.hint') }}</span>
        </p>
      </div>

      <div v-else-if="dimension === 'day'" class="tu-panel">
        <div class="tu-panel__head">
          <div class="tu-panel__title-row">
            <h5>{{ t('settings.tokenUsage.chart.title') }}</h5>
            <div v-if="extremeRows.length" class="tu-extremes">
              <div v-for="row in extremeRows" :key="row.kind" class="tu-extreme-row">
                <span class="tu-extreme-tag" :class="`tu-extreme-tag--${row.kind}`">{{ row.label }}</span>
                <span class="tu-extreme-value">{{ row.value }}</span>
              </div>
            </div>
          </div>
        </div>

        <TokenUsageTrendChart
          :items="trendItems"
          :highlight-key="extremes.peak ? String(extremes.peak.key) : null"
        />
      </div>

      <div v-else class="tu-split">
        <div class="tu-panel">
          <div class="tu-panel__head">
            <div class="tu-panel__title-row">
              <h5>{{ t(`settings.tokenUsage.dimension.${dimension}`) }}</h5>
            </div>
          </div>

          <ol class="tu-rank">
            <li v-for="item in rankedItems" :key="`${dimension}-${String(item.key)}`">
              <component
                :is="canDrill(item) ? 'button' : 'div'"
                :type="canDrill(item) ? 'button' : undefined"
                class="tu-rank__row"
                :class="{ 'is-drillable': canDrill(item) }"
                :title="canDrill(item) ? drillLabel() : undefined"
                @click="drill(item)"
              >
                <span class="tu-rank__name">
                  <span class="tu-rank__label">{{ item.label }}</span>
                  <!-- #548：推算值必须与精确值可区分，不让它看起来就是当时的真实模型 -->
                  <span
                    v-if="statusTag(item)"
                    class="tu-rank__tag"
                    :class="`tu-rank__tag--${statusTagClass(item)}`"
                    :title="statusTagTitle(item)"
                    data-test="model-status-tag"
                  >{{ statusTagText(item) }}</span>
                </span>
                <span class="tu-rank__bar" aria-hidden="true">
                  <span class="tu-rank__bar-fill" :style="{ width: rankBarWidth(item) }"></span>
                </span>
                <span class="tu-rank__value" :title="exact(item.total_tokens)">{{ compact(item.total_tokens) }}</span>
                <span class="tu-rank__count">
                  {{ t('settings.tokenUsage.metric.countUnit', { count: exact(item.count) }) }}
                  <span v-if="inferredNote(item)" class="tu-rank__inferred" data-test="model-inferred-note">
                    · {{ inferredNote(item) }}
                  </span>
                </span>
              </component>
            </li>
          </ol>

          <!-- #548：「不可归属」是历史行的合计，不是模型 —— 单独一块、不参与名次 -->
          <div v-if="unattributableItem" class="tu-unattributable" data-test="model-unattributable">
            <div class="tu-unattributable__row">
              <span class="tu-unattributable__name">{{ itemLabel(unattributableItem) }}</span>
              <span class="tu-unattributable__value" :title="exact(unattributableItem.total_tokens)">
                {{ compact(unattributableItem.total_tokens) }}
              </span>
              <span class="tu-unattributable__count">
                {{ t('settings.tokenUsage.metric.countUnit', { count: exact(unattributableItem.count) }) }}
              </span>
            </div>
            <p class="tu-unattributable__note">
              {{ t('settings.tokenUsage.modelStatus.unattributableNote') }}
            </p>
          </div>

          <p v-if="isModelDimension" class="tu-rank__legend" data-test="model-status-legend">
            {{ t('settings.tokenUsage.modelStatus.legend') }}
          </p>
        </div>

        <div v-if="trendItems.length" class="tu-panel">
          <div class="tu-panel__head">
            <div class="tu-panel__title-row">
              <h5>{{ t('settings.tokenUsage.chart.title') }}</h5>
              <div v-if="extremeRows.length" class="tu-extremes">
                <div v-for="row in extremeRows" :key="row.kind" class="tu-extreme-row">
                  <span class="tu-extreme-tag" :class="`tu-extreme-tag--${row.kind}`">{{ row.label }}</span>
                  <span class="tu-extreme-value">{{ row.value }}</span>
                </div>
              </div>
            </div>
          </div>

          <TokenUsageTrendChart
            :items="trendItems"
            :highlight-key="extremes.peak ? String(extremes.peak.key) : null"
          />
        </div>
      </div>

      <div v-if="skippedSummary" class="tu-footnote">
        <p>{{ skippedSummary }}</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.token-usage {
  padding: 12px 0 0;
  display: grid;
  gap: 14px;
}

.tu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.tu-head__title-group {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}

.tu-head__title-group h4 {
  margin: 0;
  color: var(--text-strong);
  font-size: 1rem;
}

.tu-range-badge {
  color: var(--muted);
  font-size: 0.76rem;
  font-variant-numeric: tabular-nums;
}

.tu-head__controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.tu-custom-bar {
  display: flex;
  justify-content: flex-end;
}

.tu-refresh {
  flex: 0 0 auto;
  height: 30px;
  padding: 0 12px;
  font-size: 0.78rem;
}

.tu-segmented {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border: 1px solid var(--divider);
  border-radius: 10px;
  background: var(--surface-soft, transparent);
}

.tu-segmented__item {
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.8rem;
  line-height: 1;
  padding: 7px 12px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.tu-segmented__item:hover {
  color: var(--text-primary);
  background: var(--surface-panel-muted, transparent);
}

.tu-segmented__item.is-active {
  background: var(--interactive-selected, var(--selected, var(--accent)));
  color: var(--text-strong);
}

.tu-segmented--sm .tu-segmented__item {
  padding: 5px 10px;
  font-size: 0.76rem;
}

.tu-custom {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.tu-custom__field {
  display: grid;
  gap: 4px;
}

.tu-custom__label {
  color: var(--muted);
  font-size: 0.7rem;
}

.tu-custom__dash {
  color: var(--muted);
  align-self: flex-end;
  padding-bottom: 8px;
}

.tu-input {
  height: 30px;
  padding: 0 8px;
  box-sizing: border-box;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  background: var(--surface-input, var(--surface-soft, transparent));
  color: var(--text-primary);
  font-size: 0.8rem;
}

.tu-input:focus {
  outline: none;
  border-color: var(--focus-border, var(--accent));
}

.tu-range-error,
.tu-mismatch {
  margin: 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 0.8rem;
  border: 1px solid color-mix(in srgb, var(--state-warning, #e0a33a) 40%, var(--panel-border));
  background: color-mix(in srgb, var(--state-warning, #e0a33a) 12%, transparent);
  color: var(--text-primary);
}

.tu-error,
.tu-mismatch {
  border-color: color-mix(in srgb, var(--state-danger, #ff6b6b) 42%, var(--panel-border));
  background: color-mix(in srgb, var(--state-danger, #ff6b6b) 10%, transparent);
}

.tu-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--state-danger, #ff6b6b) 42%, var(--panel-border));
  border-radius: 10px;
  font-size: 0.8rem;
  color: var(--text-primary);
}

.tu-error__retry {
  flex: 0 0 auto;
  height: 26px;
  padding: 0 12px;
  font-size: 0.76rem;
}

.tu-loading {
  display: grid;
  gap: 14px;
}

.tu-loading__cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
}

.tu-skeleton {
  display: block;
  border-radius: 12px;
  background: linear-gradient(
    90deg,
    var(--surface-soft, rgba(255, 255, 255, 0.04)) 25%,
    var(--surface-panel-muted, rgba(255, 255, 255, 0.08)) 37%,
    var(--surface-soft, rgba(255, 255, 255, 0.04)) 63%
  );
  background-size: 400% 100%;
  animation: tu-shimmer 1.4s ease infinite;
}

.tu-skeleton--card {
  height: 78px;
}

.tu-skeleton--chart {
  height: 200px;
}

@keyframes tu-shimmer {
  0% { background-position: 100% 0; }
  100% { background-position: 0 0; }
}

.tu-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
}

.tu-card {
  display: grid;
  gap: 4px;
  padding: 13px 15px;
  border: 1px solid color-mix(in srgb, var(--divider) 72%, transparent);
  border-radius: 12px;
  background: var(--surface-panel, transparent);
  min-width: 0;
}

.tu-card--primary {
  border-color: color-mix(in srgb, var(--accent) 40%, var(--divider));
  background: color-mix(in srgb, var(--accent) 8%, var(--surface-panel, transparent));
}

.tu-card__label {
  color: var(--muted);
  font-size: 0.74rem;
}

.tu-card__value {
  color: var(--text-strong);
  font-size: 1.32rem;
  font-weight: 600;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
  /* 极端长数字（亿万级）也不许破版：超出就省略，精确值在 title 与下一行 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tu-card__hint {
  color: var(--muted);
  font-size: 0.68rem;
  opacity: 0.72;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tu-view-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.tu-chips {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.tu-chips__label {
  color: var(--muted);
  font-size: 0.76rem;
}

.tu-chip {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--divider));
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--text-primary);
  font-size: 0.74rem;
}

.tu-chips__clear {
  height: 24px;
  padding: 0 10px;
  font-size: 0.74rem;
}

.tu-panel {
  padding: 16px;
  border: 1px solid color-mix(in srgb, var(--divider) 72%, transparent);
  border-radius: 14px;
  background: var(--surface-panel, transparent);
  display: grid;
  gap: 14px;
}

.tu-split {
  display: grid;
  gap: 14px;
}

.tu-panel__title-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.tu-panel__title-row h5 {
  margin: 0;
  color: var(--text-strong);
  font-size: 0.86rem;
}

.tu-empty {
  display: grid;
  gap: 6px;
  justify-items: center;
  text-align: center;
  padding: 26px 12px;
  color: var(--muted);
  font-size: 0.82rem;
}

.tu-empty strong {
  color: var(--text-primary);
  font-size: 0.88rem;
}

.tu-empty__hint {
  font-size: 0.76rem;
}

.tu-trend-block {
  display: grid;
  gap: 8px;
  padding-bottom: 10px;
  border-bottom: 1px dashed var(--divider);
}

.tu-trend-block__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.tu-trend-block__head h6 {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.8rem;
}

.tu-extremes {
  display: grid;
  gap: 4px;
  justify-items: start;
}

.tu-extreme-row {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.tu-extreme-tag {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 0.66rem;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: 0.02em;
}

.tu-extreme-tag--peak {
  color: var(--state-info);
  background: color-mix(in srgb, var(--state-info) 15%, transparent);
}

.tu-extreme-tag--valley {
  color: var(--muted);
  background: var(--surface-soft, rgba(255, 255, 255, 0.06));
}

.tu-extreme-value {
  color: var(--text-secondary, var(--muted));
  font-size: 0.74rem;
  font-variant-numeric: tabular-nums;
}

.tu-rank {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 2px;
}

.tu-rank__row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 8px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
}

.tu-rank__row.is-drillable {
  cursor: pointer;
}

.tu-rank__row.is-drillable:hover {
  background: var(--surface-panel-muted, var(--surface-soft, transparent));
}

.tu-rank__row.is-drillable:focus-visible {
  outline: 2px solid var(--focus-border, var(--accent));
  outline-offset: -1px;
}

.tu-rank__name {
  flex: 0 1 32%;
  min-width: 88px;
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-primary);
  font-size: 0.8rem;
}

/* 名字过长时自己截断，标记永远不被挤掉（#548）。 */
.tu-rank__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 归属质量标记：推算 / 含推算 / 无法解析。精确值不加标记。 */
.tu-rank__tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 0.66rem;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.tu-rank__tag--inferred {
  color: var(--state-warning);
  background: var(--state-warning-track);
}

.tu-rank__tag--mixed {
  color: var(--state-warning);
  background: color-mix(in srgb, var(--state-warning-track) 62%, transparent);
}

.tu-rank__tag--unresolved {
  color: var(--state-danger);
  background: color-mix(in srgb, var(--state-danger) 16%, transparent);
}

.tu-rank__inferred {
  color: var(--state-warning);
}

/* #548：「不可归属（历史）」既不是模型，也不能被排名 —— 单独一块、视觉上也不进名次序列。 */
.tu-unattributable {
  margin-top: 8px;
  padding: 9px 10px;
  border: 1px dashed var(--border-subtle, var(--divider));
  border-radius: 9px;
  background: var(--surface-soft, transparent);
}

.tu-unattributable__row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  color: var(--text-secondary, var(--muted));
  font-size: 0.78rem;
}

.tu-unattributable__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tu-unattributable__value {
  flex: none;
  font-variant-numeric: tabular-nums;
}

.tu-unattributable__count {
  flex: none;
  color: var(--muted);
}

.tu-unattributable__note {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: 0.72rem;
  line-height: 1.45;
}

.tu-rank__legend {
  margin: 8px 0 0;
  color: var(--muted);
  font-size: 0.72rem;
  line-height: 1.45;
}

.tu-rank__bar {
  flex: 1 1 auto;
  min-width: 40px;
  height: 8px;
  border-radius: 999px;
  background: var(--surface-soft, var(--divider));
  overflow: hidden;
}

.tu-rank__bar-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: color-mix(in srgb, var(--state-info) 78%, transparent);
}

.tu-rank__value {
  flex: 0 0 auto;
  min-width: 62px;
  text-align: right;
  color: var(--text-strong);
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
}

.tu-rank__count {
  flex: 0 0 auto;
  min-width: 64px;
  text-align: right;
  color: var(--muted);
  font-size: 0.74rem;
  font-variant-numeric: tabular-nums;
}

.tu-footnote {
  display: grid;
  gap: 4px;
  color: var(--muted);
  font-size: 0.7rem;
  line-height: 1.45;
  opacity: 0.6;
}

.tu-footnote p {
  margin: 0;
}
</style>
