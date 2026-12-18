import type { AgentActivity } from '../../types';
import {
  computeToolName,
  displayToolName,
  getActivityTaskTitle,
  getActivityToolCommand,
  getExecuteBashDescription,
  getStartChatTarget,
  type Translate,
} from '../agent/activity/activityViewModel';

/**
 * #626：活动指示条（`ChatWorkingIndicator` 的手机端 bar / PC stream 两个变体）上那句
 * 「最新一条运行活动的说明」。
 *
 * Operator 现场：指示条只有「小马哥 处理中 … ›」，看不出他在干什么；而「运行活动」页里
 * 同一时刻的工具卡标题是「执行命令 · 追加值守记录」。本模块只做**活动对象 → 一句短说明**
 * 的纯映射（不碰 DOM、不读 store），复用 `activityViewModel` 里活动卡已有的取值口径，
 * 避免两处对同一条活动各说各话。
 *
 * 约定：
 * - 返回**空串** = 这条活动没有可读的「在做什么」⇒ 调用方回退到原来的「{name} 处理中」；
 * - 返回值一律压成**单行**（换行 / 连续空白 → 单个空格），过长由 CSS `text-overflow: ellipsis` 截断；
 * - 只读传进来的**最新一条**，不往回翻找（翻找会把上一轮的说明当成这一轮的，属于残留）。
 */

/** 把任意文本压成单行：换行 / 制表 / 连续空白都并成一个空格。 */
function singleLine(text: unknown): string {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

/** 取文件类工具的目标文件名（只取 basename：整条路径太长，指示条里看不到重点）。 */
function fileBasename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** 工具调用的「目标」短文案：文件类给文件名，建容器给镜像名，其余不给。 */
function toolTarget(activity: AgentActivity, toolName: string): string {
  const toolArguments = activity.metadata?.tool_arguments;
  if (!toolArguments || typeof toolArguments !== 'object') {
    return '';
  }
  const args = toolArguments as Record<string, unknown>;
  if (toolName === 'write_file' || toolName === 'read_file' || toolName === 'edit') {
    return fileBasename(singleLine(args.file_path));
  }
  if (toolName === 'create_container') {
    return singleLine(args.image);
  }
  return '';
}

/**
 * 一条活动 → 指示条上的短说明。返回空串表示「这条活动不必展示说明」。
 */
export function latestActivityLabel(
  t: Translate,
  activity: AgentActivity | null | undefined,
): string {
  if (!activity) {
    return '';
  }

  const type = activity.activity_type;

  if (type === 'agent_state') {
    // ACTIVE / IDLE 说的是「在不在」而不是「在干什么」，指示条本身已经在表达这件事。
    return '';
  }

  if (type === 'tool_call') {
    const toolName = computeToolName(activity);
    if (!toolName) {
      return t('agent.activityType.toolCall');
    }
    if (toolName === 'finish_action') {
      // 一轮的收尾动作：它一出现，这一轮马上结束（指示条随之消失）；不回退去显示别的活动。
      return '';
    }
    if (toolName === 'execute_bash') {
      // 活动卡上那句「执行命令 · 追加值守记录」里的描述，就是 Operator 要的「说明」。
      return singleLine(getExecuteBashDescription(activity, toolName))
        || singleLine(getActivityToolCommand(activity))
        || displayToolName(t, toolName);
    }
    if (toolName === 'create_task' || toolName === 'update_task') {
      return singleLine(getActivityTaskTitle(t, activity, toolName))
        || displayToolName(t, toolName);
    }
    if (toolName === 'start_chat') {
      const target = singleLine(getStartChatTarget(t, activity, toolName));
      const base = displayToolName(t, toolName);
      return target ? `${base} ${target}` : base;
    }
    const base = displayToolName(t, toolName);
    const target = toolTarget(activity, toolName);
    return target ? `${base} · ${target}` : base;
  }

  switch (type) {
    case 'reasoning':
      return t('agent.activityType.reasoning');
    case 'chat_reply':
      return t('agent.activityType.chatReply');
    case 'llm_infer':
      return t('chat.workingLlmInfer');
    case 'message_received':
      return t('agent.activityType.messageReceived');
    case 'task_received':
      return singleLine(activity.detail) || t('agent.activityType.taskReceived');
    case 'compact':
      return t('agent.activityType.compact');
    default:
      // `unknown` 等给不出可读说明的：回退到「{name} 处理中」。
      return '';
  }
}

/**
 * 从该 Agent 的实时活动列表里挑「最新一条」的说明。
 *
 * 列表按 id 升序（见 runtimeStore `upsertAgentActivity` / `seedAgentActivities`），
 * 所以最新一条在末尾；这里再用 id 兜底取一次最大，避免调用方传进来没排好序的数组。
 * 取不到（空列表 / 说明为空 / 缺字段）一律返回空串，由调用方回退原文案。
 */
export function latestActivityLabelFromList(
  t: Translate,
  activities: readonly AgentActivity[] | null | undefined,
): string {
  if (!activities || activities.length === 0) {
    return '';
  }
  let latest: AgentActivity | null = null;
  for (const activity of activities) {
    if (!latest || activity.id >= latest.id) {
      latest = activity;
    }
  }
  return latestActivityLabel(t, latest);
}

/**
 * #628：推理活动（模型推理 `llm_infer` / 思考 `reasoning`）。
 *
 * Operator 现场：推理时间占大多数，最新一条活动常常就是它，于是指示条只剩「思考中...」/
 * 「思考」，看不出刚才在干什么。这两类活动在指示条上**不作为说明**，而是"追加在
 * 上一条说明后面的思考标记"的触发条件（见 `workingIndicatorActivity`）。
 */
export function isReasoningActivity(activity: AgentActivity | null | undefined): boolean {
  if (!activity) {
    return false;
  }
  return activity.activity_type === 'llm_infer' || activity.activity_type === 'reasoning';
}

/**
 * #628：「本轮（当前这次处理中）」的起点活动。
 *
 * 后端在回合开始时写这两条（`agentTurnRunner`: 任务回合写 `TASK_RECEIVED`、房间回合写
 * `MESSAGE_RECEIVED`；一次 turn 内不会再有别的回合起点）。往回找「上一条说明」时用它做
 * 边界：**比起点更早的活动属于上一轮，一律不看**——否则会把上一轮/上一次任务的说明
 * 当成本轮的在做事说明（Operator 明确不要这种残留）。
 */
function isTurnStartActivity(activity: AgentActivity): boolean {
  return activity.activity_type === 'message_received' || activity.activity_type === 'task_received';
}

/** #628：指示条要展示什么。 */
export interface WorkingIndicatorActivity {
  /** 要展示的活动说明；空串 = 没有可读说明，调用方回退「{name} 处理中」。 */
  label: string;
  /** 最新一条是推理活动 ⇒ 调用方在文案后面追加「思考中...」标记。 */
  reasoning: boolean;
}

/**
 * #628：从实时活动列表里算出指示条的「说明 + 是否推理中」。
 *
 * 口径：
 * - 最新一条**不是**推理活动 ⇒ 与 #626 完全一致（用这一条自己的说明，不带思考标记）；
 * - 最新一条**是**推理活动（`llm_infer` / `reasoning`）⇒ 保留**上一条**可读的非推理活动说明，
 *   并把 `reasoning` 置 true 让调用方追加思考标记；
 * - 往回找只在本轮之内：**遇到最近一个回合起点（`message_received` / `task_received`）就停**，
 *   起点本身不当说明、起点之前（上一轮）不看；列表里找不到回合起点也停（无法证明是本轮
 *   ⇒ 宁可回退原文案，不冒跨轮残留的险）；
 * - 连续多条推理活动期间，往回找会跳过它们，结果稳定不变（不跳回「模型推理」）；
 * - 本轮之内找不到任何可读的非推理说明 ⇒ 返回空说明 + `reasoning: true`（#631 起调用方
 *   走「{name} · 思考中...」——带思考标记就不再出现「处理中」；本模块判定未变）。
 *
 * 列表不要求已排序（按 id 兜底排序后再找）。
 */
export function workingIndicatorActivity(
  t: Translate,
  activities: readonly AgentActivity[] | null | undefined,
): WorkingIndicatorActivity {
  if (!activities || activities.length === 0) {
    return { label: '', reasoning: false };
  }

  const sorted = [...activities].sort((left, right) => left.id - right.id);
  const latest = sorted[sorted.length - 1];

  if (!isReasoningActivity(latest)) {
    return { label: latestActivityLabel(t, latest), reasoning: false };
  }

  // 最新一条是推理活动：先定本轮起点（最近一个回合起点），再在起点之后往回找。
  let turnStartIndex = -1;
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    if (isTurnStartActivity(sorted[index])) {
      turnStartIndex = index;
      break;
    }
  }
  if (turnStartIndex < 0) {
    return { label: '', reasoning: true };
  }

  for (let index = sorted.length - 2; index > turnStartIndex; index -= 1) {
    const candidate = sorted[index];
    if (isReasoningActivity(candidate)) {
      continue;
    }
    const label = latestActivityLabel(t, candidate);
    if (label) {
      return { label, reasoning: true };
    }
  }

  return { label: '', reasoning: true };
}
