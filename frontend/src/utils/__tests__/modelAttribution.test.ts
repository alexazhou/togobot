import { describe, expect, it } from 'vitest';
import {
  MOSTLY_INFERRED_RATIO,
  findUnattributable,
  inferenceRatio,
  inferredRowCount,
  isUnattributable,
  modelStatusBadge,
  modelStatusTag,
  rankedModelItems,
} from '../tokenUsage/modelAttribution';
import type { TokenUsageItem, TokenUsageModelStatus } from '../../api/stats';

/**
 * #548：「按模型」归属质量的展示口径（纯函数）。
 *
 * 这里钉的是三条产品规则，组件层只负责把它们画出来：
 * 1. `unattributable` 不是模型 ⇒ 不参与名次，单独取出；
 * 2. `inferred` / `mixed` 必须能被标成「推算」并给出推算条数；
 * 3. `exact` / 缺失 / 未知取值 ⇒ **不加标记**（精确是默认语义，不刷屏、也不误标）。
 */
function item(
  key: string,
  status: TokenUsageModelStatus | undefined,
  options: { total?: number; count?: number; legacy?: number } = {},
): TokenUsageItem {
  const count = options.count ?? 10;
  const total = options.total ?? 1000;
  return {
    key,
    label: key,
    prompt_tokens: total,
    completion_tokens: 0,
    total_tokens: total,
    count,
    legacy_count: options.legacy ?? 0,
    ...(status === undefined ? {} : { status }),
  };
}

describe('#548 模型归属展示口径', () => {
  it('只有 unattributable 被判为「不可归属」，精确/推算/无法解析都不算', () => {
    expect(isUnattributable(item('__unattributable__', 'unattributable'))).toBe(true);
    expect(isUnattributable(item('m@p', 'exact'))).toBe(false);
    expect(isUnattributable(item('m@p', 'inferred'))).toBe(false);
    expect(isUnattributable(item('__unresolved__:primary@system', 'unresolved'))).toBe(false);
    expect(isUnattributable(item('m@p', undefined))).toBe(false);
  });

  it('名次序列摘掉不可归属，其余顺序原样保留（后端已按用量降序，前端不重排）', () => {
    const items = [
      item('__unattributable__', 'unattributable', { total: 9000 }),
      item('a@p', 'mixed', { total: 5000 }),
      item('b@p', 'inferred', { total: 300 }),
      item('c@p', 'exact', { total: 20 }),
    ];

    expect(rankedModelItems(items).map((row) => row.key)).toEqual(['a@p', 'b@p', 'c@p']);
  });

  it('不可归属能被单独取出；列表里没有时返回 null（不是 undefined）', () => {
    const withIt = [item('a@p', 'exact'), item('__unattributable__', 'unattributable')];
    expect(findUnattributable(withIt)?.key).toBe('__unattributable__');
    expect(findUnattributable([item('a@p', 'exact')])).toBeNull();
  });

  it('标记只给 inferred / mixed / unresolved；exact 与缺失不加标记', () => {
    expect(modelStatusTag('inferred')).toBe('inferred');
    expect(modelStatusTag('mixed')).toBe('mixed');
    expect(modelStatusTag('unresolved')).toBe('unresolved');
    expect(modelStatusTag('exact')).toBeNull();
    expect(modelStatusTag('unattributable')).toBeNull();
    expect(modelStatusTag(undefined)).toBeNull();
  });

  it('推算条数只在 inferred / mixed 上给，且 legacy_count 为 0 时不编一个「0 次」出来', () => {
    expect(inferredRowCount(item('a@p', 'mixed', { count: 100, legacy: 42 }))).toBe(42);
    expect(inferredRowCount(item('a@p', 'inferred', { count: 7, legacy: 7 }))).toBe(7);
    expect(inferredRowCount(item('a@p', 'mixed', { count: 100, legacy: 0 }))).toBeNull();
    expect(inferredRowCount(item('a@p', 'exact', { count: 100, legacy: 0 }))).toBeNull();
    expect(inferredRowCount(item('__unresolved__:x@system', 'unresolved', { count: 5, legacy: 5 }))).toBeNull();
  });

  // 变异哨兵：若有人把「不可归属」也塞回名次，上面第一条与这条会同时红。
  it('全列表只有不可归属时，名次序列为空（界面因此不会画出任何「模型」）', () => {
    const items = [item('__unattributable__', 'unattributable')];
    expect(rankedModelItems(items)).toEqual([]);
    expect(findUnattributable(items)?.key).toBe('__unattributable__');
  });
});

describe('#549 推算占比细分与空桶', () => {
  it('mixed 按推算占比分成「以推算为主」与「含推算」两侧', () => {
    const mostly = item('a@p', 'mixed', { count: 75_994, legacy: 60_922 }); // 80.2%
    const partly = item('b@p', 'mixed', { count: 100, legacy: 3 }); // 3.0%
    expect(modelStatusBadge(mostly)).toBe('mixedMostly');
    expect(modelStatusBadge(partly)).toBe('mixed');
  });

  it('阈值边界：恰好 50% 算「绝大部分」，49% 不算（判据落在 0.5 这条线上）', () => {
    expect(MOSTLY_INFERRED_RATIO).toBe(0.5);
    expect(modelStatusBadge(item('a@p', 'mixed', { count: 100, legacy: 50 }))).toBe('mixedMostly');
    expect(modelStatusBadge(item('b@p', 'mixed', { count: 100, legacy: 49 }))).toBe('mixed');
  });

  it('inferred / unresolved / exact / 缺失 的 badge 各自正确', () => {
    expect(modelStatusBadge(item('a@p', 'inferred', { count: 30, legacy: 30 }))).toBe('inferred');
    expect(modelStatusBadge(item('__unresolved__:x@system', 'unresolved', { count: 5, legacy: 5 }))).toBe('unresolved');
    expect(modelStatusBadge(item('a@p', 'exact'))).toBeNull();
    expect(modelStatusBadge(item('__unattributable__', 'unattributable'))).toBeNull();
    expect(modelStatusBadge(item('a@p', undefined))).toBeNull();
  });

  it('推算占比只在 inferred / mixed 上给，且 count 为 0 时不除零', () => {
    expect(inferenceRatio(item('a@p', 'mixed', { count: 75_994, legacy: 60_922 }))).toBeCloseTo(0.8018, 3);
    expect(inferenceRatio(item('a@p', 'inferred', { count: 30, legacy: 30 }))).toBe(1);
    expect(inferenceRatio(item('a@p', 'exact', { count: 10, legacy: 0 }))).toBeNull();
    expect(inferenceRatio(item('a@p', 'mixed', { count: 0, legacy: 0 }))).toBeNull();
  });

  it('不可归属为 0 次 / 0 token 的空壳按不存在处理（不留空块）', () => {
    const shell = item('__unattributable__', 'unattributable', { count: 0, total: 0, legacy: 0 });
    expect(findUnattributable([shell])).toBeNull();

    const leftover = item('__unattributable__', 'unattributable', { count: 43_394, legacy: 43_394 });
    expect(findUnattributable([leftover])?.key).toBe('__unattributable__');
  });
});
