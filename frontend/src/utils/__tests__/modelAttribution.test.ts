import { describe, expect, it } from 'vitest';
import {
  findUnattributable,
  inferredRowCount,
  isUnattributable,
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
