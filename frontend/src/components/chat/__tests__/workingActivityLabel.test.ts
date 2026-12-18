import { describe, expect, it } from 'vitest';
import type { AgentActivity } from '../../../types';
import { t as tReal } from '../../../i18n';
import {
  isReasoningActivity,
  latestActivityLabel,
  latestActivityLabelFromList,
  workingIndicatorActivity,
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

/**
 * #628：推理活动（`llm_infer` / `reasoning`）时指示条保留上一条说明 + 追加思考标记。
 *
 * 关键边界：往回找「上一条」只在本轮之内 —— 本轮起点是 `message_received` / `task_received`
 * （后端回合开始时写的那条）；起点之前属于上一轮，一律不看。
 */
describe('#628 推理态指示条：保留上一条说明 + 思考标记（workingIndicatorActivity）', () => {
  const bash = (id: number, description: string) => act({
    id,
    activity_type: 'tool_call',
    detail: 'execute_bash',
    metadata: { tool_name: 'execute_bash', tool_arguments: { description } },
  });
  const infer = (id: number) => act({ id, activity_type: 'llm_infer' });
  const reasoning = (id: number) => act({ id, activity_type: 'reasoning', detail: '先想想' });
  const received = (id: number) => act({ id, activity_type: 'message_received' });
  const taskReceived = (id: number, title = '#628 指示条') => act({ id, activity_type: 'task_received', detail: title });
  const finish = (id: number) => act({ id, detail: 'finish_action', metadata: { tool_name: 'finish_action' } });

  it('isReasoningActivity：llm_infer / reasoning 算推理，其余不算', () => {
    expect(isReasoningActivity(infer(1))).toBe(true);
    expect(isReasoningActivity(reasoning(1))).toBe(true);
    expect(isReasoningActivity(bash(1, 'x'))).toBe(false);
    expect(isReasoningActivity(null)).toBe(false);
    expect(isReasoningActivity(undefined)).toBe(false);
  });

  it('最新一条不是推理活动：与 #626 口径完全一致（带说明、reasoning=false）', () => {
    expect(workingIndicatorActivity(t, [received(1), bash(2, '追加值守记录')]))
      .toEqual({ label: '追加值守记录', reasoning: false });
    expect(workingIndicatorActivity(t, [received(1), finish(2)]))
      .toEqual({ label: '', reasoning: false });
    expect(workingIndicatorActivity(t, [])).toEqual({ label: '', reasoning: false });
    expect(workingIndicatorActivity(t, null)).toEqual({ label: '', reasoning: false });
  });

  it('最新一条是 llm_infer：保留上一条（本轮内）可读说明 + reasoning=true', () => {
    expect(workingIndicatorActivity(t, [received(1), bash(2, '追加值守记录'), infer(3)]))
      .toEqual({ label: '追加值守记录', reasoning: true });
  });

  it('最新一条是 reasoning：同上（Operator 要的「… · 思考中...」）', () => {
    expect(workingIndicatorActivity(t, [received(1), bash(2, '追加值守记录'), reasoning(3)]))
      .toEqual({ label: '追加值守记录', reasoning: true });
  });

  it('连续多条推理活动：说明稳定不变（跳过推理活动往回找，不跳回「思考中...」/「思考」）', () => {
    const list = [received(1), bash(2, '追加值守记录'), infer(3), reasoning(4), infer(5), reasoning(6)];
    for (const upto of [3, 4, 5, 6]) {
      expect(workingIndicatorActivity(t, list.filter((item) => item.id <= upto)))
        .toEqual({ label: '追加值守记录', reasoning: true });
    }
  });

  it('非推理活动到来：换成新说明、reasoning 归 false（思考标记消失）', () => {
    expect(workingIndicatorActivity(t, [
      received(1), bash(2, '追加值守记录'), reasoning(3), bash(4, '跑一遍前端门禁'),
    ])).toEqual({ label: '跑一遍前端门禁', reasoning: false });
  });

  it('不跨轮残留：本轮起点（message_received）之前上一轮的说明不许拿来展示', () => {
    const list = [
      received(1), bash(2, '上一轮的说明'), finish(3),   // 上一轮
      received(4), infer(5), reasoning(6),               // 本轮一上来就是推理
    ];
    expect(workingIndicatorActivity(t, list)).toEqual({ label: '', reasoning: true });
  });

  it('回合起点是 task_received 也一样当边界（不越界到上一次任务）', () => {
    const list = [received(1), bash(2, '上一次任务的说明'), taskReceived(3, '新任务标题'), reasoning(4)];
    expect(workingIndicatorActivity(t, list)).toEqual({ label: '', reasoning: true });
  });

  it('本轮内上一条给不出说明（finish_action / agent_state / unknown）时，继续往本轮更早找', () => {
    const list = [
      received(1),
      bash(2, '追加值守记录'),
      act({ id: 3, activity_type: 'agent_state', detail: 'ACTIVE' }),
      act({ id: 4, activity_type: 'unknown' }),
      reasoning(5),
    ];
    expect(workingIndicatorActivity(t, list)).toEqual({ label: '追加值守记录', reasoning: true });
  });

  it('本轮内找不到任何可读的非推理说明 ⇒ 空说明 + reasoning=true（调用方走兜底文案）', () => {
    const list = [received(1), reasoning(2), infer(3)];
    expect(workingIndicatorActivity(t, list)).toEqual({ label: '', reasoning: true });
  });

  it('列表里没有回合起点（无法证明是本轮）⇒ 不猜，走兜底（宁可少说，不跨轮残留）', () => {
    const list = [bash(1, '来路不明的说明'), reasoning(2)];
    expect(workingIndicatorActivity(t, list)).toEqual({ label: '', reasoning: true });
  });

  it('不要求调用方排好序（按 id 兜底排序）', () => {
    const list = [infer(3), bash(2, '追加值守记录'), received(1)];
    expect(workingIndicatorActivity(t, list)).toEqual({ label: '追加值守记录', reasoning: true });
  });
});
