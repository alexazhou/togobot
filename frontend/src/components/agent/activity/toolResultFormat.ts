import type { Translate } from './activityViewModel';

/**
 * #622：查询类工具的**专用排版**。
 *
 * 背景（Operator 2026-12-18 01:05 截图 + 01:16 口径）：
 * - `get_task_detail` 的 `task.description`（几十行 Markdown）在通用展平路径里被压成一坨；
 * - Operator 的裁定是：**这些查询类工具不该走通用「展平文本 + 展开/收起」**，前端按各自的
 *   返回结构给一份专门的可读排版（`get_*` 8 个 + `list_tasks` 简单版）。
 *
 * 设计约束（与通用展平路径的分工）：
 * - 这里只做「结构化 → 可读文本」的映射，**不改后端结构、不改接口**；
 * - 多行值（任务说明、提示词、事件内容）**保留真实换行**直接展示，不转义、不折叠；
 * - 输出仍是纯文本：由外层 `truncatePreview` 按 2000 字符预算收口并给出「…（已截断，共 N 字符）」，
 *   截断提示与预算都不变（`get_task_detail` 也不放展开按钮）；
 * - **拿不到就写 `—`**（不写 0 / 不省略整行）：缺字段与「值是空」必须能分辨；
 * - 结构对不上（不是对象、缺关键字段、`success: false`）一律返回 `null` ⇒ 交回通用路径
 *   （失败回执只显示 `message`），避免"专用排版把错误信息吞了"。
 */

/** 走专用排版的工具名（8 个 `get_*` + `list_tasks` + `list_task_events`）。 */
export const DEDICATED_TOOL_RESULT_TOOLS = [
  'get_task_detail',
  'get_agent_info',
  'get_dept_info',
  'get_room_info',
  'get_role_template',
  'get_resource',
  'get_task_event',
  'get_time',
  'list_tasks',
  'list_task_events',
  'update_task',
  'create_task',
  'finish_job',
  'confirm_job',
] as const;

const DEDICATED_TOOL_SET: ReadonlySet<string> = new Set<string>(DEDICATED_TOOL_RESULT_TOOLS);

export function isDedicatedToolResultTool(toolName: string): boolean {
  return DEDICATED_TOOL_SET.has(toolName);
}

type Rec = Record<string, unknown>;

/** 空值占位：缺字段写 `—`，不写 0 / 不省略（"没有"与"空"必须能分辨）。 */
const DASH = '—';

function rec(value: unknown): Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 单值 → 文本：字符串去首尾空白，数字/布尔直接转，其余空串。 */
function text(value: unknown): string {
  if (typeof value === 'string') {
    return value.replace(/\r\n|\r/g, '\n').trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/** 压成单行（事件内容、部门名这类嵌在一行里的值）。 */
function oneLine(value: unknown): string {
  return text(value).replace(/\s+/g, ' ');
}

function dash(value: unknown): string {
  const flat = oneLine(value);
  return flat === '' ? DASH : flat;
}

/** 单行摘要：超长就截断（只用于嵌在行内的内容，正文仍走多行原文）。 */
function clip(value: unknown, max: number): string {
  const flat = oneLine(value);
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** 时间：后端是 `YYYY-MM-DD HH:MM:SS.ffffff`，只留到秒。 */
function timeText(value: unknown): string {
  const raw = text(value);
  if (raw === '') {
    return DASH;
  }
  return raw.replace('T', ' ').slice(0, 19);
}

const kv = (label: string, value: string): string => `${label}：${value}`;

/** 同一行的多个字段用 ` · ` 连起来（空串自动跳过）。 */
function dot(...parts: string[]): string {
  return parts.filter((part) => part !== '').join(' · ');
}

/**
 * 枚举值翻译：有文案就用文案，**没文案就回显原值**（不把枚举名吞成空）。
 * 假 `t`（单测里回显 key）会走回显分支 ⇒ 用例断言的是原值，不绑文案。
 */
function enumText(t: Translate, key: string, raw: string): string {
  if (raw === '') {
    return DASH;
  }
  const label = t(key);
  return label === key ? raw : label;
}

function taskStatusText(t: Translate, value: unknown): string {
  const raw = oneLine(value);
  return enumText(t, `agent.taskStatus.${raw}`, raw);
}

function taskPriorityText(t: Translate, value: unknown): string {
  const raw = oneLine(value);
  return enumText(t, `taskBoard.priority.${raw}`, raw);
}

function agentStatusText(t: Translate, value: unknown): string {
  const raw = oneLine(value);
  return enumText(t, `agent.status.${raw.toLowerCase()}`, raw);
}

function stageTypeText(t: Translate, value: unknown): string {
  const raw = oneLine(value);
  if (raw === 'EXECUTION') {
    return t('agent.taskStageTypeExecution');
  }
  if (raw === 'REVIEW') {
    return t('agent.taskStageTypeReview');
  }
  return dash(raw);
}

const STAGE_STATUS_KEYS: Record<string, string> = {
  WAITING: 'agent.taskStageStatusWaiting',
  READY: 'agent.taskWorkflowPendingClaim',
  ACTIVE: 'agent.toolResultStageActive',
  APPROVED: 'agent.taskStageStatusApproved',
  REJECTED: 'agent.taskStageStatusRejected',
  COMPLETED: 'agent.taskStageStatusCompleted',
};

function stageStatusText(t: Translate, value: unknown): string {
  const raw = oneLine(value);
  if (raw === '') {
    return DASH;
  }
  const key = STAGE_STATUS_KEYS[raw];
  return key ? enumText(t, key, raw) : raw;
}

/** `#12` / `—`：ID 类字段统一带井号。 */
function idText(value: unknown): string {
  if (typeof value === 'number') {
    return `#${value}`;
  }
  const raw = oneLine(value);
  return raw === '' ? DASH : `#${raw}`;
}

/**
 * 事件 actor 标签：**id 与 name 同时可见**（#730）。
 *
 * 有展示名 ⇒ `小马哥(#6)`；无展示名（老数据/未解析）⇒ 退化成 `#6`；
 * 只有名字没有 id ⇒ 只给名字（不写 `小马哥(—)`）。
 */
function actorLabel(name: unknown, id: unknown): string {
  const label = oneLine(name);
  const idPart = idText(id);
  if (label === '') {
    return idPart;
  }
  return idPart === DASH ? label : `${label}(${idPart})`;
}

/**
 * 事件时间线的一行（`get_task_detail` 与 `list_task_events` 共用同一排版）。
 * `#4361 CLAIM · 小马哥(#6) · 2026-12-25 02:19:13 · 内容摘要`
 */
function eventTimelineLine(event: Rec): string {
  const action = oneLine(event.action_type) || DASH;
  return `- **${idText(event.id)} ${action} · ${actorLabel(event.actor_name, event.actor_id)} · ${timeText(event.created_at)}** · ${clip(event.content, 80)}`;
}

/** 名单：`小明、小美`（空名单写 `—`）。 */
function nameList(values: unknown): string {
  const names = list(values).map((item) => oneLine(item)).filter((item) => item !== '');
  return names.length === 0 ? DASH : names.join('、');
}

/** `值（N 字符）`：多行正文前的字数提示，让"被截断"和"本来就这么长"能分辨。 */
function charsHint(t: Translate, value: string): string {
  return t('agent.toolResultChars', { count: value.length });
}

// ---------------------------------------------------------------------------
// 各工具
// ---------------------------------------------------------------------------

/** `get_time`：返回体就是一句 `message`（成功/未知时区都是），原样展示。 */
function formatGetTime(payload: Rec): string | null {
  const message = text(payload.message);
  return message === '' ? null : message;
}

/** `get_task_detail`：`{success, task: {...}}`。 */
function formatGetTaskDetail(t: Translate, payload: Rec): string | null {
  const task = rec(payload.task);
  if (Object.keys(task).length === 0) {
    return null;
  }
  const lines: string[] = [];

  const taskId = typeof task.id === 'number' ? task.id : dash(task.id);
  const statusLabel = task.status !== undefined && task.status !== null && String(task.status).trim() !== ''
    ? `（${taskStatusText(t, task.status)}）`
    : '';
  lines.push(t('agent.toolResultTaskHead', {
    id: `${taskId}${statusLabel}`,
    title: dash(task.title),
  }));

  const stages = list(task.stages).map((item) => rec(item));

  const relationParts: string[] = [];
  if (typeof task.parent_id === 'number') {
    relationParts.push(kv(t('agent.toolResultParentTask'), idText(task.parent_id)));
  }
  const deps = list(task.depends_on);
  if (deps.length > 0) {
    relationParts.push(kv(t('agent.taskDependsOnLabel'), deps.map((item) => idText(item)).join('、')));
  }
  if (relationParts.length > 0) {
    lines.push(dot(...relationParts));
  }

  const blockReason = oneLine(task.current_block_reason);
  if (blockReason !== '') {
    lines.push(kv(t('agent.taskBlockReasonLabel'), clip(blockReason, 200)));
  }

  if (stages.length > 0) {
    const steps = stages.map((stage) => {
      const owner = oneLine(stage.owner_name);
      const who = owner !== '' ? owner : idText(stage.owner_id);
      return `${who}（${stageStatusText(t, stage.stage_status)}）`;
    });
    lines.push(kv(`**${t('agent.taskWorkflowLabel')}**`, steps.join(' → ')));
  } else if (task.stages_missing === true) {
    lines.push(kv(`**${t('agent.taskWorkflowLabel')}**`, t('agent.toolResultStagesMissing')));
  }

  const events = list(task.events).map((item) => rec(item));
  const eventsTotal = typeof task.events_total === 'number' ? task.events_total : events.length;
  if (events.length > 0) {
    lines.push('');
    lines.push(`#### ${t('agent.taskEventsLabel')}（${t('agent.taskEventsTotal', { count: eventsTotal })}）`);
    for (const event of events) {
      lines.push(eventTimelineLine(event));
    }
  } else {
    const lastNote = oneLine(task.last_note);
    if (lastNote !== '') {
      lines.push('');
      lines.push(kv(t('agent.toolResultLastNote'), clip(lastNote, 120)));
    }
  }

  return lines.join('\n');
}

/** 成员卡一行：`#29 小明（xiao_ming）· 状态：空闲 · 部门：总部 / 体验部（成员）` */
function agentLine(t: Translate, agent: Rec): string {
  const name = oneLine(agent.name);
  const display = oneLine(agent.display_name);
  const head = display !== '' && display !== name
    ? `${idText(agent.id)} ${display}（${name || DASH}）`
    : `${idText(agent.id)} ${name || display || DASH}`;
  const departments = list(agent.departments)
    .map((item) => rec(item))
    .map((dept) => {
      const deptName = oneLine(dept.name) || DASH;
      const position = oneLine(dept.position);
      return position === '' ? deptName : `${deptName}（${position}）`;
    });
  const parts = [
    head,
    kv(t('agent.activityStatusLabel'), agentStatusText(t, agent.status)),
    kv(t('agent.toolResultDepartments'), departments.length === 0 ? DASH : departments.join('、')),
  ];
  const errorSummary = oneLine(agent.error_summary);
  if (errorSummary !== '') {
    parts.push(kv(t('agent.toolResultErrorSummary'), clip(errorSummary, 80)));
  }
  return dot(...parts);
}

/** `get_agent_info`：列表 `{success, agents: [...]}` / 单查 `{success, agent: {...}}`。 */
function formatGetAgentInfo(t: Translate, payload: Rec): string | null {
  const agents = list(payload.agents).map((item) => rec(item));
  const agent = rec(payload.agent);

  if (agents.length > 0) {
    const lines = [`${t('agent.toolResultAgentsHead', { count: agents.length })}：`];
    for (const item of agents) {
      lines.push(`  ${agentLine(t, item)}`);
    }
    return lines.join('\n');
  }

  if (Object.keys(agent).length === 0) {
    // `agents: []`（合法的空结果）不能掉回通用展平 ⇒ 明写"共 0 人"。
    if (Array.isArray(payload.agents)) {
      return t('agent.toolResultAgentsHead', { count: 0 });
    }
    return null;
  }

  const lines: string[] = [agentLine(t, agent)];
  const model = oneLine(agent.model);
  const effectiveModel = oneLine(agent.effective_model);
  lines.push(dot(
    kv(t('agent.activityModelLabel'), model === '' ? DASH : model),
    kv(t('agent.toolResultEffectiveModel'), effectiveModel === '' ? DASH : effectiveModel),
  ));
  lines.push(dot(
    kv(t('agent.toolResultEmployStatus'), dash(agent.employ_status)),
    kv(t('agent.toolResultDriver'), dash(agent.driver)),
    kv(t('agent.toolResultCanWakeUp'), agent.can_wake_up === true
      ? t('agent.toolResultYes')
      : agent.can_wake_up === false
        ? t('agent.toolResultNo')
        : DASH),
  ));
  lines.push(kv(t('agent.allowTools'), agent.allow_tools === null || agent.allow_tools === undefined
    ? t('agent.toolResultAll')
    : dash(Array.isArray(agent.allow_tools) ? nameList(agent.allow_tools) : agent.allow_tools)));
  lines.push(kv(t('agent.skills'), agent.allow_skills === null || agent.allow_skills === undefined
    ? t('agent.toolResultAll')
    : dash(Array.isArray(agent.allow_skills) ? nameList(agent.allow_skills) : agent.allow_skills)));
  lines.push(kv(t('agent.toolResultRooms'), nameList(agent.rooms)));
  const errorSummary = oneLine(agent.error_summary);
  if (errorSummary !== '') {
    lines.push(kv(t('agent.toolResultErrorSummary'), clip(errorSummary, 200)));
  }
  return lines.join('\n');
}

/** 部门节点（递归）：子部门逐层缩进。 */
function deptLines(t: Translate, node: Rec, depth: number): string[] {
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  const head = `${indent}${idText(node.dept_id)} ${oneLine(node.dept_name) || DASH}`;
  lines.push(head);
  const responsibility = oneLine(node.dept_responsibility);
  if (responsibility !== '') {
    lines.push(`${indent}${kv(t('dept.responsibility'), clip(responsibility, 200))}`);
  }
  // `dept.manager` 文案自带「主管：{name}」，**不能再套 kv**（否则出「主管：：小美」）。
  lines.push(`${indent}${dot(
    t('dept.manager', { name: dash(node.manager) }),
    `${t('agent.toolResultMembers')}（${t('agent.toolResultMembersCount', { count: list(node.members).length })}）：${nameList(node.members)}`,
  )}`);
  const children = list(node.children).map((item) => rec(item));
  if (children.length > 0 && depth < 3) {
    lines.push(`${indent}${t('agent.toolResultSubDepts')}（${children.length}）：`);
    for (const child of children) {
      lines.push(...deptLines(t, child, depth + 1));
    }
  } else if (children.length > 0) {
    lines.push(`${indent}${t('agent.toolResultSubDepts')}：${t('agent.toolResultSubDeptsMore', { count: children.length })}`);
  }
  return lines;
}

/** `get_dept_info`：`{success, dept: {...}}`（节点自带 `children` 树）。 */
function formatGetDeptInfo(t: Translate, payload: Rec): string | null {
  const dept = rec(payload.dept);
  if (Object.keys(dept).length === 0) {
    return null;
  }
  return deptLines(t, dept, 0).join('\n');
}

/** 房间一行：`#70 togo2_test_xiao_ming · PRIVATE · IDLE · 成员 2 人：小明、二部测试` */
function roomLine(t: Translate, room: Rec): string {
  return dot(
    `${idText(room.room_id)} ${oneLine(room.room_name) || DASH}`,
    dash(room.room_type),
    dash(room.state),
    `${t('agent.toolResultMembers')}（${t('agent.toolResultMembersCount', { count: list(room.members).length })}）：${nameList(room.members)}`,
    list(room.tags).length === 0
      ? ''
      : kv(t('agent.toolResultRoomTags'), list(room.tags).map((tag) => oneLine(tag)).join('、')),
  );
}

/** `get_room_info`：列表 `{success, rooms: [...]}` / 单查 `{success, room: {...}}`。 */
function formatGetRoomInfo(t: Translate, payload: Rec): string | null {
  const rooms = list(payload.rooms).map((item) => rec(item));
  const room = rec(payload.room);

  if (rooms.length > 0) {
    const lines = [`${t('agent.toolResultRoomsHead', { count: rooms.length })}：`];
    for (const item of rooms) {
      lines.push(`  ${roomLine(t, item)}`);
    }
    return lines.join('\n');
  }
  if (Object.keys(room).length === 0) {
    if (Array.isArray(payload.rooms)) {
      return t('agent.toolResultRoomsHead', { count: 0 });
    }
    return null;
  }

  const lines = [roomLine(t, room)];
  lines.push(dot(
    kv(t('agent.toolResultCurrentTurn'), dash(room.current_turn)),
    kv(t('agent.toolResultMessageCount'), room.total_messages === undefined ? DASH : String(room.total_messages)),
  ));
  return lines.join('\n');
}

/** `get_role_template`：`{success, role_template: {...}}`，`soul` 是多行正文。 */
function formatGetRoleTemplate(t: Translate, payload: Rec): string | null {
  const template = rec(payload.role_template);
  if (Object.keys(template).length === 0) {
    return null;
  }
  const name = oneLine(template.name) || DASH;
  const display = oneLine(template.display_name);
  const lines: string[] = [
    t('agent.toolResultRoleTemplateHead', {
      name,
      display: display !== '' && display !== name ? `（${display}）` : '',
    }),
  ];
  lines.push(dot(
    kv(t('agent.toolResultType'), dash(template.type)),
    kv(t('agent.toolResultId'), idText(template.id)),
    kv(t('agent.toolResultUpdatedAt'), timeText(template.updated_at)),
  ));
  const soul = text(template.soul);
  lines.push(`${t('agent.toolResultSoul')}（${charsHint(t, soul)}）：`);
  lines.push(soul === '' ? DASH : soul);
  return lines.join('\n');
}

/** `get_resource`：`{success, resource: {...}}`。 */
function formatGetResource(t: Translate, payload: Rec): string | null {
  const resource = rec(payload.resource);
  if (Object.keys(resource).length === 0) {
    return null;
  }
  const lines: string[] = [
    t('agent.toolResultResourceHead', {
      id: typeof resource.id === 'number' ? resource.id : dash(resource.id),
      path: oneLine(resource.resource_path) || DASH,
    }),
  ];
  lines.push(dot(
    kv(t('agent.toolResultType'), dash(resource.mime_type)),
    kv(t('agent.toolResultSize'), formatBytes(resource.size_bytes)),
    kv(t('agent.toolResultCreator'), idText(resource.creator_id)),
  ));
  const description = oneLine(resource.description);
  if (description !== '') {
    lines.push(kv(t('agent.toolResultDescription'), clip(description, 200)));
  }
  lines.push(dot(
    kv(t('agent.taskCreatedAtLabel'), timeText(resource.created_at)),
    kv(t('agent.toolResultSha256'), clip(resource.sha256, 16)),
  ));
  return lines.join('\n');
}

function formatBytes(value: unknown): string {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    return DASH;
  }
  if (value >= 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (value >= 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }
  return `${value} B`;
}

/** `get_task_event`：`{success, event: {...}}`，`content` 是完整原文（可能多行）。 */
function formatGetTaskEvent(t: Translate, payload: Rec): string | null {
  const event = rec(payload.event);
  if (Object.keys(event).length === 0) {
    return null;
  }
  const actor = oneLine(event.actor_name) || idText(event.actor_id);
  const taskTitle = oneLine(event.task_title);
  const taskLabel = taskTitle !== '' ? `${idText(event.task_id)} ${taskTitle}` : idText(event.task_id);
  const lines: string[] = [
    kv(`**${t('agent.toolResultTask')}**`, taskLabel),
    kv(`**${t('agent.toolResultActor')}**`, actor),
  ];

  const fromStatus = oneLine(event.from_status);
  const toStatus = oneLine(event.to_status);
  if (fromStatus !== '' || toStatus !== '') {
    lines.push(kv(`**${t('agent.toolResultStatusFlow')}**`, `${taskStatusText(t, fromStatus)} → ${taskStatusText(t, toStatus)}`));
  }

  return lines.join('\n');
}

/**
 * `list_task_events`：`{success, events: [...], count, total}`（#730）。
 *
 * 事件时间线每条与 `get_task_detail` 同一排版：同时显示事件 id、动作、**actor 名与 id**、
 * 时间、内容摘要。结构对不上（`events` 不是数组）⇒ 返回 `null` 交回通用路径。
 */
function formatListTaskEvents(t: Translate, payload: Rec): string | null {
  if (!Array.isArray(payload.events)) {
    return null;
  }
  const events = list(payload.events).map((item) => rec(item));
  const total = typeof payload.total === 'number' ? payload.total : events.length;
  const lines: string[] = [
    `#### ${t('agent.taskEventsLabel')}（${t('agent.taskEventsTotal', { count: total })}）`,
  ];
  if (events.length === 0) {
    lines.push(t('agent.taskEventsEmpty'));
    return lines.join('\n');
  }
  for (const event of events) {
    lines.push(eventTimelineLine(event));
  }
  return lines.join('\n');
}

/** `list_tasks`：`{success, tasks: [...], count, total, limit, view?}`（简单版：一条任务一行）。 */
function formatListTasks(t: Translate, payload: Rec): string | null {
  const tasks = list(payload.tasks).map((item) => rec(item));
  if (!Array.isArray(payload.tasks)) {
    return null;
  }
  const count = typeof payload.count === 'number' ? payload.count : tasks.length;
  const total = typeof payload.total === 'number' ? payload.total : count;
  const lines: string[] = [
    `${t('agent.toolResultTaskListHead', { count, total })}${payload.view ? ` · ${kv(t('agent.toolResultView'), dash(payload.view))}` : ''}：`,
  ];
  for (const task of tasks) {
    const who = dot(
      kv(t('agent.taskAssigneeLabel'), dash(task.assignee_name)),
      kv(t('agent.taskReviewerLabel'), dash(task.reviewer_name)),
      kv(t('agent.toolResultCurrentOwner'), dash(task.current_owner_name)),
    );
    lines.push(`  ${idText(task.id)} ${taskStatusText(t, task.status)} · ${taskPriorityText(t, task.priority)} · ${dash(task.title)}`);
    lines.push(`    ${who}`);
  }
  if (tasks.length === 0) {
    lines.push(`  ${t('agent.toolResultEmptyList')}`);
  }
  const scopeDegraded = oneLine(payload.message);
  if (payload.scope_degraded === true && scopeDegraded !== '') {
    lines.push(clip(scopeDegraded, 120));
  }
  return lines.join('\n');
}

function formatTaskMutation(t: Translate, payload: Rec): string | null {
  const task = rec(payload.task);
  const comment = rec(payload.comment);
  const event = rec(payload.event);

  let fromStatus = event.from_status ?? comment.from_status ?? payload.old_status;
  let toStatus = event.to_status ?? comment.to_status ?? payload.status ?? task.status;
  if ((fromStatus === undefined || fromStatus === null) && typeof payload.message === 'string') {
    const match = /\b([A-Z_]{2,})\s*→\s*([A-Z_]{2,})\b/.exec(payload.message);
    if (match) {
      fromStatus = match[1];
      if (toStatus === undefined || toStatus === null || String(toStatus).trim() === '') {
        toStatus = match[2];
      }
    }
  }
  const hasFrom = fromStatus !== undefined && fromStatus !== null && String(fromStatus).trim() !== '';
  const hasTo = toStatus !== undefined && toStatus !== null && String(toStatus).trim() !== '';

  let statusText = '';
  if (hasFrom && hasTo && String(fromStatus) !== String(toStatus)) {
    statusText = `${taskStatusText(t, fromStatus)} → ${taskStatusText(t, toStatus)}`;
  } else if (hasTo) {
    statusText = taskStatusText(t, toStatus);
  }

  const lines: string[] = [];
  if (statusText !== '') {
    lines.push(kv(`**${t('agent.activityStatusLabel')}**`, statusText));
  } else if (oneLine(payload.message) !== '') {
    lines.push(oneLine(payload.message));
  } else {
    return null;
  }

  const note = oneLine(comment.content) || oneLine(event.content) || oneLine(payload.note);
  if (note !== '') {
    lines.push(kv(t('agent.toolResultNoteLabel'), clip(note, 200)));
  }

  return lines.join('\n');
}

function formatConfirmJob(t: Translate, payload: Rec): string | null {
  const jobId = typeof payload.job_id === 'number' ? String(payload.job_id) : oneLine(payload.job_id);
  let summary = oneLine(payload.summary);
  if (summary === '' && typeof payload.message === 'string') {
    const roomMatch = /（房间【([^】]+)】）/.exec(payload.message);
    if (roomMatch) {
      summary = `【${oneLine(roomMatch[1])}】房间消息`;
    } else {
      const match = /（([^）]+)）/.exec(payload.message);
      if (match) {
        summary = oneLine(match[1]);
      }
    }
  }
  if (summary !== '') {
    return t('agent.toolResultConfirmJobWithSummary', { summary });
  }
  if (jobId === '') {
    return null;
  }
  return t('agent.toolResultConfirmJob', { id: jobId });
}

/**
 * 专用排版的唯一入口：命中工具 + 结构对得上就返回可读文本，否则返回 `null`
 * （调用方交回通用展平路径）。
 */
export function formatDedicatedToolResult(
  t: Translate,
  toolName: string,
  toolResult: unknown,
): string | null {
  if (!isDedicatedToolResultTool(toolName)) {
    return null;
  }
  const payload = rec(toolResult);
  if (Object.keys(payload).length === 0) {
    return null;
  }
  // 失败回执（`success: false` + `message`）交回通用路径：它只显示 `message`，不会丢错误信息。
  if (payload.success === false) {
    return null;
  }

  switch (toolName) {
    case 'get_time':
      return formatGetTime(payload);
    case 'get_task_detail':
      return formatGetTaskDetail(t, payload);
    case 'get_agent_info':
      return formatGetAgentInfo(t, payload);
    case 'get_dept_info':
      return formatGetDeptInfo(t, payload);
    case 'get_room_info':
      return formatGetRoomInfo(t, payload);
    case 'get_role_template':
      return formatGetRoleTemplate(t, payload);
    case 'get_resource':
      return formatGetResource(t, payload);
    case 'get_task_event':
      return formatGetTaskEvent(t, payload);
    case 'list_tasks':
      return formatListTasks(t, payload);
    case 'list_task_events':
      return formatListTaskEvents(t, payload);
    case 'update_task':
    case 'create_task':
      return formatTaskMutation(t, payload);
    case 'finish_job':
    case 'confirm_job':
      return formatConfirmJob(t, payload);
    default:
      return null;
  }
}
