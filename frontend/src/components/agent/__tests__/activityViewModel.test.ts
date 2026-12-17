import { describe, expect, it } from 'vitest';
import {
  META_KEYS,
  buildActivityView,
  flattenToolResult,
  isToolResultCollapsible,
  type Translate,
} from '../activity/activityViewModel';
import type { AgentActivity } from '../../../types';
import { t as tReal } from '../../../i18n';

// #213 ③ S-2② 判据：view-model 对 9 种 Activity 类型的字段映射逐项单测。
// 与 activityStyleHitSet.test.ts 的分工（原 activityDomEquivalence 整树等价快照已按计划删除）：
//   - 那个判「样式命中集是否变少」（结构计数，黑盒）
//   - 这个判「字段映射本身是否正确」（白盒，DOM 看不出来的中间量也能断言）
// 9 种类型：llm_infer / tool_call / compact / agent_state / reasoning / chat_reply /
//           message_received / task_received / unknown

// 用「原样回显 key」的假 t，避免断言依赖文案；带参数时回显 `key|参数`
const t: Translate = (key, named) => (named ? `${key}|${JSON.stringify(named)}` : key);
const resolveTaskRoomName = (teamId: number, taskRoomId: number) => `room-${teamId}-${taskRoomId}`;

function act(overrides: Partial<AgentActivity>): AgentActivity {
  return {
    id: 1,
    team_id: 1,
    agent_id: 1,
    activity_type: 'unknown',
    status: 'succeeded',
    detail: '',
    started_at: '2026-05-08T00:00:00Z',
    duration_ms: 100,
    error_message: null,
    metadata: {},
    ...overrides,
  } as unknown as AgentActivity;
}

function view(overrides: Partial<AgentActivity>) {
  return buildActivityView({ activity: act(overrides), t, resolveTaskRoomName });
}

describe('#213 ③ view-model：9 种 Activity 类型的字段映射', () => {
  it('llm_infer：只要 llm_infer 才显示 model 芯片，且 title 走 llmInfer 文案', () => {
    const v = view({ activity_type: 'llm_infer', detail: 'think', metadata: { model: 'gpt-x' } });
    expect(v.title).toBe('agent.activityType.llmInfer');
    expect(v.model).toBe('gpt-x');
    expect(v.showModelInLlmInfer).toBe(true);
    expect(v.showModelOutsideLlmInfer).toBe(false);
    expect(v.showToolName).toBe(false);
    expect(v.toolResult).toBe('');
  });

  it('llm_infer 失败 + RETRYING：retryText 带 attempt/max，失败态不出摘要', () => {
    const v = view({
      activity_type: 'llm_infer',
      status: 'failed',
      metadata: { request_state: 'RETRYING', retry_attempt: 2, retry_max_attempts: 3 },
    });
    expect(v.retryText).toBe('agent.retryingProgress|{"attempt":2,"max":3}');
    expect(v.summary).toBe('');
    expect(v.stateSymbol).toBe('×');
  });

  it('tool_call（execute_bash）：命令/输出/退出码 + bash 展开标记', () => {
    const v = view({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        command: 'ls',
        tool_arguments: { command: 'ls', description: 'list' },
        tool_result: { stdout: 'a\n', stderr: 'b\n', exit_code: 2 },
      },
    });
    expect(v.toolName).toBe('execute_bash');
    expect(v.executeBashResult).toBe(true);
    expect(v.executeBashCommand).toBe('$ ls');
    expect(v.stdout).toBe('a');
    expect(v.stderr).toBe('b');
    expect(v.exitCode).toBe('return_code=2');
    expect(v.expandedContent).toBe(true);
    expect(v.summaryIsCode).toBe(true);
  });

  it('tool_call（send_chat_msg）：消息体展开 + 房间前缀，且不出工具名芯片', () => {
    const v = view({
      activity_type: 'tool_call',
      detail: 'send_chat_msg',
      metadata: { tool_name: 'send_chat_msg', tool_arguments: { room_name: 'dev', msg: 'hi' } },
    });
    expect(v.expandedMessage).toBe(true);
    expect(v.sendChatMsgContent).toBe('hi');
    expect(v.sendMessagePrefix).toBe('agent.sendToRoomPrefix|{"room":"dev"}');
    expect(v.showToolName).toBe(false);
    expect(v.showErrorMessage).toBe(false);
  });

  it('tool_call（通用工具）：出工具名芯片 + 参数 + 结果，且 metadataToolName 芯片不重复显示', () => {
    const v = view({
      activity_type: 'tool_call',
      detail: 'read_file',
      metadata: { tool_name: 'read_file', tool_arguments: { file_path: '/tmp/a' }, tool_result: 'content' },
    });
    expect(v.showToolName).toBe(true);
    // 假 t 原样回显 key ⇒ displayToolName 判定「无翻译」并回退到原始工具名
    expect(v.displayToolName).toBe('read_file');
    expect(v.toolArguments).toBe('/tmp/a');
    expect(v.showToolArguments).toBe(true);
    expect(v.toolResult).toBe('content');
    expect(v.showMetadataToolName).toBe(false); // tool_call 下不再显示 metadataToolName 芯片
  });

  it('compact：title 走 compact 文案；失败时不出摘要', () => {
    const ok = view({ activity_type: 'compact', detail: 'x' });
    expect(ok.title).toBe('agent.activityType.compact');
    expect(ok.summary).toBe('x');
    const failed = view({ activity_type: 'compact', status: 'failed', detail: 'x', error_message: 'bad' });
    expect(failed.summary).toBe('');
    expect(failed.showErrorMessage).toBe(true);
  });

  it('agent_state：ACTIVE/IDLE 走专门文案且不出摘要，其他 detail 保留摘要', () => {
    const active = view({ activity_type: 'agent_state', detail: 'ACTIVE', status: 'started' });
    expect(active.title).toBe('agent.activityType.startActivity');
    expect(active.summary).toBe('');
    expect(active.stateSymbol).toBe('●');

    const idle = view({ activity_type: 'agent_state', detail: 'idle' });
    expect(idle.title).toBe('agent.activityType.stopAction');

    const other = view({ activity_type: 'agent_state', detail: 'PAUSED' });
    expect(other.title).toBe('agent.activityType.agentState');
    expect(other.summary).toBe('PAUSED');
  });

  it('reasoning：正文进 reasoningContent，不进摘要、不出 inlineTitle', () => {
    const v = view({ activity_type: 'reasoning', detail: 'a\nb\nc\nd' });
    expect(v.reasoningContent).toBe('a\nb\nc\nd');
    expect(v.summary).toBe('');
    expect(v.inlineTitle).toBe(false);
  });

  it('chat_reply：正文进 chatReplyContent（Markdown 块），摘要为空', () => {
    const v = view({ activity_type: 'chat_reply', detail: 'hello\nworld' });
    expect(v.chatReplyContent).toBe('hello\nworld');
    expect(v.chatReplyIsLong).toBe(false);
    expect(v.summary).toBe('');
    expect(v.showReceivedMessages).toBe(false);
  });

  it('message_received：消息列表 + 任务房间标签，showReceivedMessages 为真', () => {
    const v = view({
      activity_type: 'message_received',
      metadata: { messages: [{ sender: 'alice', content: 'hi' }], task_room_id: 9 },
    });
    expect(v.receivedMessages).toEqual([{ sender: 'alice', content: 'hi' }]);
    expect(v.showReceivedMessages).toBe(true);
    expect(v.taskRoomLabel).toBe('agent.finishActionRoomLabel|{"room":"room-1-9"}');
  });

  it('message_received 无消息：showReceivedMessages 为假', () => {
    const v = view({ activity_type: 'message_received', metadata: {} });
    expect(v.receivedMessages).toEqual([]);
    expect(v.showReceivedMessages).toBe(false);
    expect(v.taskRoomLabel).toBe('');
  });

  it('task_received：detail 进 taskTitle，摘要为空', () => {
    const v = view({ activity_type: 'task_received', detail: '修复登录问题' });
    expect(v.title).toBe('agent.activityType.taskReceived');
    expect(v.taskTitle).toBe('修复登录问题');
    expect(v.summary).toBe('');
  });

  it('unknown：title 回退 unknown 文案，摘要回显 detail', () => {
    const v = view({ activity_type: 'unknown', detail: 'something odd' });
    expect(v.title).toBe('agent.activityType.unknown');
    expect(v.summary).toBe('something odd');
  });

  it('非 llm_infer 类型也显示 model 芯片（showModelOutsideLlmInfer）', () => {
    const v = view({ activity_type: 'compact', detail: 'x', metadata: { model: 'm1' } });
    expect(v.model).toBe('m1');
    expect(v.showModelOutsideLlmInfer).toBe(true);
    expect(v.showModelInLlmInfer).toBe(false);
  });

  it('displayToolName：有翻译用翻译，无翻译回退原始工具名', () => {
    const translated: Translate = (key, named) =>
      key === 'agent.toolNames.read_file' ? '读取文件' : (named ? `${key}|${JSON.stringify(named)}` : key);
    const base = act({
      activity_type: 'tool_call',
      detail: 'read_file',
      metadata: { tool_name: 'read_file', tool_arguments: { file_path: '/tmp/a' } },
    });
    expect(buildActivityView({ activity: base, t: translated, resolveTaskRoomName }).displayToolName).toBe('读取文件');
    expect(buildActivityView({ activity: base, t, resolveTaskRoomName }).displayToolName).toBe('read_file');
  });

  it('exec_env=container：出容器徽标；宿主态不出', () => {
    const container = view({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: { tool_name: 'execute_bash', exec_env: 'container', container_name: 'az-box' },
    });
    expect(container.execEnvBadge).toBe('az-box');
    expect(container.execEnvBadgeTitle).toBe('agent.execEnv.container · az-box');

    const host = view({ activity_type: 'tool_call', detail: 'execute_bash', metadata: { tool_name: 'execute_bash' } });
    expect(host.execEnvBadge).toBe('');
    expect(host.execEnvBadgeTitle).toBe('');
  });

  it('超长 tool_result / tool_arguments / stdout 在进 DOM 前截断', () => {
    const bigBase64 = 'A'.repeat(10_000);
    const imgView = view({
      activity_type: 'tool_call',
      detail: 'read_image',
      metadata: {
        tool_name: 'read_image',
        tool_arguments: { path: 'x'.repeat(1_200) },
        tool_result: { base64: bigBase64 },
      },
    });
    expect(imgView.toolResult.length).toBeLessThan(2_100);
    expect(imgView.toolResult).toContain('已截断');
    expect(imgView.toolArguments.length).toBeLessThanOrEqual(501);
    expect(imgView.toolArguments.endsWith('…')).toBe(true);

    const bashView = view({
      activity_type: 'tool_call',
      detail: 'execute_bash',
      metadata: {
        tool_name: 'execute_bash',
        tool_result: { stdout: 'B'.repeat(5_000) },
      },
    });
    expect(bashView.stdout.length).toBeLessThan(2_100);
    expect(bashView.stdout).toContain('已截断');
  });
});

// #376 模块 3：`resolveRawToolResult` 的「正文优先 + message 不遮蔽业务数据」。
//
// 治的失效形态（Operator 截图那条）：`{message: "共 3 个任务", tasks: [...]}` 只显示
// summary 那句，`tasks` 被 `[message, content, text].find(Boolean)` 悄悄吞掉——
// 卡片上看着"成功了但没内容"，而且**没有任何报错**，只能靠人盯。
describe('#376 模块 3：工具结果预览（正文优先 / message 不遮蔽数据）', () => {
  function toolView(toolName: string, toolResult: unknown) {
    return view({
      activity_type: 'tool_call',
      detail: toolName,
      metadata: { tool_name: toolName, tool_result: toolResult },
    });
  }

  it('console help 的 `text` 直接显示，不套 JSON', () => {
    const v = toolView('console', { success: true, text: '# 帮助\n- task ls' });

    expect(v.toolResult).toBe('# 帮助\n- task ls');
    expect(v.toolResult).not.toContain('{');
  });

  it('`task ls`：message 首行在前，业务数据 `tasks` 不被吞', () => {
    const tasks = [
      { id: 1, title: '甲' },
      { id: 2, title: '乙' },
    ];
    const v = toolView('console', { success: true, message: '共 2 个任务', tasks });

    expect(v.toolResult.startsWith('共 2 个任务\n')).toBe(true);
    expect(v.toolResult).toContain('tasks[0].title: 甲');
    expect(v.toolResult).toContain('tasks[1].title: 乙');
  });

  it('`rm --dry-run`：`would_delete` 属于业务数据，必须显示', () => {
    const v = toolView('console', {
      success: true,
      message: '将删除 1 个成员（dry_run，未执行）',
      would_delete: [{ id: 7, name: 'togo2_dev' }],
      dry_run: true,
    });

    expect(v.toolResult.startsWith('将删除 1 个成员')).toBe(true);
    expect(v.toolResult).toContain('would_delete[0].id: 7');
    expect(v.toolResult).toContain('togo2_dev');
    // `dry_run` 是元信息：卡片正文里不重复出现它自己
    // （md 正文里本来就带「dry_run」这个词，所以判的是键形态 `dry_run:`。）
    expect(v.toolResult).not.toContain('dry_run:');
  });

  it('纯 message 回执（无业务数据）保持原样：不多出 JSON 尾巴', () => {
    const v = toolView('finish_action', {
      success: true,
      message: '已结束本轮行动。',
      hint: '不用重复调用',
      error_code: null,
      is_new_created: false,
    });

    expect(v.toolResult).toBe('已结束本轮行动。');
  });

  it('`text` 优先于 `message`（正文已排好版，再拼 message 是重复）', () => {
    const v = toolView('console', { success: true, text: '正文', message: '摘要' });

    expect(v.toolResult).toBe('正文');
  });

  it('只有业务数据、没有 message 时同样展平（不再是 pretty JSON）', () => {
    const v = toolView('console', { success: true, count: 3, total: 9 });

    expect(v.toolResult).toContain('count: 3');
    expect(v.toolResult).toContain('total: 9');
    // 展平的两个可观察特征：没有括号、没有引号
    expect(v.toolResult).not.toContain('{');
    expect(v.toolResult).not.toContain('"');
  });
});

// 元信息键集是**契约**（小马哥 01:55）：验收侧要能 import 后直接断言，不靠读代码。
describe('#376 模块 3：META_KEYS 键集（契约）', () => {
  // 约定 = 小马哥 01:22 的 11 项下限 + 01:55/02:02 裁定纳入的 `truncated` / `result_type`
  // = 13 项。判据用**逐项相等**（不是"包含"）：白名单悄悄扩张/收缩都要在这里红，
  // 这正是这条判据存在的理由。
  it('与约定的 13 项逐项相等', () => {
    const agreed = [
      'success',
      'error_code',
      'is_error',
      'message',
      'hint',
      'note',
      'example',
      'auto_filled_filters',
      'resolved_from_registry',
      'is_new_created',
      'dry_run',
      'truncated',
      'result_type',
    ];

    expect([...META_KEYS].sort()).toEqual([...agreed].sort());
  });

  it('业务数据键不在名单里（否则数据会被静静地吞掉）', () => {
    for (const key of ['tasks', 'would_delete', 'deleted', 'count', 'total']) {
      expect(META_KEYS.has(key), `${key} 不该算元信息`).toBe(false);
    }
  });
});

// #615：JSON 工具结果展平成「每行一个叶子」的可读文本。
//
// 治的失效形态（Operator 2026-12-17 截图）：手机端活动卡片里 `get_agent_info` 的结果
// 只剩 `{` / `"agents": [` / `{` / `"departments": [` / `{…`——2000 字符预览预算被
// pretty JSON 的缩进、引号、独立成行的括号吃光，结果块上的 5 行裁切里一行真字段都没有。
describe('#615 JSON 工具结果展平为可读文本', () => {
  function toolView(toolName: string, toolResult: unknown) {
    return view({
      activity_type: 'tool_call',
      detail: toolName,
      metadata: { tool_name: toolName, tool_result: toolResult },
    });
  }

  // 后端 `get_agent_info`（tools.py L1353-1365）实际返回的形状：列表模式没有 message，
  // 走的是 `resolveRawToolResult` 的「无 message」分支——正是截图里那条路径。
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
      {
        id: 27,
        name: 'xiao_mei',
        display_name: '小美',
        status: 'BUSY',
        departments: null,
      },
    ],
  };

  // #622 起 `get_agent_info` 走**专用排版**（见下方 #622 段）。这里守的是「通用展平路径」
  // 的契约，所以换一个不走专用排版的工具名（`console` 结果是任意 JSON）——同一份夹具。
  it('通用路径：逐行「路径: 值」，键序与后端 JSON 一致', () => {
    const v = toolView('console', AGENT_LIST);

    expect(v.toolResult.split('\n')).toEqual([
      'success: true',
      'agents[0].id: 29',
      'agents[0].name: xiao_ming',
      'agents[0].display_name: 小明',
      'agents[0].status: ON_BOARD',
      'agents[0].departments[0].name: 总部 / 体验部',
      'agents[0].departments[0].position: member',
      'agents[1].id: 27',
      'agents[1].name: xiao_mei',
      'agents[1].display_name: 小美',
      'agents[1].status: BUSY',
      'agents[1].departments: null',
    ]);
    // 括号与引号不占篇幅
    expect(v.toolResult).not.toContain('{');
    expect(v.toolResult).not.toContain('"');
  });

  it('判据有鉴别力：同一夹具走旧 pretty JSON 时，前 5 行（卡片可见区）一个值都没有', () => {
    const fixture = AGENT_LIST;
    const prettyHead = JSON.stringify(fixture, null, 2).split('\n').slice(0, 5).join('\n');
    expect(prettyHead).not.toContain('小明');
    expect(prettyHead).not.toContain('xiao_ming');

    const v = toolView('console', fixture);
    const flatHead = v.toolResult.split('\n').slice(0, 5).join('\n');
    expect(flatHead).toContain('agents[0].display_name: 小明');
  });

  it('同样内容展平后：行数减半、字节更少、没有独占一行的括号（5 行裁切线内全是字段）', () => {
    const fixture = {
      success: true,
      agents: Array.from({ length: 10 }, (_, i) => ({
        id: 100 + i,
        name: `agent_${i}`,
        display_name: `成员${i}`,
        status: 'ON_BOARD',
        departments: [],
      })),
    };

    const flat = flattenToolResult(fixture, t);
    const pretty = JSON.stringify(fixture, null, 2);

    // 行数（卡片真正稀缺的资源：结果块只露 5 行）≈ 减半
    expect(flat.split('\n').length).toBeLessThan(pretty.split('\n').length);
    // 字节也省下来（省下的额度就是后面多露出来的字段）
    expect(flat.length).toBeLessThan(pretty.length);
    // 展平后每行都是「字段名: 值」；pretty 里有独占一行的括号
    expect(flat.split('\n').every((line) => line.includes(': '))).toBe(true);
    expect(pretty.split('\n').filter((line) => !line.includes(':')).length).toBeGreaterThanOrEqual(4);

    // 5 行裁切线以内能看到的字段数：展平 5 个 / pretty 2 个
    // （`{`、`"agents": [`、`    {` 这 3 行是容器开括号，不含值）
    const withValue = (text: string) =>
      text.split('\n').slice(0, 5).filter((line) => {
        const trimmed = line.trim().replace(/,$/, '');
        if (!trimmed.includes(': ')) {
          return false;
        }
        // 行尾是 `{` / `[` ⇒ 这行只是容器开头，值在下面的行里
        return !trimmed.endsWith('{') && !trimmed.endsWith('[');
      }).length;
    expect(withValue(flat)).toBe(5);
    expect(withValue(pretty)).toBe(2);

    // 空数组也占一行（"字段是空" ≠ "字段没返回"）
    expect(flat).toContain('agents[0].departments: []');
  });

  it('空对象 / 空数组不静默消失', () => {
    const v = toolView('console', { success: true, agents: [], meta: {} });

    expect(v.toolResult.split('\n')).toEqual(['success: true', 'agents: []', 'meta: {}']);
  });

  // #622：多行字符串值保留**真实换行**（#615 曾转义成字面 `\n`，把 4891 字符的
  // `task.description` 压成一坨）。续行缩进两个空格 —— 字段行仍在第 0 列。
  it('多行字符串值真实分段：首行跟在 `路径: ` 后面，续行缩进两格', () => {
    const v = toolView('console', { success: true, message: '摘要', rows: [{ note: '第一行\n第二行\n第三行' }] });

    expect(v.toolResult.split('\n')).toEqual([
      '摘要',
      'rows[0].note: 第一行',
      '  第二行',
      '  第三行',
    ]);
    // 判据能红：字面 `\n` 不许再出现
    expect(v.toolResult).not.toContain('\\n');
  });

  it('字符串值不加引号、空串写 ""（不能看着像漏了值）', () => {
    const v = toolView('console', { success: true, message: '摘要', name: '甲', empty: '' });

    expect(v.toolResult).toContain('name: 甲');
    expect(v.toolResult).toContain('empty: ""');
  });

  it('超过最大层数的容器明写省略，不静默丢', () => {
    let deep: Record<string, unknown> = { leaf: '底' };
    for (let i = 0; i < 8; i += 1) {
      deep = { [`lv${8 - i}`]: deep };
    }
    const text = flattenToolResult(deep, t);

    // 假 t 回显 key ⇒ 断言就是「省略提示确实输出到了文本里」
    expect(text).toContain('agent.toolResultTooDeep');
    expect(text).not.toContain('底');
  });

  it('循环引用判死并输出标记，不抛错、不栈溢出', () => {
    const node: Record<string, unknown> = { name: '甲' };
    node.self = node;
    const text = flattenToolResult(node, t);

    expect(text).toContain('name: 甲');
    expect(text).toContain('self: agent.toolResultCircular');
  });

  it('同一对象被两处引用（不是环）不误判成循环引用', () => {
    const shared = { id: 1 };
    const text = flattenToolResult({ a: shared, b: shared }, t);

    expect(text).toBe('a.id: 1\nb.id: 1');
  });

  it('超长结果仍由 truncatePreview 收口，截断提示不丢', () => {
    const long = {
      success: true,
      agents: Array.from({ length: 200 }, (_, i) => ({
        id: i,
        display_name: `成员${i}`,
      })),
    };
    const v = toolView('console', long);

    expect(v.toolResult.length).toBeLessThan(2_100);
    expect(v.toolResult).toContain('已截断，共');
    // 截断提示里的总数是全量展平后的长度，不是被裁过的子集
    const full = flattenToolResult(long, t);
    expect(v.toolResult).toContain(`共 ${full.length} 字符`);
  });

  it('结果块 5 行裁切：超过阈值才需要「展开」入口', () => {
    expect(isToolResultCollapsible('')).toBe(false);
    expect(isToolResultCollapsible('1\n2\n3\n4\n5')).toBe(false);
    expect(isToolResultCollapsible('1\n2\n3\n4\n5\n6')).toBe(true);
    expect(isToolResultCollapsible('字'.repeat(120))).toBe(false);
    expect(isToolResultCollapsible('字'.repeat(121))).toBe(true);
  });
});

// #622：多行字符串值不再被转义成字面 `\n`。
//
// 治的失效形态（Operator 截图 resource_id=289）：`get_task_detail {"task_id":617}` 的
// `task.description`（4891 字符、几十行 Markdown）被 #615 的 `formatResultLeaf` 转义成
// 一整行 `## 来源（…）\n\n「2和3都修复下」 —— 即：\n- ② …` —— 屏幕上是一坨读不完的串。
describe('#622 多行字符串值：真实分段 + 续行缩进', () => {
  function toolView(toolName: string, toolResult: unknown) {
    return view({
      activity_type: 'tool_call',
      detail: toolName,
      metadata: { tool_name: toolName, tool_result: toolResult },
    });
  }

  // 后端 get_task_detail 的实际形状（taskService.get_task 的 task_dict，键序按字母）：
  // {success, task: {…}}，description 是带换行的 Markdown。
  const TASK_DETAIL = {
    success: true,
    task: {
      assignee_id: 37,
      current_block_reason: null,
      depends_on: [],
      description: '## 来源\n\n「2和3都修复下」 —— 即：\n- ② `POST /teams/<id>/modify.json`\n- ③ `PUT …`\n\n## 要交付的可观察结果\n1. 第一条',
      id: 617,
      status: 'DONE',
      title: 'webfetch 支持 JSON',
    },
  };

  // #622 里 `get_task_detail` 已改走**专用排版**（见下一个 describe）。这里守的是
  // c16763de 那条通用修法（多行值保留真换行），所以用不走专用排版的工具名 + 同一份夹具。
  it('通用路径：描述按行分段、续行缩进两格，后面的字段仍在第 0 列', () => {
    const v = toolView('console', TASK_DETAIL);
    const lines = v.toolResult.split('\n');

    expect(lines.slice(0, 3)).toEqual([
      'success: true',
      'task.assignee_id: 37',
      'task.current_block_reason: null',
    ]);
    // 多行值的首行跟在自己的 `路径: ` 后面
    expect(lines).toContain('task.description: ## 来源');
    // 续行缩进两格（含空行 —— 空行也缩进，才能看出它属于这段值）
    expect(lines).toContain('  「2和3都修复下」 —— 即：');
    expect(lines).toContain('  - ② `POST /teams/<id>/modify.json`');
    expect(lines).toContain('  ');
    // 值后面的字段回到第 0 列：不会和描述正文混在一起
    expect(lines).toContain('task.id: 617');
    expect(lines).toContain('task.status: DONE');
    // 判据能红：字面 `\n` 不再出现（改回转义就红）
    expect(v.toolResult).not.toContain('\\n');
  });

  it('值里的空行原样保留（不吞段落）', () => {
    const v = toolView('console', { success: true, message: '摘要', body: '第一段\n\n第二段' });

    expect(v.toolResult.split('\n')).toEqual(['摘要', 'body: 第一段', '  ', '  第二段']);
  });

  it('`\\r\\n` 与裸 `\\r` 归一成 `\\n`，值里不留回车', () => {
    const v = toolView('console', { success: true, message: '摘要', crlf: '甲\r\n乙', cr: '丙\r丁' });

    expect(v.toolResult).not.toContain('\r');
    expect(v.toolResult.split('\n')).toEqual(['摘要', 'crlf: 甲', '  乙', 'cr: 丙', '  丁']);
  });

  it('单行值逐字符不变：不引入缩进、不加引号', () => {
    const v = toolView('console', { success: true, message: '摘要', a: '甲', b: 'a b', c: '' });

    expect(v.toolResult.split('\n')).toEqual(['摘要', 'a: 甲', 'b: a b', 'c: ""']);
  });

  it('多行值同样吃 2000 字符预算，截断提示带全量长度', () => {
    const longDesc = Array.from({ length: 200 }, (_, i) => `- 第 ${i} 条：${'x'.repeat(40)}`).join('\n');
    const v = toolView('console', { success: true, task: { description: longDesc } });

    expect(v.toolResult.length).toBeLessThan(2_100);
    expect(v.toolResult).toContain('已截断，共');
    const full = flattenToolResult({ success: true, task: { description: longDesc } }, t);
    expect(v.toolResult).toContain(`共 ${full.length} 字符`);
    // 截断是按展平后的全量文本算的（续行缩进的 2 个空格也算在内）
    expect(full.length).toBeGreaterThan(longDesc.length);
  });

  it('通用路径的多行值不会被误判成「不用展开」（行数变多 ⇒ 一定可折叠）', () => {
    const v = toolView('console', TASK_DETAIL);

    expect(isToolResultCollapsible(v.toolResult)).toBe(true);
  });
});


// #622（Operator 01:16 口径）：**查询类工具不再走通用展平 + 展开/收起**，
// 8 个 `get_*` + `list_tasks` 各按自己的返回结构给一份可读排版。
//
// 这一组用**真 i18n**（zh-CN）：断言的既是排版也是最终上屏的中文文案
// （假 t 只回显 key，看不出「字段名有没有翻成中文」）。
describe('#622 查询类工具专用排版（真 i18n，zh-CN）', () => {
  const tZh: Translate = (key, named) => tReal(key, named as Record<string, string | number>);

  function dedicatedView(toolName: string, toolResult: unknown) {
    return buildActivityView({
      activity: act({
        activity_type: 'tool_call',
        detail: toolName,
        metadata: { tool_name: toolName, tool_result: toolResult },
      }),
      t: tZh,
      resolveTaskRoomName,
    });
  }

  const DASH = '—';

  it('get_task_detail：头部 + 一行一组的字段 + 步骤链 + 任务说明原样分段 + 事件/最后备注', () => {
    const description = '## 来源\n\n「2和3都修复下」\n- ② 第一条';
    const v = dedicatedView('get_task_detail', {
      success: true,
      task: {
        assignee_id: 37,
        created_at: '2026-12-18 01:16:00.123456',
        creator_id: 6,
        current_block_reason: null,
        current_owner_id: 38,
        current_owner_name: '二部测试',
        current_stage: 1,
        depends_on: [615, 621],
        description,
        events: [],
        events_total: 0,
        folder_id: null,
        id: 617,
        last_note: '已交付，等验收',
        parent_id: null,
        priority: 'HIGH',
        reviewer_id: 38,
        room_id: 70,
        stages: [
          { node_type: 'EXECUTION', owner_id: 6, owner_name: '小马哥', stage_index: 0, stage_status: 'APPROVED' },
          { node_type: 'REVIEW', owner_id: 38, owner_name: '二部测试', stage_index: 1, stage_status: 'ACTIVE' },
        ],
        stages_missing: false,
        status: 'IN_PROGRESS',
        title: 'webfetch 支持 application/json',
        updated_at: '2026-12-18 01:20:00',
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '**任务 #617（进行中）**：webfetch 支持 application/json',
      '依赖任务：#615、#621',
      '**任务步骤**：小马哥（已通过） → 二部测试（进行中）',
      '',
      '最后备注：已交付，等验收',
    ]);
    expect(v.toolResult).not.toContain('## 来源');
    expect(v.toolResult).not.toContain('\\n');
    expect(v.toolResultDedicated).toBe(true);
  });

  it('get_task_detail：事件多时每条一行（id/动作/操作者/时间/内容截 80），不再单出「最后备注」', () => {
    const v = dedicatedView('get_task_detail', {
      success: true,
      task: {
        description: '',
        events: [
          {
            id: 3781,
            action_type: 'COMMENT',
            actor_id: 29,
            content: 'x'.repeat(120),
            created_at: '2026-12-18 01:16:00.000000',
          },
        ],
        events_total: 12,
        id: 622,
        last_note: '不该出现',
        stages_missing: true,
        title: '查询类工具专用排版',
      },
    });
    const lines = v.toolResult.split('\n');

    expect(lines).toContain('**任务步骤**：节点链缺失');
    expect(lines).toContain('#### 事件时间线（共 12 条）');
    expect(lines).toContain(`- **#3781 COMMENT · #29 · 2026-12-18 01:16:00** · ${'x'.repeat(80)}…`);
    expect(v.toolResult).not.toContain('最后备注');
  });

  it('get_task_detail：缺字段一律写 —（「没返回」和「是 0」能分辨），不静默省行', () => {
    const v = dedicatedView('get_task_detail', { success: true, task: { id: 1, title: '只有标题' } });

    expect(v.toolResult.split('\n')).toEqual([
      '**任务 #1**：只有标题',
    ]);
  });

  it('get_agent_info 列表：一人一行「#id 显示名（name）· 状态 · 部门」', () => {
    const v = dedicatedView('get_agent_info', {
      success: true,
      agents: [
        {
          id: 29,
          name: 'xiao_ming',
          display_name: '小明',
          status: 'IDLE',
          departments: [{ name: '总部 / 体验部', position: 'member' }],
        },
        { id: 27, name: 'xiao_mei', display_name: '小美', status: 'ACTIVE', departments: null },
      ],
    });

    expect(v.toolResult.split('\n')).toEqual([
      '成员列表（共 2 人）：',
      '  #29 小明（xiao_ming） · 状态：空闲 · 部门：总部 / 体验部（member）',
      '  #27 小美（xiao_mei） · 状态：忙碌 · 部门：—',
    ]);
  });

  it('get_agent_info 单查：多出模型/在职状态/驱动/可唤醒/授权面/房间', () => {
    const v = dedicatedView('get_agent_info', {
      success: true,
      agent: {
        id: 29,
        name: 'xiao_ming',
        display_name: '小明',
        status: 'IDLE',
        departments: [{ name: '总部 / 体验部', position: 'member' }],
        model: 'claude-opus-4',
        effective_model: 'claude-opus-4-1',
        employ_status: 'ON_BOARD',
        driver: 'claude',
        allow_tools: null,
        allow_skills: ['frontend-design', 'multi-agent-collab-dev-test'],
        rooms: ['xiao_ming', 'xiao_mei_xiao_ming'],
        can_wake_up: false,
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '#29 小明（xiao_ming） · 状态：空闲 · 部门：总部 / 体验部（member）',
      '模型：claude-opus-4 · 生效模型：claude-opus-4-1',
      '在职状态：ON_BOARD · 驱动：claude · 可唤醒：否',
      '允许工具：全部',
      '技能：frontend-design、multi-agent-collab-dev-test',
      '房间：xiao_ming、xiao_mei_xiao_ming',
    ]);
  });

  it('get_agent_info 空结果（agents: []）明写「共 0 人」，不掉回通用展平', () => {
    const v = dedicatedView('get_agent_info', { success: true, agents: [] });

    expect(v.toolResult).toBe('成员列表（共 0 人）');
    expect(v.toolResultDedicated).toBe(true);
  });

  it('get_dept_info：部门树逐层缩进，责任/主管/成员齐全', () => {
    const v = dedicatedView('get_dept_info', {
      success: true,
      dept: {
        dept_id: 1,
        dept_name: '总部',
        dept_responsibility: '',
        manager: '小美',
        members: ['小明', '小美'],
        member_count: 2,
        children: [
          {
            dept_id: 2,
            dept_name: '体验部',
            dept_responsibility: '负责用户体验研究、界面设计及产品体验优化',
            manager: 'xiao_mei',
            members: ['小明'],
            member_count: 1,
            children: [],
          },
        ],
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '#1 总部',
      '主管：小美 · 成员（2 人）：小明、小美',
      '子部门（1）：',
      '  #2 体验部',
      '  部门责任：负责用户体验研究、界面设计及产品体验优化',
      '  主管：xiao_mei · 成员（1 人）：小明',
    ]);
  });

  it('get_room_info 单查：带当前轮次与消息数', () => {
    const v = dedicatedView('get_room_info', {
      success: true,
      room: {
        room_id: 70,
        room_name: 'togo2_test_xiao_ming',
        room_type: 'PRIVATE',
        state: 'IDLE',
        members: ['小明', '二部测试'],
        member_count: 2,
        tags: ['CONTROL'],
        current_turn: 12,
        total_messages: 128,
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '#70 togo2_test_xiao_ming · PRIVATE · IDLE · 成员（2 人）：小明、二部测试 · 标签：CONTROL',
      '当前轮次：12 · 消息数：128',
    ]);
  });

  it('get_role_template：提示词（soul）像任务说明一样原样分段', () => {
    const soul = '你是资深 UI 设计师。\n\n要点一\n要点二';
    const v = dedicatedView('get_role_template', {
      success: true,
      role_template: {
        id: 5,
        name: 'ui_designer',
        display_name: 'UI 设计师',
        type: 'BUILTIN',
        soul,
        updated_at: '2026-12-01 10:00:00.000000',
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '角色模板 ui_designer（UI 设计师）',
      '类型：BUILTIN · ID：#5 · 更新时间：2026-12-01 10:00:00',
      `提示词（${soul.length} 字符）：`,
      '你是资深 UI 设计师。',
      '',
      '要点一',
      '要点二',
    ]);
    expect(v.toolResult).toContain(`提示词（${soul.length} 字符）：\n${soul}`);
  });

  it('get_resource：头部 + 类型/大小/创建者 + 说明 + 创建时间/sha256 短码', () => {
    const v = dedicatedView('get_resource', {
      success: true,
      resource: {
        id: 289,
        resource_path: '/reports/622.md',
        mime_type: 'text/markdown',
        description: '交付说明',
        creator_id: 29,
        size_bytes: 2048,
        sha256: 'abcdef0123456789abcdef',
        created_at: '2026-12-18 01:40:00.000000',
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '资源 #289 /reports/622.md',
      '类型：text/markdown · 大小：2.0 KB · 创建者：#29',
      '说明：交付说明',
      '创建时间：2026-12-18 01:40:00 · sha256：abcdef0123456789…',
    ]);
  });

  it('get_task_event：操作者/时间/任务 + 状态流转 + 内容原文分段', () => {
    const content = '第一行\n第二行';
    const v = dedicatedView('get_task_event', {
      success: true,
      event: {
        id: 3781,
        action_type: 'COMMENT',
        actor_id: 29,
        actor_name: '小明',
        created_at: '2026-12-18 01:16:00.000000',
        task_id: 622,
        task_title: '活动卡片 JSON 结果',
        from_status: 'IN_PROGRESS',
        to_status: 'WAIT_REVIEW',
        from_stage: 0,
        to_stage: 1,
        content,
      },
    });

    expect(v.toolResult.split('\n')).toEqual([
      '**所属任务**：#622 活动卡片 JSON 结果',
      '**操作者**：小明',
      '**状态流转**：进行中 → 待验收',
    ]);
    expect(v.toolResult).not.toContain('第一行');
  });

  it('get_time：返回的 message 原样上屏（成功/未知时区都只有一句 message）', () => {
    const v = dedicatedView('get_time', { success: true, message: '当前时间：2026-12-18 01:50:00 Asia/Shanghai' });

    expect(v.toolResult).toBe('当前时间：2026-12-18 01:50:00 Asia/Shanghai');
    expect(v.toolResultDedicated).toBe(true);
  });

  it('list_tasks：一条任务两行（状态/优先级/标题 + 处理人/验收人/当前持棒），空列表写「（空）」', () => {
    const v = dedicatedView('list_tasks', {
      success: true,
      count: 2,
      total: 9,
      limit: 20,
      view: 'holding',
      tasks: [
        {
          id: 622,
          status: 'IN_PROGRESS',
          priority: 'HIGH',
          title: '查询类工具专用排版',
          assignee_name: '小明',
          reviewer_name: '二部测试',
          current_owner_name: '小明',
        },
        { id: 615, status: 'DONE', priority: 'NORMAL', title: '工具结果展平' },
      ],
    });

    expect(v.toolResult.split('\n')).toEqual([
      '任务列表（本页 2 条 / 共 9 条） · 视角：holding：',
      '  #622 进行中 · 高 · 查询类工具专用排版',
      '    处理人：小明 · 验收人：二部测试 · 当前持棒：小明',
      '  #615 已完成 · 普通 · 工具结果展平',
      `    处理人：${DASH} · 验收人：${DASH} · 当前持棒：${DASH}`,
    ]);

    const empty = dedicatedView('list_tasks', { success: true, count: 0, total: 0, limit: 20, tasks: [] });
    expect(empty.toolResult.split('\n')).toEqual(['任务列表（本页 0 条 / 共 0 条）：', '  （空）']);
  });

  it('专用排版同样吃 2000 字符预算：截断提示带全量长度，且仍标 dedicated', () => {
    const longDesc = Array.from({ length: 200 }, (_, i) => `- 第 ${i} 条：${'x'.repeat(40)}`).join('\n');
    const v = dedicatedView('get_role_template', { success: true, role_template: { id: 617, name: '长提示词', soul: longDesc } });

    expect(v.toolResult.length).toBeLessThan(2_100);
    expect(v.toolResult).toContain('…（已截断，共');
    expect(v.toolResult).toMatch(/…（已截断，共 \d+ 字符）$/);
    // 全量长度要大于正文本身（头部字段也算进去了）
    const total = Number(/共 (\d+) 字符/.exec(v.toolResult.split('\n').pop() ?? '')?.[1] ?? '0');
    expect(total).toBeGreaterThan(longDesc.length);
    expect(v.toolResultDedicated).toBe(true);
  });

  it('失败回执（success: false）交回通用路径：只有 message，不吞错误信息', () => {
    const v = dedicatedView('get_task_detail', { success: false, message: '任务不存在 #999' });

    expect(v.toolResultDedicated).toBe(false);
    expect(v.toolResult).toBe('任务不存在 #999');
  });

  it('结构对不上（缺 task/agent/room…）也回落到通用路径，不硬排版', () => {
    for (const [tool, payload] of [
      ['get_task_detail', { success: true }],
      ['get_agent_info', { success: true }],
      ['get_dept_info', { success: true }],
      ['get_room_info', { success: true }],
      ['get_role_template', { success: true }],
      ['get_resource', { success: true }],
      ['get_task_event', { success: true }],
      ['list_tasks', { success: true }],
    ] as [string, unknown][]) {
      const v = dedicatedView(tool, payload);
      expect(v.toolResultDedicated, tool).toBe(false);
    }
  });

  it('不在名单里的工具一律走通用路径（不回退 #615/#622 的展平能力）', () => {
    const v = dedicatedView('console', { success: true, message: '已结束本轮行动。' });

    expect(v.toolResult).toBe('已结束本轮行动。');
    expect(v.toolResultDedicated).toBe(false);
  });

  it('start_chat 失败时仍保留「发起聊天」行内标题，不因 error_message 吞掉标题', () => {
    const v = view({
      activity_type: 'tool_call',
      status: 'failed',
      detail: 'start_chat',
      error_message: '未找到成员: 小明',
      metadata: {
        tool_name: 'start_chat',
        tool_arguments: { agent_name: '小明' },
      },
    });

    expect(v.inlineTitle).toBe(true);
    expect(v.title).toBe('agent.activityType.startChat');
    expect(v.startChatTarget).toContain('小明');
    expect(v.showErrorMessage).toBe(true);
  });

  it('update_task：只展示任务、状态流转与备注，不再铺原始字段', () => {
    const v = dedicatedView('update_task', {
      success: true,
      action: 'commented',
      message: '已追加评论（任务状态未变更）',
      comment: {
        id: 3785,
        content: '命名澄清：控制台房间列表和房间列表是同一份',
        from_status: null,
        to_status: null,
      },
      task: {
        id: 623,
        title: '控制房间房间名：前端统一取所属 agent 的 display_name',
        status: 'IN_PROGRESS',
        description: '很长的任务说明不该铺出来',
      },
    });

    expect(v.toolResultDedicated).toBe(true);
    expect(v.toolResult).toBe([
      '**状态**：进行中',
      '备注：命名澄清：控制台房间列表和房间列表是同一份',
    ].join('\n'));
    expect(v.toolResult).not.toContain('comment.action_type');
    expect(v.toolResult).not.toContain('很长的任务说明');
  });

  it('update_task 流转态：显示「旧状态 → 新状态」', () => {
    const v = dedicatedView('update_task', {
      success: true,
      event: {
        from_status: 'IN_PROGRESS',
        to_status: 'WAIT_REVIEW',
        content: '已提交验收',
      },
      task: {
        id: 623,
        title: '控制房间房间名',
        status: 'WAIT_REVIEW',
      },
    });

    expect(v.toolResult).toBe([
      '**状态**：进行中 → 待验收',
      '备注：已提交验收',
    ].join('\n'));
  });

  it('update_task 历史记录仅带 message 流转文案时也能解析「旧状态 → 新状态」', () => {
    const v = dedicatedView('update_task', {
      success: true,
      action: 'advanced',
      message: '任务已完成（末节点交棒）：REVIEWING → DONE',
      task: {
        id: 624,
        title: 'PC 任务列表',
        status: 'DONE',
      },
    });

    expect(v.toolResult).toBe('**状态**：验收中 → 已完成');
  });
});
