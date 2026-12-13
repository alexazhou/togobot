import { computed, ref, watch, type Ref } from 'vue';
import {
  getTokenUsage,
  type TokenUsageItem,
  type TokenUsageQuery,
  type TokenUsageResponse,
} from '../../api/stats';
import {
  buildDateRange,
  checkTotalsConsistency,
  fillMissingDays,
  formatExactCount,
  formatTokenCount,
  pickExtremeDay,
  shortDayLabel,
  validateCustomRange,
  type DateRange,
  type TokenUsageRangePreset,
} from '../../utils/tokenUsage/format';
import {
  findUnattributable,
  inferenceRatio,
  inferredRowCount,
  modelStatusBadge,
  rankedModelItems,
  type ModelStatusBadge,
} from '../../utils/tokenUsage/modelAttribution';

export type TokenUsageDimension = 'day' | 'team' | 'agent' | 'model';

export const TOKEN_USAGE_RANGE_PRESETS: TokenUsageRangePreset[] = ['today', 'last7', 'last30', 'custom'];
export const TOKEN_USAGE_DIMENSIONS: TokenUsageDimension[] = ['day', 'team', 'agent', 'model'];

const ZERO_BUCKET = {
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  count: 0,
  legacy_count: 0,
};

const BROWSER_LEVEL_ERROR = /failed to fetch|load failed|networkerror|network error/i;

/**
 * 跨端共享 Token 用量统计状态、时间窗口校验、补零趋势、下钻与一致性检查
 * （PC `TokenUsageSettingsSection` 与手机 `TokenUsagePanel` 共用）。
 */
export function useTokenUsageStats(options: {
  t: (key: string, params?: Record<string, unknown>) => string;
  locale: Ref<string>;
}) {
  const { t } = options;

  const currentLocale = computed(() => (options.locale.value === 'en' ? 'en' : 'zh-CN'));

  const preset = ref<TokenUsageRangePreset>('last7');
  const customFrom = ref(buildDateRange('last30').from);
  const customTo = ref(buildDateRange('today').to);
  const dimension = ref<TokenUsageDimension>('day');
  const filterTeamId = ref<number | null>(null);
  const filterAgentId = ref<number | null>(null);

  const dimensionData = ref<TokenUsageResponse | null>(null);
  const trendData = ref<TokenUsageResponse | null>(null);
  const isLoading = ref(false);
  const errorMessage = ref('');

  const activeRange = computed<DateRange>(() => {
    if (preset.value === 'custom') {
      return { from: customFrom.value, to: customTo.value };
    }
    return buildDateRange(preset.value);
  });

  const rangeError = computed<'invalid' | 'reversed' | null>(() => {
    if (preset.value !== 'custom') {
      return null;
    }
    return validateCustomRange(customFrom.value, customTo.value);
  });

  const rangeErrorText = computed(() => {
    if (rangeError.value === 'invalid') {
      return t('settings.tokenUsage.range.invalid');
    }
    if (rangeError.value === 'reversed') {
      return t('settings.tokenUsage.range.reversed');
    }
    return '';
  });

  const dimensionItems = computed<TokenUsageItem[]>(() => dimensionData.value?.items ?? []);
  const total = computed(() => dimensionData.value?.total ?? ZERO_BUCKET);

  const isModelDimension = computed(() => dimension.value === 'model');

  /**
   * 参与名次的格子（#548）。`unattributable` 是「无法归属的历史行」的合计，**不是模型**：
   * 留在名次里就会看起来像某个模型、还会被排名，所以从排行序列里摘出去、单独展示。
   * 其它维度没有这个状态，滤掉是空操作（也就不用分支到两份渲染逻辑）。
   */
  const rankedItems = computed<TokenUsageItem[]>(() => (
    isModelDimension.value ? rankedModelItems(dimensionItems.value) : dimensionItems.value
  ));

  /** 单列的「不可归属（历史）」条目；非模型维度恒为 `null`。 */
  const unattributableItem = computed<TokenUsageItem | null>(() => (
    isModelDimension.value ? findUnattributable(dimensionItems.value) : null
  ));

  const trendItems = computed<TokenUsageItem[]>(() => {
    const source = dimension.value === 'day' ? dimensionData.value : trendData.value;
    const items = source?.items ?? [];
    if (!items.length) {
      return [];
    }
    return fillMissingDays(items, source?.from ?? activeRange.value.from, source?.to ?? activeRange.value.to);
  });

  const consistency = computed(() => checkTotalsConsistency(total.value, dimensionItems.value));
  const extremes = computed(() => pickExtremeDay(trendItems.value));

  const hasAnyData = computed(() => dimensionItems.value.length > 0);
  const scannedRows = computed(() => dimensionData.value?.rows_scanned ?? 0);
  const skippedRows = computed(() => dimensionData.value?.skipped?.rows ?? 0);

  const isEmpty = computed(() => (
    !isLoading.value && !errorMessage.value && !rangeError.value && !hasAnyData.value
  ));

  const emptyReason = computed<'noRows' | 'noRows-but-skipped'>(() => (
    scannedRows.value > 0 ? 'noRows-but-skipped' : 'noRows'
  ));

  const maxRankValue = computed(() => (
    // 用「参与名次」的格子算比例尺：不可归属的合计往往最大，拿它当分母会把所有模型条压扁。
    rankedItems.value.reduce((acc, item) => Math.max(acc, item.total_tokens), 0)
  ));

  const activeRangeText = computed(() => t('settings.tokenUsage.range.captured', {
    from: dimensionData.value?.from ?? activeRange.value.from,
    to: dimensionData.value?.to ?? activeRange.value.to,
  }));

  const filterChips = computed(() => {
    const chips: Array<{ key: 'team' | 'agent'; label: string }> = [];
    if (filterTeamId.value !== null) {
      chips.push({ key: 'team', label: t('settings.tokenUsage.filter.teamChip', { id: filterTeamId.value }) });
    }
    if (filterAgentId.value !== null) {
      chips.push({ key: 'agent', label: t('settings.tokenUsage.filter.agentChip', { id: filterAgentId.value }) });
    }
    return chips;
  });

  const skippedSummary = computed(() => {
    const data = dimensionData.value;
    const skipped = data?.skipped;
    if (!skipped || skipped.rows === 0) {
      return '';
    }
    const scanned = data?.rows_scanned ?? (total.value.count + skipped.rows);
    return t('settings.tokenUsage.note.skippedRows', {
      rows: formatExactCount(scanned, currentLocale.value),
      nullRows: formatExactCount(skipped.null_usage, currentLocale.value),
      invalidRows: formatExactCount(skipped.invalid_usage, currentLocale.value),
      partialRows: formatExactCount(skipped.no_token_fields, currentLocale.value),
    });
  });

  const peakLabel = computed(() => {
    const key = extremes.value.peak?.key;
    return typeof key === 'string' ? shortDayLabel(key) : '-';
  });

  const valleyLabel = computed(() => {
    const key = extremes.value.valley?.key;
    return typeof key === 'string' ? shortDayLabel(key) : '-';
  });

  function describeError(error: unknown): string {
    if (error instanceof Error && error.message && !BROWSER_LEVEL_ERROR.test(error.message)) {
      return error.message;
    }
    return t('settings.tokenUsage.error.fallback');
  }

  let requestToken = 0;

  async function load(): Promise<void> {
    if (rangeError.value) {
      dimensionData.value = null;
      trendData.value = null;
      errorMessage.value = '';
      isLoading.value = false;
      return;
    }

    const token = ++requestToken;
    isLoading.value = true;
    errorMessage.value = '';

    const baseQuery: TokenUsageQuery = {
      groupBy: dimension.value,
      from: activeRange.value.from,
      to: activeRange.value.to,
      teamId: filterTeamId.value,
      agentId: filterAgentId.value,
    };

    try {
      const primary = await getTokenUsage(baseQuery);
      const trend = dimension.value === 'day'
        ? null
        : await getTokenUsage({ ...baseQuery, groupBy: 'day' });

      if (token !== requestToken) {
        return;
      }
      dimensionData.value = primary;
      trendData.value = trend;
    } catch (error) {
      if (token !== requestToken) {
        return;
      }
      dimensionData.value = null;
      trendData.value = null;
      errorMessage.value = describeError(error);
    } finally {
      if (token === requestToken) {
        isLoading.value = false;
      }
    }
  }

  watch([preset, customFrom, customTo, dimension, filterTeamId, filterAgentId], () => {
    void load();
  }, { immediate: true });

  function selectPreset(next: TokenUsageRangePreset): void {
    if (preset.value === next) {
      return;
    }
    preset.value = next;
  }

  function selectDimension(next: TokenUsageDimension, optionsArg?: { resetFilters?: boolean }): void {
    if (dimension.value === next) {
      return;
    }
    dimension.value = next;
    if (optionsArg?.resetFilters) {
      filterTeamId.value = null;
      filterAgentId.value = null;
    }
  }

  function canDrill(item: TokenUsageItem): boolean {
    if (dimension.value === 'team') {
      return typeof item.key === 'number';
    }
    if (dimension.value === 'agent') {
      return typeof item.key === 'number' && item.key >= 0;
    }
    return false;
  }

  function drillLabel(): string {
    return dimension.value === 'team'
      ? t('settings.tokenUsage.rank.drillTeam')
      : t('settings.tokenUsage.rank.drillAgent');
  }

  function drill(item: TokenUsageItem): void {
    if (!canDrill(item)) {
      return;
    }
    const key = Number(item.key);
    if (dimension.value === 'team') {
      filterTeamId.value = key;
      dimension.value = 'agent';
      return;
    }
    if (dimension.value === 'agent') {
      filterAgentId.value = key;
      dimension.value = 'model';
    }
  }

  function clearFilters(): void {
    filterTeamId.value = null;
    filterAgentId.value = null;
  }

  function itemLabel(item: TokenUsageItem): string {
    if (typeof item.label === 'string' && item.label.trim()) {
      return item.label;
    }
    if (typeof item.key === 'string' && item.key) {
      return item.key;
    }
    if (typeof item.key === 'number') {
      return `#${item.key}`;
    }
    return t('common.none');
  }

  /**
   * 该格要挂的归属标记（#549 起细分）：`inferred` / `mixed` / `mixedMostly` / `unresolved`，
   * 没有就返回 `null`。`mixed` 按推算占比再分成「含推算」与「以推算为主」—— 推算占绝大多数时
   * 只说「含推算」会让人以为精确占多数。
   *
   * 只在模型维度生效：其它维度的 `legacy_count` 是「桶里有多少行模型不精确」，语义不同。
   */
  function statusTag(item: TokenUsageItem): ModelStatusBadge | null {
    return isModelDimension.value ? modelStatusBadge(item) : null;
  }

  /** 标记的 CSS 类后缀：`mixedMostly` 复用 `mixed` 的样式（同一族告警色，不新增一套配色）。 */
  function statusTagClass(item: TokenUsageItem): string {
    const tag = statusTag(item);
    if (tag === null) {
      return '';
    }
    return tag === 'mixedMostly' ? 'mixed' : tag;
  }

  /** 该格里有多少行是推算的；`null` = 不需要显示这条说明。 */
  function inferredCount(item: TokenUsageItem): number | null {
    return isModelDimension.value ? inferredRowCount(item) : null;
  }

  /** 标记文案（`推算` / `以推算为主` / `含推算` / `无法解析`）；空串 = 不渲染标记。 */
  function statusTagText(item: TokenUsageItem): string {
    const tag = statusTag(item);
    return tag ? t(`settings.tokenUsage.modelStatus.${tag}`) : '';
  }

  /** 标记的悬浮说明：推算类说「按当前配置推算」，解析失败说「槽位已删/映射不到」。 */
  function statusTagTitle(item: TokenUsageItem): string {
    const tag = statusTag(item);
    if (!tag) {
      return '';
    }
    return t(tag === 'unresolved'
      ? 'settings.tokenUsage.modelStatus.unresolvedTitle'
      : 'settings.tokenUsage.modelStatus.inferredTitle');
  }

  /**
   * 推算说明：`inferred`（全推算）说「全部 N 次为推算」；`mixed` 说「其中 N 次为推算（X%）」。
   * 百分比不是花活：80.2% 与「其中 60,922 次」放一起，才能一眼看出「绝大部分是推算」。
   * 空串 = 不需要渲染。
   */
  function inferredNote(item: TokenUsageItem): string {
    const legacy = inferredCount(item);
    if (legacy === null) {
      return '';
    }
    if (item.status === 'inferred') {
      return t('settings.tokenUsage.modelStatus.inferredNoteAll', { count: exact(legacy) });
    }
    const ratio = inferenceRatio(item);
    const percent = ratio === null ? '' : (ratio * 100).toFixed(1);
    return t('settings.tokenUsage.modelStatus.inferredNote', { count: exact(legacy), percent });
  }

  function rankBarWidth(item: TokenUsageItem): string {
    if (maxRankValue.value <= 0) {
      return '0%';
    }
    const ratio = item.total_tokens / maxRankValue.value;
    return `${Math.max(item.total_tokens > 0 ? 1 : 0, ratio * 100)}%`;
  }

  function exact(value: number): string {
    return formatExactCount(value, currentLocale.value);
  }

  function compact(value: number): string {
    return formatTokenCount(value, currentLocale.value);
  }

  return {
    currentLocale,
    preset,
    customFrom,
    customTo,
    dimension,
    filterTeamId,
    filterAgentId,
    dimensionData,
    trendData,
    isLoading,
    errorMessage,
    activeRange,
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
    maxRankValue,
    activeRangeText,
    filterChips,
    skippedSummary,
    peakLabel,
    valleyLabel,
    load,
    selectPreset,
    selectDimension,
    canDrill,
    drillLabel,
    drill,
    clearFilters,
    itemLabel,
    statusTag,
    statusTagClass,
    statusTagText,
    statusTagTitle,
    inferredCount,
    inferredNote,
    rankBarWidth,
    exact,
    compact,
  };
}
