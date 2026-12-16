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
  it('结果按「字段名: 值」逐行渲染，默认折叠且可展开、可收起', async () => {
    const wrapper = mountItem(activity({
      metadata: { tool_name: 'get_agent_info', tool_result: AGENT_LIST },
    }));
    await flushPromises();

    const block = () => wrapper.find('.agent-activity-item__tool-result');
    expect(block().exists()).toBe(true);
    // 露出来的是真字段，不再是括号
    expect(block().text()).toContain('agents[0].display_name: 小明');
    expect(block().text()).not.toContain('{');
    expect(block().classes()).not.toContain('agent-activity-item__tool-result--expanded');

    const toggle = wrapper.find('.agent-activity-item__tool-result-toggle');
    expect(toggle.exists()).toBe(true);
    expect(toggle.text()).toBe('展开');

    await toggle.trigger('click');
    expect(block().classes()).toContain('agent-activity-item__tool-result--expanded');
    expect(wrapper.find('.agent-activity-item__tool-result-toggle').text()).toBe('收起');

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
