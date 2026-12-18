import { describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentActivityItem from '../AgentActivityItem.vue';
import i18n from '../../../i18n';
import type { AgentActivity } from '../../../types';

/**
 * #615：工具结果块的「展开 / 收起」。
 *
 * 契约：
 * - 默认仍是 5 行裁切（本次不改版式）；
 * - 结果被裁掉时给「展开」入口，点开解除裁剪，再点收回；
 * - 不该给按钮的场景不给：短结果、bash 结果（走 `ActivityBashResult`，不认这个开关 ——
 *   给了就是点不动的死按钮）、图片结果（走 `ActivityImageResult`）。
 */
function activity(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 1,
    agent_id: 29,
    team_id: 2,
    activity_type: 'tool_call',
    status: 'succeeded',
    detail: 'get_agent_info',
    started_at: '2026-12-17 03:04:00.000000',
    duration_ms: 700,
    error_message: null,
    metadata: {},
    ...overrides,
  } as unknown as AgentActivity;
}

function mountItem(item: AgentActivity) {
  return mount(AgentActivityItem, {
    props: { activity: item },
    global: { plugins: [i18n] },
  });
}

// 后端 `get_agent_info` 列表模式的实际形状（tools.py：{success, agents:[...]}，
// 没有 message ⇒ 走「无 message」那一支，就是 Operator 截图里只剩括号的路径）。
const AGENT_LIST = {
  success: true,
  agents: [
    {
      id: 29,
      name: 'xiao_ming',
      display_name: '小明',
      status: 'ON_BOARD',
      departments: [{ name: '总部 / 体验部', position: 'member' }],
    },
    { id: 27, name: 'xiao_mei', display_name: '小美', status: 'BUSY', departments: null },
  ],
};

describe('#615 工具结果块默认折叠 → 可展开', () => {
  // #622 起 `get_agent_info` 走**专用排版**（见文件末尾那组用例）。这里守的是通用展平路径
  // 的「5 行裁切 + 展开/收起」契约，所以换一个不走专用排版的工具名（同一份夹具）。
  it('未知结构结果默认折叠且可展开、可收起', async () => {
    const wrapper = mountItem(activity({
      detail: 'console',
      metadata: { tool_name: 'console', tool_result: AGENT_LIST },
    }));
    await flushPromises();

    const block = () => wrapper.find('.agent-activity-item__tool-result');
    expect(block().exists()).toBe(true);
    expect(block().text()).toContain('"agents"');
    expect(block().classes()).not.toContain('agent-activity-item__tool-result--expanded');

    const toggle = wrapper.find('.agent-activity-item__tool-result-toggle');
    expect(toggle.exists()).toBe(true);
    expect(toggle.attributes('aria-label')).toBe('展开');
    expect(toggle.attributes('aria-expanded')).toBe('false');

    await toggle.trigger('click');
    expect(block().classes()).toContain('agent-activity-item__tool-result--expanded');
    expect(wrapper.find('.agent-activity-item__tool-result-toggle').attributes('aria-label')).toBe('收起');
    expect(wrapper.find('.agent-activity-item__tool-result-toggle').attributes('aria-expanded')).toBe('true');

    await wrapper.find('.agent-activity-item__tool-result-toggle').trigger('click');
    expect(block().classes()).not.toContain('agent-activity-item__tool-result--expanded');
  });

  it('短结果（没被 5 行裁到）不给按钮', async () => {
    const wrapper = mountItem(activity({
      metadata: { tool_name: 'console', tool_result: { success: true, message: '已结束本轮行动。' } },
    }));
    await flushPromises();

    expect(wrapper.find('.agent-activity-item__tool-result').exists()).toBe(true);
    expect(wrapper.find('.agent-activity-item__tool-result-toggle').exists()).toBe(false);
  });

  it('bash 结果不给按钮（走 ActivityBashResult，这个开关点不动）', async () => {
    const wrapper = mountItem(activity({
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        command: 'ls',
        tool_arguments: { command: 'ls' },
        tool_result: { stdout: Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'), exit_code: 0 },
      },
    }));
    await flushPromises();

    expect(wrapper.find('.agent-activity-item__tool-result').exists()).toBe(true);
    expect(wrapper.find('.agent-activity-item__tool-result-toggle').exists()).toBe(false);
  });

  it('图片结果不给按钮', async () => {
    const wrapper = mountItem(activity({
      detail: 'read_image',
      metadata: {
        tool_name: 'read_image',
        tool_result: {
          file_path: '/tmp/shot.png',
          format: 'png',
          width: 100,
          height: 200,
          mime_type: 'image/png',
          size_bytes: 1024,
          base64: 'iVBORw0KGgoAAAANSUhEUg==',
        },
      },
    }));
    await flushPromises();

    expect(wrapper.find('.agent-activity-item__tool-result-toggle').exists()).toBe(false);
  });
});

/**
 * #622（Operator 01:16 口径）：查询类工具走**专用排版** —— 整段直接展示，
 * 不再有「5 行裁切 + 展开/收起」这一层。
 */
describe('#622 专用排版：不裁切、不给展开按钮', () => {
  // 真实 `get_task_detail` 的形状：description 是几十行 Markdown。
  const TASK_DETAIL = {
    success: true,
    task: {
      id: 617,
      title: 'webfetch 支持 application/json',
      status: 'DONE',
      priority: 'HIGH',
      description: '## 来源\n\n第一段\n\n## 交付\n1. 第一条\n2. 第二条',
      stages: [],
      events: [],
      events_total: 0,
    },
  };

  it('get_task_detail：去掉任务详情正文，仅展示精简头部与中文工具名「查询任务信息」', async () => {
    const wrapper = mountItem(activity({
      metadata: { tool_name: 'get_task_detail', tool_result: TASK_DETAIL },
    }));
    await flushPromises();

    const block = wrapper.find('.agent-activity-item__tool-result');
    expect(block.exists()).toBe(true);
    expect(wrapper.text()).toContain('查询任务信息');
    expect(block.text()).toContain('任务 #617（已完成）：webfetch 支持 application/json');
    expect(block.text()).not.toContain('## 交付');
  });

  it('对照：同一份夹具换成不走专用排版的工具名，仍然给展开按钮（判据能红）', async () => {
    const wrapper = mountItem(activity({
      detail: 'console',
      metadata: { tool_name: 'console', tool_result: TASK_DETAIL },
    }));
    await flushPromises();

    const block = wrapper.find('.agent-activity-item__tool-result');
    expect(block.classes()).not.toContain('agent-activity-item__tool-result--dedicated');
    expect(wrapper.find('.agent-activity-item__tool-result-toggle').exists()).toBe(true);
  });

  it('#615 的通用能力没被砍：其它工具的多行结果仍然可展开', async () => {
    const wrapper = mountItem(activity({
      detail: 'console',
      metadata: {
        tool_name: 'console',
        tool_result: { success: true, message: '摘要', rows: [{ note: '第一行\n第二行' }] },
      },
    }));
    await flushPromises();

    const block = wrapper.find('.agent-activity-item__tool-result');
    expect(block.classes()).not.toContain('agent-activity-item__tool-result--dedicated');
    expect(block.text()).toContain('"rows"');
  });

  it('仅可折叠的 tool-result-wrap 才带 --collapsible 避让类，execute_bash 与短结果不带', async () => {
    const bashWrapper = mountItem(activity({
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        command: 'ls -la',
        tool_arguments: { command: 'ls -la', description: 'list' },
        tool_result: { stdout: 'a.txt\n', exit_code: 0 },
      },
    }));
    await flushPromises();
    expect(bashWrapper.find('.agent-activity-item__tool-result-wrap--collapsible').exists()).toBe(false);
    expect(bashWrapper.find('.agent-activity-item__tool-result--code').exists()).toBe(true);

    const shortWrapper = mountItem(activity({
      detail: 'console',
      metadata: { tool_name: 'console', tool_result: 'line 1\nline 2' },
    }));
    await flushPromises();
    expect(shortWrapper.find('.agent-activity-item__tool-result-wrap').classes()).not.toContain(
      'agent-activity-item__tool-result-wrap--collapsible',
    );

    const longWrapper = mountItem(activity({
      detail: 'console',
      metadata: { tool_name: 'console', tool_result: 'a\nb\nc\nd\ne\nf' },
    }));
    await flushPromises();
    expect(longWrapper.find('.agent-activity-item__tool-result-wrap').classes()).toContain(
      'agent-activity-item__tool-result-wrap--collapsible',
    );
  });
});
