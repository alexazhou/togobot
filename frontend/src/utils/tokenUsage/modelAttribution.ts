import type { TokenUsageItem, TokenUsageModelStatus } from '../../api/stats';

/**
 * 「按模型」维度的归属质量展示逻辑（#548 起， #549 扩）。
 *
 * 后端在 `group_by=model` 时给每格一个 `status`：`exact` / `inferred` / `mixed` /
 * `unresolved` / `unattributable`。这里只做**展示口径**的纯函数，PC 与手机两端共用同一份，
 * 避免两端各写一套判断后慢慢漂移。
 *
 * 硬规则（对应任务单目标 2/3/4）：
 * - 推算（`inferred` / `mixed`）必须与精确值**可区分**，且要能说出「其中多少次是推算」；
 * - 推算占**绝大部分**时必须说「以推算为主」，不能一句「含推算」让人以为精确占多数（#549）；
 * - `unattributable` **不是模型**，不参与名次、单独展示，空壳格不渲染；
 * - `unresolved` 只能如实标「无法解析」，不得回填成模型名。
 */

/** 标记形态：`mixedMostly` = `mixed` 但推算占绝大多数（措辞必须更强）。 */
export type ModelStatusBadge = 'inferred' | 'mixedMostly' | 'mixed' | 'unresolved';

/**
 * 「绝大部分是推算」的判据：推算行数占比 ≥ 50%。
 * 50% 这条线的依据是语义边界（一半以上就不再是「含一点推算」），不是拟合出来的数；
 * 实测样本 #549 的 `deepseek` 格是 80.2%，无论阈值取 0.5 还是 0.8 都落在「以推算为主」。
 */
export const MOSTLY_INFERRED_RATIO = 0.5;

/** 该格是否是「不可归属的历史记录」（一批无法归属到模型的行的合计，不是模型）。 */
export function isUnattributable(item: TokenUsageItem): boolean {
  return item.status === 'unattributable';
}

/** 参与名次的格子：保留接口给的顺序（已按用量降序），只摘掉「不可归属」。 */
export function rankedModelItems(items: TokenUsageItem[]): TokenUsageItem[] {
  return items.filter((item) => !isUnattributable(item));
}

/**
 * 单独的「不可归属（历史）」条目；没有就是 `null`。
 *
 * **空壳格按不存在处理**（#549 目标 3）：`count` 与 `total_tokens` 都是 0 的不可归属条目
 * 不渲染成一个「0 次 / 0 token」的块 —— 归并后该桶本来就应该消失，不该留个空壳框。
 */
export function findUnattributable(items: TokenUsageItem[]): TokenUsageItem | null {
  const found = items.find(isUnattributable) ?? null;
  if (found === null) {
    return null;
  }
  if (found.count <= 0 && found.total_tokens <= 0) {
    return null;
  }
  return found;
}

/** 推算行占比（0..1）；非 `inferred` / `mixed`、或 `count` 为 0 时返回 `null`。 */
export function inferenceRatio(item: TokenUsageItem): number | null {
  if (item.status !== 'inferred' && item.status !== 'mixed') {
    return null;
  }
  if (item.count <= 0) {
    return null;
  }
  const ratio = item.legacy_count / item.count;
  if (!Number.isFinite(ratio)) {
    return null;
  }
  return Math.min(1, Math.max(0, ratio));
}

/** 状态 → 基础标记（不含「绝大部分」细分）；`exact` / 缺失 / 未知一律不加标记。 */
export function modelStatusTag(
  status: TokenUsageModelStatus | undefined,
): 'inferred' | 'mixed' | 'unresolved' | null {
  if (status === 'inferred' || status === 'mixed' || status === 'unresolved') {
    return status;
  }
  return null;
}

/** 该格最终要挂的标记形态（`mixed` 会按推算占比分成 `mixed` / `mixedMostly`）。 */
export function modelStatusBadge(item: TokenUsageItem): ModelStatusBadge | null {
  const tag = modelStatusTag(item.status);
  if (tag === null) {
    return null;
  }
  if (tag !== 'mixed') {
    return tag;
  }
  const ratio = inferenceRatio(item);
  return ratio !== null && ratio >= MOSTLY_INFERRED_RATIO ? 'mixedMostly' : 'mixed';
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
