import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { TokenUsageBucket, TokenUsageItem, TokenUsageResponse } from '../../api/stats';

/**
 * #549：手机端「按模型」与 PC 同一套口径（这一屏是 Operator 最初截图那屏）。
 *
 * 判据直接对着「用户能看见什么」钉：① 名次里没有不可归属；② 推算占 80% 时必须写「以推算为主」
 * 并给百分比；③ 空桶（#549 真实读数只有两格）时不留空壳块；④ 精确行不挂标记。
 * 与 PC 那份刻意分开写：只改一端时这里会红，不会被「同源实现」掩盖。
 */
const getTokenUsage = vi.fn();

vi.mock('../../api/stats', () => ({
  getTokenUsage: (...args: unknown[]) => getTokenUsage(...args),
}));

const TokenUsagePanel = (await import('../components/settings/panels/TokenUsagePanel.vue')).default;

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', fallbackLocale: 'zh-CN', messages: { 'zh-CN': zhCN, en } });
}

function bucket(overrides: Partial<TokenUsageBucket> = {}): TokenUsageBucket {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, count: 0, legacy_count: 0, ...overrides };
}

/** #549 真实读数（30 天窗口）+ 合成一格 `exact`（真实库无此态）。 */
const REAL_ITEMS: TokenUsageItem[] = [
  {
    key: 'deepseek-v4.1-flash@aigateway',
    label: 'deepseek-v4.1-flash@aigateway',
    ...bucket({ total_tokens: 11_723_314_052, count: 75_994, legacy_count: 60_922 }),
    status: 'mixed',
  },
  {
    key: 'glm-5.3-flash@aigateway',
    label: 'glm-5.3-flash@aigateway',
    ...bucket({ total_tokens: 407_653, count: 30, legacy_count: 30 }),
    status: 'inferred',
  },
];

const ITEMS_WITH_LEFTOVER: TokenUsageItem[] = [
  ...REAL_ITEMS,
  {
    key: 'claude-sonnet-4@anthropic',
    label: 'claude-sonnet-4@anthropic',
    ...bucket({ total_tokens: 196_000_000, count: 11_240, legacy_count: 0 }),
    status: 'exact',
  },
  {
    key: '__unattributable__',
    label: '不可归属（历史：成员记录已缺失）',
    ...bucket({ total_tokens: 6_676_182_760, count: 43_394, legacy_count: 43_394 }),
    status: 'unattributable',
  },
];

const TEAM_ITEMS: TokenUsageItem[] = [
  { key: 2, label: '总部', ...bucket({ total_tokens: 4_000, count: 10, legacy_count: 10 }) },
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
    from: '2026-11-13',
    to: '2026-12-13',
    filters: { team_id: null, agent_id: null },
    total,
    items,
    skipped: { rows: 0, null_usage: 0, invalid_usage: 0, no_token_fields: 0 },
    rows_scanned: items.reduce((acc, it) => acc + it.count, 0),
    elapsed_ms: 9,
  };
}

const DAY_ITEMS: TokenUsageItem[] = [
  { key: '2026-12-11', label: '2026-12-11', ...bucket({ total_tokens: 1000, count: 3 }) },
  { key: '2026-12-12', label: '2026-12-12', ...bucket({ total_tokens: 2000, count: 5 }) },
  { key: '2026-12-13', label: '2026-12-13', ...bucket({ total_tokens: 1500, count: 4 }) },
];

beforeEach(() => {
  getTokenUsage.mockReset();
  getTokenUsage.mockImplementation(async (query: { groupBy: string }) => {
    switch (query.groupBy) {
      case 'model':
        return response('model', REAL_ITEMS);
      case 'team':
        return response('team', TEAM_ITEMS);
      default:
        return response('day', DAY_ITEMS);
    }
  });
});

async function mountOnModel(items: TokenUsageItem[] = REAL_ITEMS) {
  getTokenUsage.mockImplementation(async (query: { groupBy: string }) => {
    switch (query.groupBy) {
      case 'model':
        return response('model', items);
      case 'team':
        return response('team', TEAM_ITEMS);
      default:
        return response('day', DAY_ITEMS);
    }
  });
  const wrapper = mount(TokenUsagePanel, { global: { plugins: [makeI18n()] } });
  await flushPromises();
  await wrapper.findAll('.mx-segmented__item').find((button) => button.text() === '按模型')!.trigger('click');
  await flushPromises();
  return wrapper;
}

describe('#549 手机端按模型：推算占比与空桶', () => {
  it('真实读数两格：不出现不可归属块，也不留空壳', async () => {
    const wrapper = await mountOnModel();

    expect(wrapper.findAll('.mx-rank__row').length).toBe(2);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('成员已删除');
  });

  it('推算占 80.2%：标「以推算为主」并写出「其中 60,922 次为推算（80.2%）」', async () => {
    const wrapper = await mountOnModel();

    const deepseek = wrapper.findAll('.mx-rank__row').find(
      (row) => row.find('.mx-rank__label').text() === 'deepseek-v4.1-flash@aigateway',
    )!;

    expect(deepseek.find('[data-test="model-status-tag"]').text()).toBe('以推算为主');
    const note = deepseek.find('[data-test="model-inferred-note"]').text();
    expect(note).toContain('60,922');
    expect(note).toContain('80.2%');
  });

  it('全推算格说「全部 30 次为推算」', async () => {
    const wrapper = await mountOnModel();

    const glm = wrapper.findAll('.mx-rank__row').find(
      (row) => row.find('.mx-rank__label').text() === 'glm-5.3-flash@aigateway',
    )!;
    expect(glm.find('[data-test="model-status-tag"]').text()).toBe('推算');
    expect(glm.find('[data-test="model-inferred-note"]').text()).toContain('全部 30 次为推算');
  });

  it('残留不可归属时单列并换新成因文案；精确行不挂标记', async () => {
    const wrapper = await mountOnModel(ITEMS_WITH_LEFTOVER);

    expect(wrapper.findAll('.mx-rank__row').length).toBe(3);
    const block = wrapper.find('[data-test="model-unattributable"]');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain('成员记录已缺失');
    expect(block.text()).not.toContain('成员已删除');

    const exact = wrapper.findAll('.mx-rank__row').find(
      (row) => row.find('.mx-rank__label').text() === 'claude-sonnet-4@anthropic',
    )!;
    expect(exact.find('[data-test="model-status-tag"]').exists()).toBe(false);
  });

  it('切到「按团队」后，不可归属块与推算说明都不再出现（不串维度）', async () => {
    const wrapper = await mountOnModel(ITEMS_WITH_LEFTOVER);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(true);

    await wrapper.findAll('.mx-segmented__item').find((button) => button.text() === '按团队')!.trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-status-tag"]').exists()).toBe(false);
  });
});
