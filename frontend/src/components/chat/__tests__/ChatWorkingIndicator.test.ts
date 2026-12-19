import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import ChatWorkingIndicator from '../ChatWorkingIndicator.vue';
import i18n from '../../../i18n';
import zhCN from '../../../locales/zh-CN.json';
import en from '../../../locales/en.json';
import {
  applyRealtimeEvent,
  clearRuntimeStore,
} from '../../../realtime/runtimeStore';
import type { AgentActivity } from '../../../types';

/**
 * #626：活动指示条展示「最新一条运行活动的说明」。
 *
 * 手机端（`variant="bar"`，Operator 截图来源）与 PC（`variant="stream"`）是**同一个组件**，
 * 两变体都要验；数据走 runtimeStore 的实时活动通道（WS `agent_activity` 落到 store，
 * 组件用 `useAgentActivities(agentId)` 读），所以这里按真实事件路径推进，不 mock selector。
 */
const AGENT_A = 8;
const AGENT_B = 9;

function act(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 1,
    agent_id: AGENT_A,
    team_id: 2,
    activity_type: 'tool_call',
    status: 'succeeded',
    title: '',
    detail: 'execute_bash',
    started_at: '2026-12-18 03:10:00',
    duration_ms: 100,
    error_message: null,
    metadata: { tool_name: 'execute_bash', tool_arguments: { description: '追加值守记录' } },
    ...overrides,
  } as AgentActivity;
}

/** 按 WS 实时事件的真实路径写入 store。 */
function pushActivity(activity: AgentActivity): void {
  applyRealtimeEvent({
    type: 'agent_activity',
    agentId: activity.agent_id,
    activity,
  } as never);
}

function mountIndicator(props: Record<string, unknown> = {}) {
  return mount(ChatWorkingIndicator, {
    props: {
      agentId: AGENT_A,
      name: '小马哥',
      avatarUrl: '/avatars/001.png',
      ...props,
    },
    global: { plugins: [i18n] },
  });
}

beforeEach(() => {
  clearRuntimeStore();
});

describe('#626 手机端 bar：有活动时显示说明，无活动回落原文案', () => {
  it('没有活动：文案与今天一致「小马哥 处理中」', () => {
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 处理中');
    expect(wrapper.find('.mx-working').attributes('aria-label')).toBe('小马哥 处理中');
  });

  it('有活动：显示「名字 · 说明」（Operator 截图里的「追加值守记录」）', () => {
    pushActivity(act());
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
    // aria-label / title 同步带上说明（截断时 hover 也能看全）
    expect(wrapper.find('.mx-working').attributes('aria-label')).toBe('小马哥 · 追加值守记录');
    expect(wrapper.find('.mx-working').attributes('title')).toBe('小马哥 · 追加值守记录');
  });

  it('随运行活动实时变化：新活动到达后文案随之更新，无需重挂组件', async () => {
    pushActivity(act({ id: 1 }));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toContain('追加值守记录');

    pushActivity(act({
      id: 2,
      metadata: { tool_name: 'execute_bash', tool_arguments: { description: '跑一遍前端门禁' } },
    }));
    await flushPromises();
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 跑一遍前端门禁');
    expect(wrapper.find('.mx-working__text').text()).not.toContain('追加值守记录');
  });

  it('兜底：最新一条给不出说明（finish_action）→ 回退原文案，不残留上一条的说明', async () => {
    pushActivity(act({ id: 1 }));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toContain('追加值守记录');

    pushActivity(act({
      id: 2,
      detail: 'finish_action',
      metadata: { tool_name: 'finish_action' },
    }));
    await flushPromises();
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 处理中');
  });

  it('说明为空 / 脏数据：不出现 undefined、不出现原始对象', () => {
    pushActivity(act({
      id: 1,
      metadata: { tool_name: 'execute_bash', tool_arguments: 'not-an-object' },
    }));
    const wrapper = mountIndicator({ variant: 'bar' });
    const text = wrapper.find('.mx-working__text').text();
    expect(text).toBe('小马哥 · 执行命令');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('[object');

    clearRuntimeStore();
    pushActivity(act({ id: 2, activity_type: 'unknown', detail: '', metadata: {} }));
    const fallback = mountIndicator({ variant: 'bar' });
    expect(fallback.find('.mx-working__text').text()).toBe('小马哥 处理中');
  });
});

describe('#626 状态隔离：换 agent 不残留上一个的说明', () => {
  it('切 agentId：上一个 agent 的说明立即消失，换成新 agent 自己的（或回退原文案）', async () => {
    pushActivity(act({ id: 1, agent_id: AGENT_A }));
    const wrapper = mountIndicator({ variant: 'bar', agentId: AGENT_A, name: '小马哥' });
    expect(wrapper.find('.mx-working__text').text()).toContain('追加值守记录');

    // 换人：B 还没有活动 ⇒ 回退原文案，不留 A 的说明
    await wrapper.setProps({ agentId: AGENT_B, name: '阿张' });
    expect(wrapper.find('.mx-working__text').text()).toBe('阿张 处理中');

    // B 有了自己的活动 ⇒ 显示 B 的说明
    pushActivity(act({
      id: 2,
      agent_id: AGENT_B,
      metadata: { tool_name: 'execute_bash', tool_arguments: { description: '写验收报告' } },
    }));
    await flushPromises();
    expect(wrapper.find('.mx-working__text').text()).toBe('阿张 · 写验收报告');
    expect(wrapper.find('.mx-working__text').text()).not.toContain('追加值守记录');
  });

  it('清空实时 store（断开 / 重连清空）：回退原文案', async () => {
    pushActivity(act({ id: 1 }));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toContain('追加值守记录');

    clearRuntimeStore();
    await flushPromises();
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 处理中');
  });
});

describe('#626 PC stream 变体同样展示说明', () => {
  it('stream：文字里带说明，结构与类名不变（dock-bottom / above-queue 还在）', () => {
    pushActivity(act());
    const wrapper = mountIndicator({ variant: 'stream', dockBottom: true });
    const indicator = wrapper.find('.working-indicator');
    expect(indicator.exists()).toBe(true);
    expect(indicator.classes()).toContain('working-indicator--dock-bottom');
    expect(wrapper.find('.working-indicator-text').text()).toBe('小马哥 · 追加值守记录');
    expect(indicator.attributes('title')).toBe('小马哥 · 追加值守记录');
  });

  it('stream：无活动回退原文案', () => {
    const wrapper = mountIndicator({ variant: 'stream' });
    expect(wrapper.find('.working-indicator-text').text()).toBe('小马哥 处理中');
  });
});

describe('#626「单行条内成立」的样式口径（静态断言，happy-dom 无布局引擎）', () => {
  const source = readFileSync('src/components/chat/ChatWorkingIndicator.vue', 'utf8');
  const style = source.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
  const css = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const bodyOf = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
  };

  it('手机端 `.mx-working__text` 保持单行省略（说明再长也不换行、不撑高条）', () => {
    const body = bodyOf('.mx-working__text');
    expect(body).toContain('white-space: nowrap');
    expect(body).toContain('overflow: hidden');
    expect(body).toContain('text-overflow: ellipsis');
    expect(body).toContain('min-width: 0');
  });

  it('PC `.working-indicator-text` 也限定单行省略，点与箭头不被压缩', () => {
    const body = bodyOf('.working-indicator-text');
    expect(body).toContain('white-space: nowrap');
    expect(body).toContain('overflow: hidden');
    expect(body).toContain('text-overflow: ellipsis');
    expect(body).toContain('min-width: 0');
    // 缩的只能是中间那段文字：头像 / 思考气泡 / 箭头固定不缩
    expect(bodyOf('.working-indicator-avatar')).toContain('flex-shrink: 0');
    expect(bodyOf('.working-thinking-icon')).toContain('flex: 0 0 auto');
    expect(bodyOf('.working-indicator-icon')).toContain('flex: 0 0 auto');
  });

  it('两个变体的文案都走同一份 displayText（不许只改手机端漏掉 PC）', () => {
    expect((source.match(/\{\{\s*displayText\s*\}\}/g) ?? []).length).toBe(2);
    expect((source.match(/data-testid="working-thinking-icon"/g) ?? []).length).toBe(2);
  });
});

/**
 * #628：推理活动（`llm_infer` / `reasoning`）时，条上保留上一条说明 + 追加「思考中...」标记。
 */
describe('#628 推理态：保留上一条说明 + 思考标记（手机 bar / PC stream 同一组件）', () => {
  const received = (id: number) => act({ id, activity_type: 'message_received', detail: '', metadata: {} });
  const infer = (id: number) => act({ id, activity_type: 'llm_infer', detail: '', metadata: {} });
  const reasoning = (id: number) => act({ id, activity_type: 'reasoning', detail: '先想想', metadata: {} });
  const bash = (id: number, description: string) => act({
    id,
    activity_type: 'tool_call',
    detail: 'execute_bash',
    metadata: { tool_name: 'execute_bash', tool_arguments: { description } },
  });

  it('bar：最新是 llm_infer ⇒ 显示「小马哥 · 追加值守记录」+ 思考气泡图标（aria-label / title 同步保留思考中）', () => {
    pushActivity(received(1));
    pushActivity(bash(2, '追加值守记录'));
    pushActivity(infer(3));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
    expect(wrapper.find('.mx-working').attributes('aria-label')).toBe('小马哥 · 追加值守记录 · 思考中...');
    expect(wrapper.find('.mx-working').attributes('title')).toBe('小马哥 · 追加值守记录 · 思考中...');
  });

  it('bar：最新是 reasoning 同样保留上一条说明 + 思考气泡；连续多条推理期间稳定', async () => {
    pushActivity(received(1));
    pushActivity(bash(2, '追加值守记录'));
    pushActivity(reasoning(3));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);

    pushActivity(reasoning(4));
    pushActivity(infer(5));
    await flushPromises();
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
  });

  it('bar：新非推理活动到来 ⇒ 换成新说明、思考气泡消失', async () => {
    pushActivity(received(1));
    pushActivity(bash(2, '追加值守记录'));
    pushActivity(reasoning(3));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);

    pushActivity(bash(4, '跑一遍前端门禁'));
    await flushPromises();
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 跑一遍前端门禁');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(false);
  });

  it('bar：新一轮一上来就是推理 ⇒ 显示「小马哥」+ 思考气泡（不带「处理中」），不残留上一轮说明', async () => {
    pushActivity(received(1));
    pushActivity(bash(2, '上一轮的说明'));
    pushActivity(act({ id: 3, detail: 'finish_action', metadata: { tool_name: 'finish_action' } }));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 处理中');

    pushActivity(received(4));
    pushActivity(infer(5));
    await flushPromises();
    const text = wrapper.find('.mx-working__text').text();
    expect(text).toBe('小马哥');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
    expect(text).not.toContain('处理中');
    expect(text).not.toContain('上一轮的说明');
  });

  it('stream（PC）：推理态展示与手机端一致', () => {
    pushActivity(received(1));
    pushActivity(bash(2, '追加值守记录'));
    pushActivity(reasoning(3));
    const wrapper = mountIndicator({ variant: 'stream' });
    expect(wrapper.find('.working-indicator-text').text()).toBe('小马哥 · 追加值守记录');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
    expect(wrapper.find('.working-indicator').attributes('title')).toBe('小马哥 · 追加值守记录 · 思考中...');
  });

  it('无活动 / 无回合边界时推理：显示「{name}」+ 思考气泡', () => {
    pushActivity(infer(1));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
  });
});

/**
 * #631（Operator 23:35）：「这里显示思考中之后，就不用再显示处理中了」。
 *
 * 判据一句话：**文案里只要出现「思考中」标记，就不得再出现「处理中」**；
 * 其余形态（有说明的推理、非推理兜底）逐字保持 #626/#628 现状。
 */
describe('#631 带「思考中」标记 ⇒ 文案不再出现「处理中」', () => {
  const received = (id: number) => act({ id, activity_type: 'message_received', detail: '', metadata: {} });
  const infer = (id: number) => act({ id, activity_type: 'llm_infer', detail: '', metadata: {} });
  const reasoning = (id: number) => act({ id, activity_type: 'reasoning', detail: '先想想', metadata: {} });
  const bash = (id: number, description: string) => act({
    id,
    activity_type: 'tool_call',
    detail: 'execute_bash',
    metadata: { tool_name: 'execute_bash', tool_arguments: { description } },
  });

  function mountWithLocale(locale: 'zh-CN' | 'en', props: Record<string, unknown> = {}) {
    const localI18n = createI18n({
      legacy: false,
      locale,
      fallbackLocale: 'zh-CN',
      messages: { 'zh-CN': zhCN, en },
    });
    return mount(ChatWorkingIndicator, {
      props: { agentId: AGENT_A, name: '小马哥', avatarUrl: '/avatars/001.png', ...props },
      global: { plugins: [localI18n] },
    });
  }

  it('截图那条（手机 bar）：无上一条说明 + 推理 ⇒「小马哥」+ 思考气泡，不含「处理中」；aria/title 同步', () => {
    pushActivity(received(1));
    pushActivity(infer(2));
    const wrapper = mountIndicator({ variant: 'bar' });
    const text = wrapper.find('.mx-working__text').text();
    expect(text).toBe('小马哥');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
    expect(text).not.toContain('处理中');
    expect(wrapper.find('.mx-working').attributes('aria-label')).toBe('小马哥 · 思考中...');
    expect(wrapper.find('.mx-working').attributes('title')).toBe('小马哥 · 思考中...');
  });

  it('PC stream 同一组件同一展示（两端一致）', () => {
    pushActivity(received(1));
    pushActivity(reasoning(2));
    const wrapper = mountIndicator({ variant: 'stream' });
    expect(wrapper.find('.working-indicator-text').text()).toBe('小马哥');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
    expect(wrapper.find('.working-indicator').attributes('title')).toBe('小马哥 · 思考中...');
  });

  it('有上一条说明的推理态：「小马哥 · 追加值守记录」+ 思考气泡', () => {
    pushActivity(received(1));
    pushActivity(bash(2, '追加值守记录'));
    pushActivity(infer(3));
    const wrapper = mountIndicator({ variant: 'bar' });
    expect(wrapper.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
    expect(wrapper.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
  });

  it('非推理的两种形态原样不动：「小马哥 处理中」/「小马哥 · 追加值守记录」', () => {
    const bare = mountIndicator({ variant: 'bar' });
    expect(bare.find('.mx-working__text').text()).toBe('小马哥 处理中');

    pushActivity(received(1));
    pushActivity(bash(2, '追加值守记录'));
    const withActivity = mountIndicator({ variant: 'bar' });
    expect(withActivity.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
  });

  it('不变量：一轮里每次状态变化后，「有思考中」与「有处理中」互斥', async () => {
    const wrapper = mountIndicator({ variant: 'bar' });
    const text = () => wrapper.find('.mx-working__text').text();
    const steps = [
      received(1),
      bash(2, '追加值守记录'),
      reasoning(3),
      infer(4),
      act({ id: 5, detail: 'finish_action', metadata: { tool_name: 'finish_action' } }),
      received(6),
      infer(7),
      bash(8, '跑一遍前端门禁'),
    ];
    let sawThinking = 0;
    let sawProcessing = 0;
    for (const step of steps) {
      pushActivity(step);
      await flushPromises();
      const current = text();
      const thinking = wrapper.find('[data-testid="working-thinking-icon"]').exists();
      const processing = current.includes('处理中');
      if (thinking) sawThinking += 1;
      if (processing) sawProcessing += 1;
      expect(thinking && processing, `「${current}」`).toBe(false);
    }
    // 判据能红：这一轮里确实两种都出现过（不是「一次都没出现」的假绿）
    expect(sawThinking).toBeGreaterThan(0);
    expect(sawProcessing).toBeGreaterThan(0);
  });

  it('英文 locale 一致：`小马哥` + 思考气泡 / `小马哥 processing`', async () => {
    pushActivity(received(1));
    pushActivity(infer(2));
    const thinking = mountWithLocale('en', { variant: 'bar' });
    expect(thinking.find('.mx-working__text').text()).toBe('小马哥');
    expect(thinking.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
    expect(thinking.find('.mx-working').attributes('aria-label')).toBe('小马哥 · Thinking...');
    expect(thinking.find('.mx-working__text').text()).not.toContain('processing');

    pushActivity(bash(3, '追加值守记录'));
    pushActivity(infer(4));
    await flushPromises();
    expect(thinking.find('.mx-working__text').text()).toBe('小马哥 · 追加值守记录');
    expect(thinking.find('.mx-working').attributes('aria-label')).toBe('小马哥 · 追加值守记录 · Thinking...');

    clearRuntimeStore();
    const fallback = mountWithLocale('en', { variant: 'bar' });
    expect(fallback.find('.mx-working__text').text()).toBe('小马哥 processing');
  });

  it('单聊房间（hideName=true）：去掉名字，仅显示活动说明或状态', async () => {
    const receivedAct = act({ id: 1, activity_type: 'message_received', detail: '', metadata: {} });
    const inferAct = act({ id: 2, activity_type: 'llm_infer', detail: '', metadata: {} });
    const bashAct = act({
      id: 3,
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', tool_arguments: { description: '查看构建脚本' } },
    });

    const bare = mountIndicator({ variant: 'stream', hideName: true });
    expect(bare.find('.working-indicator-text').text()).toBe('处理中');

    pushActivity(receivedAct);
    pushActivity(inferAct);
    await flushPromises();
    expect(bare.find('.working-indicator-text').text()).toBe('思考中...');
    expect(bare.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);

    pushActivity(bashAct);
    await flushPromises();
    expect(bare.find('.working-indicator-text').text()).toBe('查看构建脚本');
    expect(bare.find('[data-testid="working-thinking-icon"]').exists()).toBe(false);

    pushActivity(act({ id: 4, activity_type: 'llm_infer', detail: '', metadata: {} }));
    await flushPromises();
    expect(bare.find('.working-indicator-text').text()).toBe('查看构建脚本');
    expect(bare.find('[data-testid="working-thinking-icon"]').exists()).toBe(true);
  });
});
