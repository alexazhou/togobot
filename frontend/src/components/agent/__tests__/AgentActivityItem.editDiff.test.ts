import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import AgentActivityItem from '../AgentActivityItem.vue';
import { buildActivityView, type Translate } from '../activity/activityViewModel';
import i18n from '../../../i18n';
import type { AgentActivity } from '../../../types';

const t: Translate = (key, named) => (named ? `${key}|${JSON.stringify(named)}` : key);

const SHORT_DIFF = '@@ -1,2 +1,2 @@\n-old\n+new\n keep\n';
const LONG_DIFF = [
  '@@ -1,10 +1,10 @@',
  ' a',
  ' b',
  '-c',
  '+C',
  ' d',
  ' e',
  ' f',
  ' g',
  ' h',
  ' i',
  '',
].join('\n');

function activity(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 11,
    agent_id: 39,
    team_id: 2,
    activity_type: 'tool_call',
    status: 'succeeded',
    title: '调用工具',
    detail: 'edit',
    started_at: '2026-12-24 22:00:00.000000',
    duration_ms: 80,
    error_message: null,
    metadata: {
      tool_name: 'edit',
      tool_arguments: { file_path: '/tmp/go_mock.py', old_string: 'old', new_string: 'new' },
    },
    ...overrides,
  } as AgentActivity;
}

function mountItem(item: AgentActivity) {
  return mount(AgentActivityItem, {
    props: { activity: item },
    global: { plugins: [i18n] },
  });
}

describe('edit 活动卡片的 diff 可视化', () => {
  it('有可解析 __extend.diff 时渲染 diff 块，不再摊文本结果', () => {
    const item = activity({
      metadata: {
        tool_name: 'edit',
        tool_arguments: { file_path: '/tmp/go_mock.py' },
        tool_result: {
          file_path: '/tmp/go_mock.py',
          message: 'Successfully replaced 1 occurrence(s)',
          status: 'success',
          __extend: { diff: SHORT_DIFF },
        },
      },
    });
    const view = buildActivityView({
      activity: item,
      t,
      resolveTaskRoomName: () => '',
    });
    expect(view.editDiff?.added).toBe(1);
    expect(view.expandedToolResult).toBe(false);
    expect(view.expandedContent).toBe(true);

    const wrapper = mountItem(item);
    expect(wrapper.find('[data-testid="activity-edit-diff"]').exists()).toBe(true);
    expect(wrapper.find('.agent-activity-item__tool-result').exists()).toBe(false);
    expect(wrapper.text()).toContain('+new');
    expect(wrapper.text()).toContain('-old');
    expect(wrapper.text()).not.toContain('@@');
    expect(wrapper.find('.agent-activity-edit-diff__stats').exists()).toBe(false);
    expect(wrapper.findAll('.agent-activity-edit-diff__no').map((node) => node.text())).toEqual([
      '1',
      '1',
      '2',
    ]);
    expect(wrapper.text()).not.toContain('Successfully replaced 1 occurrence(s)');
    expect(wrapper.text()).not.toContain('__extend');
  });

  it('没有 diff 时保持原来的文本结果，不渲染 diff 块', () => {
    const wrapper = mountItem(activity({
      metadata: {
        tool_name: 'edit',
        tool_arguments: { file_path: '/tmp/report.md' },
        tool_result: {
          file_path: '/tmp/report.md',
          message: 'Successfully replaced 1 occurrence(s)',
          status: 'success',
        },
      },
    }));
    expect(wrapper.find('[data-testid="activity-edit-diff"]').exists()).toBe(false);
    expect(wrapper.find('.agent-activity-item__tool-result').text())
      .toContain('Successfully replaced 1 occurrence(s)');
  });

  it('diff 解析失败时降级为文本结果，且不把 __extend JSON 摊出来', () => {
    const wrapper = mountItem(activity({
      metadata: {
        tool_name: 'edit',
        tool_arguments: { file_path: '/tmp/report.md' },
        tool_result: {
          file_path: '/tmp/report.md',
          message: 'Successfully replaced 1 occurrence(s)',
          status: 'success',
          __extend: { diff: 'not a unified diff' },
        },
      },
    }));
    expect(wrapper.find('[data-testid="activity-edit-diff"]').exists()).toBe(false);
    const text = wrapper.find('.agent-activity-item__tool-result').text();
    expect(text).toContain('Successfully replaced 1 occurrence(s)');
    expect(text).not.toContain('__extend');
    expect(text).not.toContain('not a unified diff');
  });

  it('失败的 edit 仍显示错误信息，不出 diff 块', () => {
    const wrapper = mountItem(activity({
      status: 'failed',
      error_message: 'could not find old_string in file',
      metadata: {
        tool_name: 'edit',
        tool_arguments: { file_path: '/tmp/a.py' },
        tool_result: {
          success: false,
          message: 'could not find old_string in file',
        },
      },
    }));
    expect(wrapper.find('[data-testid="activity-edit-diff"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('could not find old_string in file');
  });

  it('超过折叠行数时默认展开，仍可收起再展开', async () => {
    const wrapper = mountItem(activity({
      metadata: {
        tool_name: 'edit',
        tool_arguments: { file_path: '/tmp/a.py' },
        tool_result: {
          message: 'Successfully replaced 1 occurrence(s)',
          __extend: { diff: LONG_DIFF },
        },
      },
    }));
    const lines = () => wrapper.findAll('.agent-activity-edit-diff__line');
    expect(lines().length).toBeGreaterThan(8);
    expect(wrapper.text()).not.toMatch(/\+\d+\s*-\d+/);
    const toggle = wrapper.find('.agent-activity-edit-diff__toggle');
    expect(toggle.exists()).toBe(true);
    await toggle.trigger('click');
    expect(lines()).toHaveLength(8);
    await toggle.trigger('click');
    expect(lines().length).toBeGreaterThan(8);
  });
});
