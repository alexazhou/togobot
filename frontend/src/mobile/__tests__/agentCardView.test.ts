import { describe, expect, it } from 'vitest';
import {
  AGENT_CARD_TABS,
  activityErrorText,
  activityStateLabelKey,
  agentCardTabLabelKey,
  configEntries,
  configModeLabelKey,
  configModeOf,
  hasMoreActivities,
  isClosedTask,
  memoryStarHintKey,
  memoryStarMark,
  taskPriorityLabelKey,
  taskStatusLabelKey,
} from '../components/agent/agentCardView';
import type { AgentActivity } from '../../types';

/**
 * 手机端 Agent 卡片纯逻辑（#514）。
 *
 * 这里断言的都是「取哪个键 / 怎么判」这类映射，不挂组件：
 * 组件测试只能证明「某个 fixture 下渲染对了」，映射本身的分支（null vs 空数组、
 * 失败 vs 成功带 error_message）很容易在组件测试里漏掉。
 */
function activity(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 1,
    agent_id: 7,
    team_id: 1,
    activity_type: 'llm_infer',
    status: 'succeeded',
    title: '',
    detail: '',
    started_at: '2026-12-09 01:00:00',
    metadata: {},
    ...overrides,
  };
}

describe('Agent 卡片：面板与标签', () => {
  it('五个面板的顺序与 PC 一致，且各自指向既有 i18n 键', () => {
    expect(AGENT_CARD_TABS).toEqual(['activities', 'tasks', 'memories', 'properties', 'container']);
    expect(AGENT_CARD_TABS.map(agentCardTabLabelKey)).toEqual([
      'agent.activities',
      'agent.tasks',
      'agent.memories',
      'agent.properties',
      'agent.containerTab',
    ]);
  });

  it('活动状态映射到 activityState 四档，未知状态不静默吞成空串', () => {
    expect(activityStateLabelKey('started')).toBe('agent.activityState.running');
    expect(activityStateLabelKey('succeeded')).toBe('agent.activityState.completed');
    expect(activityStateLabelKey('failed')).toBe('agent.activityState.failed');
    expect(activityStateLabelKey('cancelled')).toBe('agent.activityState.cancelled');
    // 后端将来新增状态时，宁可显示「失败」这一档也不要空白（空白会被读成「没有状态」）
    expect(activityStateLabelKey('something_new')).toBe('agent.activityState.failed');
  });

  it('只有 failed 才展示错误行：成功但残留 error_message 的不展示', () => {
    expect(activityErrorText(activity({ status: 'failed', error_message: '  boom  ' }))).toBe('boom');
    expect(activityErrorText(activity({ status: 'succeeded', error_message: 'stale' }))).toBe('');
    expect(activityErrorText(activity({ status: 'failed', error_message: '   ' }))).toBe('');
    expect(activityErrorText(activity({ status: 'failed' }))).toBe('');
  });
});

describe('Agent 卡片：工具/技能配置方式', () => {
  it('null = 自动（不限），空数组 = 手动但一条没选——两者不能混', () => {
    expect(configModeOf(null)).toBe('auto');
    expect(configModeOf(undefined)).toBe('auto');
    expect(configModeOf([])).toBe('manual');
    expect(configModeOf(['a'])).toBe('manual');

    expect(configModeLabelKey(null)).toBe('common.auto');
    expect(configModeLabelKey([])).toBe('common.manual');
  });

  it('自动模式不把「不限」渲染成一长串条目，手动模式原样列出', () => {
    expect(configEntries(null)).toEqual([]);
    expect(configEntries(['read', 'write'])).toEqual(['read', 'write']);
    expect(configEntries([])).toEqual([]);
  });
});

describe('Agent 卡片：任务与记忆', () => {
  it('DONE / CANCELLED 算已结束，其余算在办', () => {
    expect(isClosedTask({ status: 'DONE' })).toBe(true);
    expect(isClosedTask({ status: 'CANCELLED' })).toBe(true);
    expect(isClosedTask({ status: 'IN_PROGRESS' })).toBe(false);
    expect(isClosedTask({ status: 'ON_HOLD' })).toBe(false);
    expect(taskStatusLabelKey('WAIT_REVIEW')).toBe('agent.taskStatus.WAIT_REVIEW');
    expect(taskPriorityLabelKey('HIGH')).toBe('agent.taskPriority.HIGH');
  });

  /**
   * #763：Operator「应该是金星和银星，不是两颗星」—— 档位不再用星的数量表达。
   * 星标符号恒为单颗 ★，档位改由 `data-star-level` 上的金/银配色区分（见 MobileAgentMemoryPanel 的
   * `[data-star-level]` 规则）；本用例守「不会退回 ★★」与「非星标档不出符号」。
   */
  it('记忆星标：单颗 ★（档位不靠符号个数），无星标则空串', () => {
    expect(memoryStarMark('summary')).toBe('★');
    expect(memoryStarMark('title')).toBe('★');
    expect(memoryStarMark('none')).toBe('');
    expect(memoryStarMark('')).toBe('');
  });

  /**
   * 单颗星之后档位只剩颜色这一条通道 —— 读屏/色觉障碍读者什么也读不到。
   * 这条守的是「档位有文本等价物」，且键与 PC `starBadgeHint()` 完全同一批（不新增语言包条目）。
   */
  it('记忆星标的档位文案键与 PC 同批（金/银之外的第二条通道）', () => {
    expect(memoryStarHintKey('summary')).toBe('agent.memoryStarSummaryHint');
    expect(memoryStarHintKey('title')).toBe('agent.memoryStarTitleHint');
    expect(memoryStarHintKey('none')).toBe('');
    expect(memoryStarHintKey('')).toBe('');
  });

  it('「加载更多」要求后端明确 has_more 且已有内容，不按条数猜', () => {
    expect(hasMoreActivities(true, 20)).toBe(true);
    expect(hasMoreActivities(true, 0)).toBe(false);
    expect(hasMoreActivities(false, 20)).toBe(false);
  });
});
