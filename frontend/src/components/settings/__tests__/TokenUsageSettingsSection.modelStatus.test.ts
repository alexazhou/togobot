import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import i18n from '../../../i18n';
import TokenUsageSettingsSection from '../tokenUsage/TokenUsageSettingsSection.vue';
import { getTokenUsage, type TokenUsageBucket, type TokenUsageItem, type TokenUsageResponse } from '../../../api/stats';

/**
 * #548 / #549：PC「按模型」的归属质量展示。
 *
 * 判据钉在**产物 DOM** 上（不是源码里有几个 if）：
 * 1. 名次序列里没有不可归属那一格；它单独出现（带自己的计数与说明），0 行时**不留空壳框**；
 * 2. 推算占**绝大多数**时措辞必须更强（「以推算为主」+ 百分比），不能只说「含推算」；
 * 3. 全推算格说「全部 N 次为推算」；`exact` 一个标记都没有；`unresolved` 标「无法解析」；
 * 4. 比例尺按「参与名次」的模型算：不可归属最大也不该把所有模型条压扁；
 * 5. 非模型维度不串这套标记。
 */
vi.mock('../../../api/stats', () => ({
  getTokenUsage: vi.fn(),
}));

const getTokenUsageMock = vi.mocked(getTokenUsage);

function bucket(overrides: Partial<TokenUsageBucket> = {}): TokenUsageBucket {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, count: 0, legacy_count: 0, ...overrides };
}

/**
 * 夹具照 #549 真实读数（30 天窗口）+ 两格合成：
 * - `deepseek-v4.1-flash@aigateway` 11,723,314,052 / 75,994 行 / 60,922 推算 = 80.2% → `mixed` 但「以推算为主」
 * - `glm-5.3-flash@aigateway` 407,653 / 30 / 30 → `inferred`（全推算）
 * - 另加一格低占比 `mixed`（3/100 = 3.0%）钉住「含推算」这侧措辞
 * - `exact` 与 `unresolved` 真实库无样本，是合成的（报告边界里已写明）
 */
const MODEL_ITEMS: TokenUsageItem[] = [
  {
    key: 'deepseek-v4.1-flash@aigateway',
    label: 'deepseek-v4.1-flash@aigateway',
    ...bucket({ total_tokens: 11_723_314_052, count: 75_994, legacy_count: 60_922 }),
    status: 'mixed',
  },
  {
    key: 'claude-sonnet-4@anthropic',
    label: 'claude-sonnet-4@anthropic',
    ...bucket({ total_tokens: 196_000_000, count: 11_240, legacy_count: 0 }),
    status: 'exact',
  },
  {
    key: '__unresolved__:legacy-slot@system',
    label: '无法解析（历史槽位 legacy-slot@system）',
    ...bucket({ total_tokens: 43_000_000, count: 2_600, legacy_count: 2_600 }),
    status: 'unresolved',
  },
  {
    key: 'qwen-3@aigateway',
    label: 'qwen-3@aigateway',
    ...bucket({ total_tokens: 1_000_000, count: 100, legacy_count: 3 }),
    status: 'mixed',
  },
  {
    key: 'glm-5.3-flash@aigateway',
    label: 'glm-5.3-flash@aigateway',
    ...bucket({ total_tokens: 407_653, count: 30, legacy_count: 30 }),
    status: 'inferred',
  },
  {
    key: '__unattributable__',
    label: '不可归属（历史：成员记录已缺失）',
    ...bucket({ total_tokens: 6_676_182_760, count: 43_394, legacy_count: 43_394 }),
    status: 'unattributable',
  },
];

/** #549 真实读数：不可归属桶已空，只剩两格。 */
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
    elapsed_ms: 12,
  };
}

const DAY_ITEMS: TokenUsageItem[] = [
  { key: '2026-12-11', label: '2026-12-11', ...bucket({ total_tokens: 1000, count: 3 }) },
  { key: '2026-12-12', label: '2026-12-12', ...bucket({ total_tokens: 2000, count: 5 }) },
  { key: '2026-12-13', label: '2026-12-13', ...bucket({ total_tokens: 1500, count: 4 }) },
];

const TEAM_ITEMS: TokenUsageItem[] = [
  { key: 2, label: '总部', ...bucket({ total_tokens: 4_000, count: 10, legacy_count: 10 }) },
  { key: 5, label: '体验部', ...bucket({ total_tokens: 500, count: 2, legacy_count: 2 }) },
];

const wrappers: Array<{ unmount: () => void }> = [];

async function mountOnModel(modelItems: TokenUsageItem[] = MODEL_ITEMS) {
  getTokenUsageMock.mockImplementation(async (query) => {
    switch (query.groupBy) {
      case 'model':
        return response('model', modelItems);
      case 'team':
        return response('team', TEAM_ITEMS);
      default:
        return response('day', DAY_ITEMS);
    }
  });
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
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe('#549 PC 按模型：推算占比与空桶', () => {
  it('推算占 80.2% 时标「以推算为主」并给出百分比，不能只说「含推算」', async () => {
    const wrapper = await mountOnModel();

    const deepseek = wrapper.findAll('.tu-rank__row').find(
      (row) => row.find('.tu-rank__label').text() === 'deepseek-v4.1-flash@aigateway',
    )!;

    expect(deepseek.find('[data-test="model-status-tag"]').text()).toBe('以推算为主');
    const note = deepseek.find('[data-test="model-inferred-note"]').text();
    expect(note).toContain('其中 60,922 次为推算');
    expect(note).toContain('80.2%');
  });

  it('推算占少数时仍用「含推算」这侧措辞（两侧都被钉住）', async () => {
    const wrapper = await mountOnModel();

    const qwen = wrapper.findAll('.tu-rank__row').find(
      (row) => row.find('.tu-rank__label').text() === 'qwen-3@aigateway',
    )!;

    expect(qwen.find('[data-test="model-status-tag"]').text()).toBe('含推算');
    expect(qwen.find('[data-test="model-inferred-note"]').text()).toContain('3.0%');
  });

  it('全推算格说「全部 30 次为推算」；精确格没有任何标记', async () => {
    const wrapper = await mountOnModel();

    const glm = wrapper.findAll('.tu-rank__row').find(
      (row) => row.find('.tu-rank__label').text() === 'glm-5.3-flash@aigateway',
    )!;
    expect(glm.find('[data-test="model-status-tag"]').text()).toBe('推算');
    expect(glm.find('[data-test="model-inferred-note"]').text()).toContain('全部 30 次为推算');

    const exact = wrapper.findAll('.tu-rank__row').find(
      (row) => row.find('.tu-rank__label').text() === 'claude-sonnet-4@anthropic',
    )!;
    expect(exact.find('[data-test="model-status-tag"]').exists()).toBe(false);
    expect(exact.find('[data-test="model-inferred-note"]').exists()).toBe(false);
  });

  it('真实读数（不可归属桶已空）时：只剩两行，且不留任何空壳块', async () => {
    const wrapper = await mountOnModel(REAL_ITEMS);

    expect(wrapper.findAll('.tu-rank__row').length).toBe(2);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
    // 页面上也不该再出现旧文案/旧成因
    expect(wrapper.text()).not.toContain('成员已删除');
  });

  it('不可归属条目为 0 次 / 0 token 的空壳时不渲染该块', async () => {
    const wrapper = await mountOnModel([
      ...REAL_ITEMS,
      {
        key: '__unattributable__',
        label: '不可归属（历史：成员记录已缺失）',
        ...bucket({ total_tokens: 0, count: 0, legacy_count: 0 }),
        status: 'unattributable',
      },
    ]);

    expect(wrapper.findAll('.tu-rank__row').length).toBe(2);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
  });

  it('不可归属有残余行时仍单列，且文案不再声称「成员已删除」', async () => {
    const wrapper = await mountOnModel();

    const block = wrapper.find('[data-test="model-unattributable"]');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain('不可归属（历史：成员记录已缺失）');
    expect(block.text()).toContain('43,394 次');
    expect(block.text()).not.toContain('成员已删除');
    // 名次序列仍不含它
    const rankNames = wrapper.findAll('.tu-rank__label').map((node) => node.text()).join(' ');
    expect(rankNames).not.toContain('不可归属');
  });

  it('比例尺按参与名次的模型算：不可归属最大也不会把其它模型条压成 1%', async () => {
    const wrapper = await mountOnModel();

    const deepseek = wrapper.findAll('.tu-rank__row').find(
      (row) => row.find('.tu-rank__label').text() === 'deepseek-v4.1-flash@aigateway',
    )!;
    expect(deepseek.find('.tu-rank__bar-fill').attributes('style') ?? '').toContain('100%');
  });

  it('模型维度有推算口径说明；切到「按团队」后说明、不可归属块与标记全部消失', async () => {
    const wrapper = await mountOnModel();
    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(true);

    await wrapper.findAll('.tu-segmented__item').find((button) => button.text() === '按团队')!.trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="model-status-legend"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-unattributable"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="model-status-tag"]').exists()).toBe(false);
    expect(wrapper.findAll('.tu-rank__row').length).toBe(2);
  });
});
