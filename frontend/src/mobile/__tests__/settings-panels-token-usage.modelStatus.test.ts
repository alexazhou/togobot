import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { TokenUsageBucket, TokenUsageItem, TokenUsageResponse } from '../../api/stats';

/**
 * #548：手机端「按模型」与 PC 同一套口径。
 *
 * 这一屏是 Operator 亲自截图报的那个（槽位名 + 「未设置」混在排行榜里），所以判据直接对着截图上的
 * 三样东西钉：① 名次里不许有「不可归属」；② 推算要有标记且说得出条数；③ 精确行不许挂标记。
 * 与 PC 那份测试刻意分开写：两端如果真的漂了（只改一端），这里会红，而不是被「同源实现」掩盖。
 */
const getTokenUsage = vi.fn();

vi.mock('../../api/stats', () => ({
  getTokenUsage: (...args: unknown[]) => getTokenUsage(...args),
}));

const TokenUsagePanel = (await import('../components/settings/panels/TokenUsagePanel.vue')).default;

function makeI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
}

function bucket(overrides: Partial<TokenUsageBucket> = {}): TokenUsageBucket {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, count: 0, legacy_count: 0, ...overrides };
}

const MODEL_ITEMS: TokenUsageItem[] = [
  {
    key: '__unattributable__',
    label: '不可归属（历史：成员已删除或无模型记录）',
    ...bucket({ total_tokens: 6_676_182_760, count: 43_394, legacy_count: 43_394 }),
    status: 'unattributable',
  },
  {
    key: 'deepseek-v4.1-flash@aigateway',
    label: 'deepseek-v4.1-flash@aigateway',
    ...bucket({ total_tokens: 5_047_131_292, count: 32_600, legacy_count: 17_528 }),
    status: 'mixed',
  },
  {
    key: 'glm-5.3-flash@aigateway',
    label: 'glm-5.3-flash@aigateway',
    ...bucket({ total_tokens: 407_653, count: 30, legacy_count: 30 }),
    status: 'inferred',
  },
  {
    key: 'claude-sonnet-4@anthropic',
    label: 'claude-sonnet-4@anthropic',
    ...bucket({ total_tokens: 28_000, count: 9, legacy_count: 0 }),
    status: 'exact',
  },
];

function response(groupBy: 'day' | 'team' | 'agent' | 'model', items: TokenUsageItem[]): TokenUsageResponse {
  const total = items.reduce<TokenUsageBucket>(
    (acc, it) => ({
      prompt_tokens: acc.prompt_tokens + it.prompt_tokens,
      completion_tokens: acc.completion_tokens + it.completion_tokens,
      total_tokens: acc.total_tokens + it.total_tokens,
      count: acc.count + it.count,
      legacy_count: acc.legacy_count + it.legacy_count,
    }),
    bucket(),
  );
  return {
    success: true,
    group_by: groupBy,
    from: '2026-12-01',
    to: '2026-12-03',
    filters: { team_id: null, agent_id: null },
    total,
    items,
    skipped: { rows: 0, null_usage: 0, invalid_usage: 0, no_token_fields: 0 },
    rows_scanned: items.reduce((acc, it) => acc + it.count, 0),
    elapsed_ms: 9,
  };
}

const DAY_ITEMS: TokenUsageItem[] = [
  { key: '2026-12-01', label: '2026-12-01', ...bucket({ total_tokens: 1000, count: 3 }) },
  { key: '2026-12-02', label: '2026-12-02', ...bucket({ total_tokens: 2000, count: 5 }) },
  { key: '2026-12-03', label: '2026-12-03', ...bucket({ total_tokens: 1500, count: 4 }) },
];

const TEAM_ITEMS: TokenUsageItem[] = [
  { key: 2, label: '总部', ...bucket({ total_tokens: 4_000, count: 10, legacy_count: 10 }) },
];

beforeEach(() => {
  getTokenUsage.mockReset();
  getTokenUsage.mockImplementation(async (query: { groupBy: string }) => {
    switch (query.groupBy) {
      case 'model':
        return response('model', MODEL_ITEMS);
      case 'team':
        return response('team', TEAM_ITEMS);
      default:
        return response('day', DAY_ITEMS);
    }
  });
});

async function mountOnModel() {
  const wrapper = mount(TokenUsagePanel, { global: { plugins: [makeI18n()] } });
  await flushPromises();
  await wrapper.findAll('.mx-segmented__item').find((button) => button.text() === '按模型')!.trigger('click');
  await flushPromises();
  return wrapper;
}

describe('#548 手机端按模型：精确 / 推算 / 不可归属', () => {
  it('名次里没有「不可归属」，它单独一块出现在排行下方', async () => {
    const wrapper = await mountOnModel();

    const names = wrapper.findAll('.mx-rank__label').map((node) => node.text());
    expect(names).toEqual([
      'deepseek-v4.1-flash@aigateway',
      'glm-5.3-flash@aigateway',
      'claude-sonnet-4@anthropic',
    ]);
    expect(wrapper.findAll('.mx-rank__row').length).toBe(3);

    const block = wrapper.find('[data-test="model-unattributable"]');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain('不可归属（历史：成员已删除或无模型记录）');
    expect(block.text()).toContain('43,394 次');
    expect(block.text()).toContain('不参与排名');
  });

  it('mixed / inferred 有「推算」标记 + 推算条数；exact 没有标记', async () => {
    const wrapper = await mountOnModel();

    const rows = wrapper.findAll('.mx-rank__row');
    const byLabel = (label: string) => rows.find((row) => row.find('.mx-rank__label').text() === label)!;

    const mixed = byLabel('deepseek-v4.1-flash@aigateway');
    expect(mixed.find('[data-test="model-status-tag"]').text()).toBe('含推算');
    expect(mixed.find('[data-test="model-inferred-note"]').text()).toContain('其中 17,528 次为推算');

    const inferred = byLabel('glm-5.3-flash@aigateway');
    expect(inferred.find('[data-test="model-status-tag"]').text()).toBe('推算');

    const exact = byLabel('claude-sonnet-4@anthropic');
    expect(exact.find('[data-test="model-status-tag"]').exists()).toBe(false);

    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(true);
  });

  it('切到「按团队」后，不可归属块与推算说明都不再出现（不串维度）', async () => {
    const wrapper = await mountOnModel();
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(true);

    await wrapper.findAll('.mx-segmented__item').find((button) => button.text() === '按团队')!.trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-status-tag"]').exists()).toBe(false);
    expect(wrapper.findAll('.mx-rank__row').length).toBe(1);
  });
});
