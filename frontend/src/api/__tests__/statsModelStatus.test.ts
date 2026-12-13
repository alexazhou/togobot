import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearGlobalRequestError, showTokenDialog } from '../../appUiState';
import { clearToken } from '../../authStore';
import { getTokenUsage } from '../stats';

/**
 * #548：`items[].status` 必须原样带进前端类型（否则界面永远看不出「这一格是推算的」）。
 *
 * 这条断言很便宜但很关键：`getTokenUsage` 是**手写映射**，漏一个字段不报错、不告警，
 * 只会让「精确 / 推算」的区分静默消失（#733 那类「走兜底还是走真实字段」的坑）。
 */
function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function payload(items: unknown[]): Record<string, unknown> {
  return {
    success: true,
    group_by: 'model',
    from: '2026-12-01',
    to: '2026-12-03',
    filters: { team_id: null, agent_id: null },
    total: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, count: 2, legacy_count: 1 },
    items,
    skipped: { rows: 0, null_usage: 0, invalid_usage: 0, no_token_fields: 0 },
    rows_scanned: 2,
    elapsed_ms: 7,
  };
}

function item(key: string, status?: unknown): Record<string, unknown> {
  return {
    key,
    label: key,
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    count: 2,
    legacy_count: 1,
    ...(status === undefined ? {} : { status }),
  };
}

async function fetchWith(items: unknown[]) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(payload(items)));
  return getTokenUsage({ groupBy: 'model', from: '2026-12-01', to: '2026-12-03' });
}

afterEach(() => {
  vi.restoreAllMocks();
  clearGlobalRequestError();
  clearToken();
  showTokenDialog.value = false;
});

describe('#548 stats api：模型归属状态透传', () => {
  it('五种取值原样透传（exact / inferred / mixed / unresolved / unattributable）', async () => {
    const data = await fetchWith([
      item('a@p', 'exact'),
      item('b@p', 'inferred'),
      item('c@p', 'mixed'),
      item('__unresolved__:x@system', 'unresolved'),
      item('__unattributable__', 'unattributable'),
    ]);

    expect(data.items.map((row) => row.status)).toEqual([
      'exact',
      'inferred',
      'mixed',
      'unresolved',
      'unattributable',
    ]);
  });

  it('字段缺失（其它维度 / 旧后端）与未知取值都映射成 undefined —— 不猜、也不误标成精确', async () => {
    const data = await fetchWith([item('a@p'), item('b@p', 'bogus-status'), item('c@p', 42)]);

    expect(data.items.map((row) => row.status)).toEqual([undefined, undefined, undefined]);
  });
});
