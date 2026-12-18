import { describe, expect, it } from 'vitest';
import type { AgentActivity } from '../../../types';
import { t as tReal } from '../../../i18n';
import {
  latestActivityLabel,
  latestActivityLabelFromList,
} from '../workingActivityLabel';
import type { Translate } from '../../agent/activity/activityViewModel';

/**
 * #626：活动指示条「最新一条运行活动的说明」的取值口径。
 *
 * 判据：每种活动类型都要有确定的说法（或者明确回退空串），且任何脏数据都不得把
 * `undefined` / `[object Object]` 漏到指示条上。文案断言用真 i18n（zh-CN），
 * 因为「读起来是不是人话」正是这张单要验的东西。
 */
const t = tReal as unknown as Translate;

function act(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 1,
    agent_id: 8,
    team_id: 2,
    activity_type: 'unknown',
    status: 'succeeded',
    title: '',
    detail: '',
    started_at: '2026-12-18 03:10:00',
    duration_ms: 100,
    error_message: null,
    metadata: {},
    ...overrides,
  } as AgentActivity;
}

describe('#626 活动 → 指示条说明（latestActivityLabel）', () => {
  it('execute_bash 有 description：给描述本身（Operator 截图里的「追加值守记录」）', () => {
    const a = act({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        tool_arguments: { command: 'echo hello', description: '追加值守记录' },
      },
    });
    expect(latestActivityLabel(t, a)).toBe('追加值守记录');
  });

  it('execute_bash 无 description：退到命令本身（多行压成一行）', () => {
    const a = act({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        command: 'ls -la\necho hi',
        tool_arguments: { command: 'ls -la\necho hi' },
      },
    });
    expect(latestActivityLabel(t, a)).toBe('ls -la echo hi');
  });

  it('execute_bash 既没 description 也没 command：退到工具名文案「执行命令」', () => {
    const a = act({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', tool_arguments: {} },
    });
    expect(latestActivityLabel(t, a)).toBe('执行命令');
  });

  it('description 只有空白：不吃空白，继续往后退', () => {
    const a = act({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        command: 'pwd',
        tool_arguments: { description: '   \n  ', command: 'pwd' },
      },
    });
    expect(latestActivityLabel(t, a)).toBe('pwd');
  });

  it('create_task / update_task：给任务标题；取不到才退到工具名', () => {
    const withTitle = act({
      activity_type: 'tool_call',
      detail: 'create_task',
      metadata: {
        tool_name: 'create_task',
        tool_arguments: { title: '参数里的标题' },
        tool_result: { title: '活动指示条展示「最新一条运行活动的说明」' },
      },
    });
    expect(latestActivityLabel(t, withTitle)).toBe('活动指示条展示「最新一条运行活动的说明」');

    const noTitle = act({
      activity_type: 'tool_call',
      detail: 'update_task',
      metadata: { tool_name: 'update_task', tool_arguments: {} },
    });
    expect(latestActivityLabel(t, noTitle)).toBe('更新任务');
  });

  it('其它工具：工具名 + 目标（文件给文件名/容器给镜像名）', () => {
    const write = act({
      activity_type: 'tool_call',
      detail: 'write_file',
      metadata: {
        tool_name: 'write_file',
        tool_arguments: { file_path: '/a/b/c/workingActivityLabel.ts' },
      },
    });
    expect(latestActivityLabel(t, write)).toBe('写入文件 · workingActivityLabel.ts');

    const container = act({
      activity_type: 'tool_call',
      detail: 'create_container',
      metadata: { tool_name: 'create_container', tool_arguments: { image: 'ubuntu:24.04' } },
    });
    expect(latestActivityLabel(t, container)).toBe('创建容器 · ubuntu:24.04');

    const unknownTool = act({
      activity_type: 'tool_call',
      detail: 'mcp_call',
      metadata: { tool_name: 'mcp_call', tool_arguments: {} },
    });
    expect(latestActivityLabel(t, unknownTool)).toBe('mcp_call');
  });

  it('start_chat：工具名带上目标 agent', () => {
    const a = act({
      activity_type: 'tool_call',
      detail: 'start_chat',
      metadata: { tool_name: 'start_chat', tool_arguments: { agent_name: '小马哥' } },
    });
    expect(latestActivityLabel(t, a)).toBe('发起聊天 → 小马哥');
  });

  it('finish_action / agent_state：没有可读「在做什么」⇒ 空串（回退原文案，且不残留上一轮）', () => {
    expect(latestActivityLabel(t, act({
      activity_type: 'tool_call',
      detail: 'finish_action',
      metadata: { tool_name: 'finish_action' },
    }))).toBe('');
    expect(latestActivityLabel(t, act({ activity_type: 'agent_state', detail: 'ACTIVE' }))).toBe('');
    expect(latestActivityLabel(t, act({ activity_type: 'agent_state', detail: 'IDLE' }))).toBe('');
  });

  it('其它活动类型各有说法：思考 / 自言自语 / 模型推理 / 收到消息 / 上下文压缩', () => {
    expect(latestActivityLabel(t, act({ activity_type: 'reasoning', detail: '先看看' }))).toBe('思考');
    expect(latestActivityLabel(t, act({ activity_type: 'chat_reply', detail: '我来看一下' }))).toBe('自言自语');
    expect(latestActivityLabel(t, act({ activity_type: 'llm_infer' }))).toBe('思考中...');
    expect(latestActivityLabel(t, act({ activity_type: 'message_received' }))).toBe('收到消息');
    expect(latestActivityLabel(t, act({ activity_type: 'compact' }))).toBe('上下文压缩');
  });

  it('task_received：给任务标题（压成单行）；detail 为空才退到类型文案', () => {
    expect(latestActivityLabel(t, act({
      activity_type: 'task_received',
      detail: '#626 活动指示条\n展示最新一条说明',
    }))).toBe('#626 活动指示条 展示最新一条说明');
    expect(latestActivityLabel(t, act({ activity_type: 'task_received', detail: '   ' })))
      .toBe('收到任务提醒');
  });

  it('兜底：null / unknown / 脏 metadata 都不会漏 undefined 或原始对象', () => {
    expect(latestActivityLabel(t, null)).toBe('');
    expect(latestActivityLabel(t, undefined)).toBe('');
    expect(latestActivityLabel(t, act({ activity_type: 'unknown' }))).toBe('');

    const dirty = act({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', tool_arguments: 'not-an-object' },
    });
    const label = latestActivityLabel(t, dirty);
    expect(label).toBe('执行命令');
    expect(label).not.toContain('undefined');
    expect(label).not.toContain('[object');

    const dirtyTitle = act({
      activity_type: 'task_received',
      detail: undefined as unknown as string,
    });
    expect(latestActivityLabel(t, dirtyTitle)).toBe('收到任务提醒');
  });
});

describe('#626 从实时活动列表挑「最新一条」', () => {
  it('取 id 最大的那条（不依赖调用方排好序）', () => {
    const older = act({
      id: 10,
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', tool_arguments: { description: '旧的说明' } },
    });
    const newer = act({
      id: 11,
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', tool_arguments: { description: '追加值守记录' } },
    });
    expect(latestActivityLabelFromList(t, [newer, older])).toBe('追加值守记录');
    expect(latestActivityLabelFromList(t, [older, newer])).toBe('追加值守记录');
  });

  it('只看最新一条：最新那条没有说明时返回空串（不往回翻旧活动的说明）', () => {
    const older = act({
      id: 10,
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', tool_arguments: { description: '旧的说明' } },
    });
    const newest = act({ id: 11, activity_type: 'tool_call', detail: 'finish_action',
      metadata: { tool_name: 'finish_action' } });
    expect(latestActivityLabelFromList(t, [older, newest])).toBe('');
  });

  it('空列表 / null：空串（由调用方回退「{name} 处理中」）', () => {
    expect(latestActivityLabelFromList(t, [])).toBe('');
    expect(latestActivityLabelFromList(t, null)).toBe('');
    expect(latestActivityLabelFromList(t, undefined)).toBe('');
  });
});
