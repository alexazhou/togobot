import type { TokenUsageItem, TokenUsageModelStatus } from '../../api/stats';

/**
 * 「按模型」维度的归属质量展示逻辑（#548）。
 *
 * 后端在 `group_by=model` 时给每格一个 `status`：`exact` / `inferred` / `mixed` /
 * `unresolved` / `unattributable`。这里只做**展示口径**的纯函数，PC 与手机两端共用同一份，
 * 避免两端各写一套判断后慢慢漂移。
 *
 * 硬规则（对应任务单目标 2/3/4）：
 * - 推算（`inferred` / `mixed`）必须与精确值**可区分**，且要能说出「其中多少次是推算」；
 * - `unattributable` **不是模型**，不参与名次、单独展示；
 * - `unresolved` 只能如实标「无法解析」，不得回填成模型名。
 */

/** 该格是否是「不可归属的历史记录」（一批无法归属到模型的行的合计，不是模型）。 */
export function isUnattributable(item: TokenUsageItem): boolean {
  return item.status === 'unattributable';
}

/** 参与名次的格子：保留接口给的顺序（已按用量降序），只摘掉「不可归属」。 */
export function rankedModelItems(items: TokenUsageItem[]): TokenUsageItem[] {
  return items.filter((item) => !isUnattributable(item));
}

/** 单独的「不可归属（历史）」条目；列表里没有就是 `null`。 */
export function findUnattributable(items: TokenUsageItem[]): TokenUsageItem | null {
  return items.find(isUnattributable) ?? null;
}

/**
 * 需要加标记的状态 → i18n key 后缀。
 * `exact`（精确）、缺失、未知取值都返回 `null` —— **不加标记**（精确是默认语义，不刷屏）。
 */
export function modelStatusTag(
  status: TokenUsageModelStatus | undefined,
): 'inferred' | 'mixed' | 'unresolved' | null {
  if (status === 'inferred' || status === 'mixed' || status === 'unresolved') {
    return status;
  }
  return null;
}

/**
 * 该格里「推算行」的条数：只有 `inferred` / `mixed` 才有推算成分。
 * 返回 `null` = 不需要渲染「其中 N 次为推算」。
 */
export function inferredRowCount(item: TokenUsageItem): number | null {
  if (item.status !== 'inferred' && item.status !== 'mixed') {
    return null;
  }
  return item.legacy_count > 0 ? item.legacy_count : null;
}
