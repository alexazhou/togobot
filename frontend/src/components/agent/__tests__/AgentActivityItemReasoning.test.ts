import { describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentActivityItem from '../AgentActivityItem.vue';
import i18n from '../../../i18n';
import type { AgentActivity } from '../../../types';

/**
 * 发言 / 思考内容的默认折叠状态。
 *
 * 契约：
 * - 发言内容（`send_chat_msg` 的 msg、`chat_reply` 的整段）**默认展开**，长内容仍可点一下收起；
 * - 思考内容（`reasoning`）**默认只露四行**，超出部分可点一下展开看全文。
 *
 * #614 起折叠控件是**箭头图标按钮**（不是「展开/收起」文字）：语义读 `aria-label` +
 * `title`，方向看 `aria-expanded` 与 `--expanded` 修饰类（图标靠 CSS 旋转 180° 反向）。
 */
function activity(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 1,
    agent_id: 8,
    team_id: 2,
    activity_type: 'reasoning',
    status: 'succeeded',
    title: '',
    detail: '',
    started_at: '2026-10-27 10:00:00.000000',
    duration_ms: 1200,
    metadata: { exec_env: 'host' },
    ...overrides,
  };
}

function mountItem(item: AgentActivity) {
  return mount(AgentActivityItem, {
    props: { activity: item },
    global: { plugins: [i18n] },
  });
}

const LONG_TEXT = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');

describe('AgentActivityItem 思考内容默认四行', () => {
  it('思考内容渲染成独立文本块，默认带四行折叠态', async () => {
    const wrapper = mountItem(activity({ detail: LONG_TEXT }));
    await flushPromises();

    const block = wrapper.find('.agent-activity-item__reasoning');
    expect(block.exists()).toBe(true);
    expect(block.classes()).toContain('agent-activity-item__reasoning--collapsed');
    // #646：可折叠（有箭头）的思考正文块挂 --collapsible，展开态的底部让位带只认这个类
    expect(block.classes()).toContain('agent-activity-item__reasoning--collapsible');
    expect(block.text()).toContain('第 1 行内容');
  });

  /**
   * #646：展开态的折叠箭头（绝对定位贴右下角）靠思考正文块底部 32px 的让位带避让文字，
   * 让位带只在「可折叠 + 展开态」生效（CSS 规则 …--collapsible:not(…--collapsed)），
   * 所以模板必须把这两个状态类如实挂上：折叠态截断（6em）/ 箭头行为保持原样、短思考不预留让位带。
   */
  it('#646 可折叠思考块挂 --collapsible；展开后去掉 --collapsed，再收起叠加回来', async () => {
    const wrapper = mountItem(activity({ detail: LONG_TEXT }));
    await flushPromises();

    const collapsedBlock = wrapper.find('.agent-activity-item__reasoning');
    expect(collapsedBlock.classes()).toContain('agent-activity-item__reasoning--collapsible');
    expect(collapsedBlock.classes()).toContain('agent-activity-item__reasoning--collapsed');

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    const expandedBlock = wrapper.find('.agent-activity-item__reasoning');
    expect(expandedBlock.classes()).toContain('agent-activity-item__reasoning--collapsible');
    expect(expandedBlock.classes()).not.toContain('agent-activity-item__reasoning--collapsed');

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    expect(wrapper.find('.agent-activity-item__reasoning').classes())
      .toContain('agent-activity-item__reasoning--collapsed');
  });

  it('思考内容不再挤进单行摘要，而是用开头一个 💭 标记', async () => {
    const wrapper = mountItem(activity({ detail: '先看后端排序口径' }));
    await flushPromises();

    // 摘要行不再承载思考正文（原来会被截成 `💭 ...` 的一行）
    expect(wrapper.find('.agent-activity-item__summary').exists()).toBe(false);
    const block = wrapper.find('.agent-activity-item__reasoning');
    expect(block.text().startsWith('💭')).toBe(true);
    // 💭 在第一个字符位置，标记与正文之间只有标记自身的间距，没有额外缩进
    expect(block.find('.agent-activity-item__reasoning-mark').exists()).toBe(true);
  });

  it('思考条目不渲染「思考」标题文字，但对勾保留在同一行', async () => {
    const wrapper = mountItem(activity({ detail: LONG_TEXT }));
    await flushPromises();

    // 状态对勾仍在（和其它卡片一致）
    const state = wrapper.find('.agent-activity-item__state');
    expect(state.exists()).toBe(true);
    expect(state.text()).toBe('✓');
    // 但不出现「思考」标题文字（只有 hover 弹层里保留活动名），正文块跟对勾同一行
    expect(wrapper.find('.agent-activity-item__title').exists()).toBe(false);
    expect(wrapper.find('.agent-activity-item__summary').exists()).toBe(false);
    expect(wrapper.find('.agent-activity-item__state-popover .agent-activity-item__state-title').text()).toBe('思考');
    const row = wrapper.find('.agent-activity-item__row');
    expect(row.classes()).toContain('agent-activity-item__row--reasoning');
    expect(row.find('.agent-activity-item__reasoning').exists()).toBe(true);
  });

  it('思考内容为空时仍保留标题行，不出现空白卡片', async () => {
    const wrapper = mountItem(activity({
      activity_type: 'reasoning',
      status: 'failed',
      detail: '',
      error_message: '模型返回空',
    }));
    await flushPromises();

    expect(wrapper.find('.agent-activity-item__row').exists()).toBe(true);
    expect(wrapper.text()).toContain('思考');
  });

  it('内容超出四行时可展开看全文，再点可收起', async () => {
    const wrapper = mountItem(activity({ detail: LONG_TEXT }));
    await flushPromises();

    const toggle = wrapper.find('.agent-activity-item__chat-reply-toggle');
    expect(toggle.exists()).toBe(true);
    // #614 图标按钮：无文字，语义在 aria-label / title，方向在 aria-expanded
    expect(toggle.text()).toBe('');
    expect(toggle.attributes('aria-label')).toBe('展开');
    expect(toggle.attributes('title')).toBe('展开');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(toggle.classes()).not.toContain('agent-activity-item__chat-reply-toggle--expanded');
    expect(toggle.find('svg.agent-activity-item__collapse-icon').exists()).toBe(true);

    await toggle.trigger('click');
    expect(wrapper.find('.agent-activity-item__reasoning').classes())
      .not.toContain('agent-activity-item__reasoning--collapsed');
    const expandedToggle = wrapper.find('.agent-activity-item__chat-reply-toggle');
    expect(expandedToggle.attributes('aria-label')).toBe('收起');
    expect(expandedToggle.attributes('aria-expanded')).toBe('true');
    expect(expandedToggle.classes()).toContain('agent-activity-item__chat-reply-toggle--expanded');

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    expect(wrapper.find('.agent-activity-item__reasoning').classes())
      .toContain('agent-activity-item__reasoning--collapsed');
    expect(wrapper.find('.agent-activity-item__chat-reply-toggle').attributes('aria-label')).toBe('展开');
  });

  it('思考内容的折叠控件与发言正文共用同一个图标控件（不是两套实现）', async () => {
    const wrapper = mountItem(activity({ detail: LONG_TEXT }));
    await flushPromises();

    const toggle = wrapper.find('.agent-activity-item__reasoning-toggle');
    expect(toggle.exists()).toBe(true);
    expect(toggle.classes()).toContain('agent-activity-item__chat-reply-toggle');
    expect(toggle.find('svg.agent-activity-item__collapse-icon').exists()).toBe(true);
  });

  it('短思考内容不出现展开按钮', async () => {
    const wrapper = mountItem(activity({ detail: '两行以内容'.repeat(3) }));
    await flushPromises();

    const block = wrapper.find('.agent-activity-item__reasoning');
    expect(block.exists()).toBe(true);
    // #646：短思考不可折叠 ⇒ 不带 --collapsible，展开态让位带不挂在它身上
    expect(block.classes()).not.toContain('agent-activity-item__reasoning--collapsible');
    expect(wrapper.find('.agent-activity-item__chat-reply-toggle').exists()).toBe(false);
  });
});

describe('AgentActivityItem 发言内容默认展开', () => {
  it('chat_reply 长内容默认展开，按钮初始为「收起」', () => {
    const wrapper = mountItem(activity({
      activity_type: 'chat_reply',
      detail: LONG_TEXT,
    }));

    const block = wrapper.find('.agent-activity-item__chat-reply');
    expect(block.exists()).toBe(true);
    expect(block.classes()).not.toContain('agent-activity-item__chat-reply--collapsed');
    const toggle = wrapper.find('.agent-activity-item__chat-reply-toggle');
    expect(toggle.attributes('aria-label')).toBe('收起');
    expect(toggle.attributes('aria-expanded')).toBe('true');
  });

  it('send_chat_msg 长内容默认展开', () => {
    const wrapper = mountItem(activity({
      activity_type: 'tool_call',
      metadata: {
        tool_name: 'send_chat_msg',
        tool_arguments: { room_name: '阿张', msg: LONG_TEXT },
      },
    }));

    const block = wrapper.find('.agent-activity-item__chat-reply');
    expect(block.exists()).toBe(true);
    expect(block.classes()).not.toContain('agent-activity-item__chat-reply--collapsed');
    // #640：可折叠（有箭头）的正文块挂 --collapsible，展开态的底部让位带只认这个类
    expect(block.classes()).toContain('agent-activity-item__chat-reply--collapsible');
    const toggle = wrapper.find('.agent-activity-item__chat-reply-toggle');
    expect(toggle.attributes('aria-label')).toBe('收起');
    expect(toggle.attributes('aria-expanded')).toBe('true');
  });

  /**
   * #640：展开态的折叠箭头（绝对定位贴右下角）靠正文块底部 32px 的让位带避让文字，
   * 让位带只在「可折叠 + 展开态」生效（CSS 规则 …--collapsible:not(…--collapsed)），
   * 所以模板必须把这两个状态类如实挂上：折叠态截断 / 渐隐 / 箭头行为保持原样、短消息不预留让位带。
   */
  it('#640 可折叠正文块挂 --collapsible；收起后叠加 --collapsed，再展开去掉 --collapsed', async () => {
    const wrapper = mountItem(activity({ activity_type: 'chat_reply', detail: LONG_TEXT }));

    const expanded = wrapper.find('.agent-activity-item__chat-reply');
    expect(expanded.classes()).toContain('agent-activity-item__chat-reply--collapsible');
    expect(expanded.classes()).not.toContain('agent-activity-item__chat-reply--collapsed');

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    const collapsed = wrapper.find('.agent-activity-item__chat-reply');
    expect(collapsed.classes()).toContain('agent-activity-item__chat-reply--collapsible');
    expect(collapsed.classes()).toContain('agent-activity-item__chat-reply--collapsed');

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    expect(wrapper.find('.agent-activity-item__chat-reply').classes())
      .not.toContain('agent-activity-item__chat-reply--collapsed');
  });

  it('#640 短内容（无折叠箭头）不带 --collapsible，不预留底部让位带', () => {
    const wrapper = mountItem(activity({ activity_type: 'chat_reply', detail: '短回复' }));

    const block = wrapper.find('.agent-activity-item__chat-reply');
    expect(block.exists()).toBe(true);
    expect(block.classes()).not.toContain('agent-activity-item__chat-reply--collapsible');
    expect(block.classes()).not.toContain('agent-activity-item__chat-reply--collapsed');
    expect(wrapper.find('.agent-activity-item__chat-reply-toggle').exists()).toBe(false);
  });

  it('发言内容点「收起」后折叠，再点「展开」恢复', async () => {
    const wrapper = mountItem(activity({
      activity_type: 'chat_reply',
      detail: LONG_TEXT,
    }));

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    expect(wrapper.find('.agent-activity-item__chat-reply').classes())
      .toContain('agent-activity-item__chat-reply--collapsed');
    const collapsedToggle = wrapper.find('.agent-activity-item__chat-reply-toggle');
    expect(collapsedToggle.attributes('aria-label')).toBe('展开');
    expect(collapsedToggle.attributes('aria-expanded')).toBe('false');

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    expect(wrapper.find('.agent-activity-item__chat-reply').classes())
      .not.toContain('agent-activity-item__chat-reply--collapsed');
    expect(wrapper.find('.agent-activity-item__chat-reply-toggle').attributes('aria-label')).toBe('收起');
  });

  it('折叠控件长在正文块内部（折叠态与展开态都不另起一行）', async () => {
    const wrapper = mountItem(activity({
      activity_type: 'chat_reply',
      detail: LONG_TEXT,
    }));

    // 展开态（默认）：控件已经是正文块的子节点，不是并列的兄弟节点 —— #620 现场就是
    // 展开态那会儿「块级 + margin-left:auto」把控件顶成了单独一整行。
    const expandedBlock = wrapper.find('.agent-activity-item__chat-reply');
    expect(expandedBlock.classes()).not.toContain('agent-activity-item__chat-reply--collapsed');
    expect(expandedBlock.find('.agent-activity-item__chat-reply-toggle').exists()).toBe(true);

    await wrapper.find('.agent-activity-item__chat-reply-toggle').trigger('click');
    const block = wrapper.find('.agent-activity-item__chat-reply');
    expect(block.classes()).toContain('agent-activity-item__chat-reply--collapsed');
    expect(block.find('.agent-activity-item__chat-reply-toggle').exists()).toBe(true);
  });

  it('思考侧的折叠控件也长在正文定位块内（同一形态）', async () => {
    const wrapper = mountItem(activity({ detail: LONG_TEXT }));
    await flushPromises();

    const wrap = wrapper.find('.agent-activity-item__reasoning-wrap');
    expect(wrap.exists()).toBe(true);
    expect(wrap.find('.agent-activity-item__reasoning').exists()).toBe(true);
    expect(wrap.find('.agent-activity-item__reasoning-toggle').exists()).toBe(true);
  });
});
