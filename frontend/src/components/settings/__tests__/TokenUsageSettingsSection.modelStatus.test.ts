import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import i18n from '../../../i18n';
import TokenUsageSettingsSection from '../tokenUsage/TokenUsageSettingsSection.vue';
import { getTokenUsage, type TokenUsageBucket, type TokenUsageItem, type TokenUsageResponse } from '../../../api/stats';

/**
 * #548：PC「按模型」要能区分精确 / 推算，并且「不可归属（历史）」不许冒充模型。
 *
 * 判据都钉在**产物 DOM** 上（不是源码里有几个 if）：
 * 1. 名次序列里没有不可归属那一格（那条不能出现在 `ol.tu-rank` 里）；
 * 2. 它单独出现在 `[data-test=model-unattributable]` 里，带自己的计数与说明；
 * 3. `mixed` / `inferred` 有「推算」标记 + 「其中 N 次为推算」；`exact` 一个标记都没有；
 * 4. `unresolved` 有「无法解析」标记；
 * 5. 比例尺按「参与名次」的模型算：不可归属最大也不该把所有模型条压扁。
 */
vi.mock('../../../api/stats', () => ({
  getTokenUsage: vi.fn(),
}));

const getTokenUsageMock = vi.mocked(getTokenUsage);

function bucket(overrides: Partial<TokenUsageBucket> = {}): TokenUsageBucket {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, count: 0, legacy_count: 0, ...overrides };
}

/** 夹具照 #548 真实响应抄（真实数值来自阿张的 `548-after.json`）。 */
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
  {
    key: '__unresolved__:primary@system',
    label: '无法解析（历史槽位 primary@system）',
    ...bucket({ total_tokens: 12_000, count: 3, legacy_count: 3 }),
    status: 'unresolved',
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
    elapsed_ms: 12,
  };
}

const DAY_ITEMS: TokenUsageItem[] = [
  { key: '2026-12-01', label: '2026-12-01', ...bucket({ total_tokens: 1000, count: 3 }) },
  { key: '2026-12-02', label: '2026-12-02', ...bucket({ total_tokens: 2000, count: 5 }) },
  { key: '2026-12-03', label: '2026-12-03', ...bucket({ total_tokens: 1500, count: 4 }) },
];

const TEAM_ITEMS: TokenUsageItem[] = [
  { key: 2, label: '总部', ...bucket({ total_tokens: 4_000, count: 10, legacy_count: 10 }) },
  { key: 5, label: '体验部', ...bucket({ total_tokens: 500, count: 2, legacy_count: 2 }) },
];

const wrappers: Array<{ unmount: () => void }> = [];

async function mountOnModel() {
  const wrapper = mount(TokenUsageSettingsSection, {
    props: { breadcrumbItems: [] },
    global: { plugins: [i18n] },
  });
  wrappers.push(wrapper);
  await flushPromises();
  await wrapper.findAll('.tu-segmented__item').find((button) => button.text() === '按模型')!.trigger('click');
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  getTokenUsageMock.mockImplementation(async (query) => {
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

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe('#548 PC 按模型：精确 / 推算 / 不可归属', () => {
  it('名次序列里没有「不可归属」，它单独一块出现', async () => {
    const wrapper = await mountOnModel();

    const rankNames = wrapper.findAll('.tu-rank__label').map((node) => node.text());
    expect(rankNames).toEqual([
      'deepseek-v4.1-flash@aigateway',
      'glm-5.3-flash@aigateway',
      'claude-sonnet-4@anthropic',
      '无法解析（历史槽位 primary@system）',
    ]);
    expect(rankNames.join(' ')).not.toContain('不可归属');

    const block = wrapper.find('[data-test="model-unattributable"]');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain('不可归属（历史：成员已删除或无模型记录）');
    expect(block.text()).toContain('43,394 次');
    // 名次序列里也不能偷偷再出一条同名行（防止「摘了一个又复制了一个」）
    expect(wrapper.findAll('.tu-rank__row').length).toBe(4);
  });

  it('mixed / inferred 有「推算」标记且给出推算条数，exact 一个标记都没有', async () => {
    const wrapper = await mountOnModel();

    const rows = wrapper.findAll('.tu-rank__row');
    const byLabel = (label: string) => rows.find((row) => row.find('.tu-rank__label').text() === label)!;

    const mixed = byLabel('deepseek-v4.1-flash@aigateway');
    expect(mixed.find('[data-test="model-status-tag"]').text()).toBe('含推算');
    expect(mixed.find('[data-test="model-inferred-note"]').text()).toContain('其中 17,528 次为推算');

    const inferred = byLabel('glm-5.3-flash@aigateway');
    expect(inferred.find('[data-test="model-status-tag"]').text()).toBe('推算');
    expect(inferred.find('[data-test="model-inferred-note"]').text()).toContain('其中 30 次为推算');

    const exact = byLabel('claude-sonnet-4@anthropic');
    expect(exact.find('[data-test="model-status-tag"]').exists()).toBe(false);
    expect(exact.find('[data-test="model-inferred-note"]').exists()).toBe(false);
  });

  it('unresolved 如实标「无法解析」，且没有把原始槽位名当模型名展示', async () => {
    const wrapper = await mountOnModel();

    const row = wrapper.findAll('.tu-rank__row').find(
      (node) => node.find('.tu-rank__label').text().includes('无法解析'),
    )!;
    expect(row.find('[data-test="model-status-tag"]').text()).toBe('无法解析');
    expect(row.find('[data-test="model-status-tag"]').attributes('title')).toContain('槽位');
    // 槽位名只能出现在 label 的解释里，不能被当成模型 key 展示成「primary@system」这样的模型
    expect(row.find('.tu-rank__label').text()).not.toBe('primary@system');
  });

  it('比例尺按参与名次的模型算：不可归属最大也不会把其它模型条压成 1%', async () => {
    const wrapper = await mountOnModel();

    const mixed = wrapper.findAll('.tu-rank__row').find(
      (node) => node.find('.tu-rank__label').text() === 'deepseek-v4.1-flash@aigateway',
    )!;
    const width = mixed.find('.tu-rank__bar-fill').attributes('style') ?? '';
    // 5,047,131,292 是名次里的最大值 ⇒ 满格；若错把 6,676,182,760 当分母会是 ~75%
    expect(width).toContain('100%');
  });

  it('模型维度有推算口径说明；切到「按团队」后说明与不可归属块都消失（不串维度）', async () => {
    const wrapper = await mountOnModel();
    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(true);

    await wrapper.findAll('.tu-segmented__item').find((button) => button.text() === '按团队')!.trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
    expect(wrapper.findAll('.tu-rank__row').length).toBe(2);
    // 团队维度的 legacy_count 语义不同，不能被套上「推算」标记
    expect(wrapper.find('[data-test="model-status-tag"]').exists()).toBe(false);
  });
});
