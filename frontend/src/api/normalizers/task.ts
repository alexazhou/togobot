import type { RawAgentTask, RawAgentTaskEvent } from '../types/raw';
import type {
  AgentTask,
  AgentTaskDependencySummary,
  AgentTaskEvent,
  AgentTaskPriority,
  AgentTaskStage,
  AgentTaskStageNodeType,
  AgentTaskStageStatus,
  AgentTaskStatus,
  TaskAttachment,
} from '../../types';

function normalizeAgentTaskStatus(value?: unknown): AgentTaskStatus {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (
    normalized === 'TODO'
    || normalized === 'PENDING'
    || normalized === 'IN_PROGRESS'
    || normalized === 'WAIT_REVIEW'
    || normalized === 'REVIEWING'
    || normalized === 'ON_HOLD'
    || normalized === 'DONE'
    || normalized === 'CANCELLED'
  ) {
    return normalized;
  }
  return 'TODO';
}

function normalizeAgentTaskPriority(value?: unknown): AgentTaskPriority {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'HIGH' || normalized === 'LOW') {
    return normalized;
  }
  return 'NORMAL';
}

/** 事件状态字段：非枚举值一律降级为 null，避免后端新增状态导致整条事件被丢弃。 */
function normalizeEventStatus(value: unknown): AgentTaskStatus | null {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (
    normalized === 'TODO'
    || normalized === 'PENDING'
    || normalized === 'IN_PROGRESS'
    || normalized === 'WAIT_REVIEW'
    || normalized === 'REVIEWING'
    || normalized === 'ON_HOLD'
    || normalized === 'DONE'
    || normalized === 'CANCELLED'
  ) {
    return normalized;
  }
  return null;
}

/**
 * 附件 ID 列表归一化（#788）：只留正整数，**去重保序**（与后端同口径）。
 *
 * 非数组 / `null` 一律成 `[]`：后端对外恒定给数组，但旧后端或不带附件的接口会缺这个键，
 * 归一化成数组后，渲染侧不必到处判 `undefined`。
 */
export function normalizeResourceIds(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: number[] = [];
  for (const entry of value) {
    const id = Number(entry);
    if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
      continue;
    }
    if (!result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

/**
 * 附件元信息归一化（#788）。后端契约：`attachments` 是
 * `[{ resource_id, filename, resource_path, mime_type, size_bytes, missing? }]`。
 *
 * 与 `normalizeMessageAttachments` 同样「缺 `resource_id` 就丢项、其余字段缺省成空」：
 * 资源被删除时后端给的是 `missing: true` + 空字符串，这种情况**必须保留**（`resource_id`
 * 仍在），渲染侧据此降级成「资源已删除」，不能当脏数据丢掉。
 */
export function normalizeTaskAttachments(value: unknown): TaskAttachment[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: TaskAttachment[] = [];
  for (const entry of value) {
    const record = (entry ?? null) as Record<string, unknown> | null;
    if (!record || typeof record !== 'object') {
      continue;
    }
    const resourceId = Number(record.resource_id);
    if (!Number.isFinite(resourceId) || !Number.isInteger(resourceId) || resourceId <= 0) {
      continue;
    }
    const sizeBytes = Number(record.size_bytes);
    const attachment: TaskAttachment = {
      resource_id: resourceId,
      filename: typeof record.filename === 'string' ? record.filename : '',
      resource_path: typeof record.resource_path === 'string' ? record.resource_path : '',
      mime_type: typeof record.mime_type === 'string' ? record.mime_type : '',
      size_bytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
    };
    if (record.missing === true) {
      attachment.missing = true;
    }
    result.push(attachment);
  }
  return result;
}

/** 任务与事件共用的一段：`resource_ids` 与 `attachments` 恒为数组且同序。 */
function normalizeAttachmentFields(raw: { resource_ids?: unknown; attachments?: unknown }): {
  resource_ids: number[];
  attachments: TaskAttachment[];
} {
  const attachments = normalizeTaskAttachments(raw.attachments);
  const declared = normalizeResourceIds(raw.resource_ids);
  // `resource_ids` 以接口原值为准；接口只给了 attachments（兼容旧形状）时用附件里的 id 兜底。
  const resourceIds = declared.length > 0 ? declared : attachments.map((item) => item.resource_id);
  return { resource_ids: resourceIds, attachments };
}

export function normalizeAgentTaskEvent(raw: RawAgentTaskEvent): AgentTaskEvent | null {
  const id = Number(raw.id ?? 0);
  if (!Number.isFinite(id) || id <= 0) {
    return null;
  }
  return {
    id,
    task_id: Number(raw.task_id ?? 0),
    actor_id: Number(raw.actor_id ?? 0),
    from_status: normalizeEventStatus(raw.from_status),
    to_status: normalizeEventStatus(raw.to_status),
    content: typeof raw.content === 'string' ? raw.content : '',
    action_type: typeof raw.action_type === 'string' && raw.action_type.trim()
      ? raw.action_type.trim().toUpperCase()
      : null,
    from_stage: typeof raw.from_stage === 'number' && Number.isFinite(raw.from_stage)
      ? raw.from_stage
      : null,
    to_stage: typeof raw.to_stage === 'number' && Number.isFinite(raw.to_stage)
      ? raw.to_stage
      : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null,
    ...normalizeAttachmentFields(raw),
  };
}

export function normalizeTaskEventList(value: unknown): AgentTaskEvent[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => normalizeAgentTaskEvent((item ?? {}) as RawAgentTaskEvent))
    .filter((event): event is AgentTaskEvent => event !== null)
    .sort((left, right) => left.id - right.id);
}

function normalizeDependencySummaries(value: unknown): AgentTaskDependencySummary[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => {
    const raw = (item ?? {}) as Record<string, unknown>;
    const status = String(raw.status ?? '').trim().toUpperCase();
    return {
      task_id: Number(raw.task_id ?? 0),
      title: typeof raw.title === 'string' ? raw.title : '',
      status: (status === 'UNKNOWN' ? 'UNKNOWN' : normalizeAgentTaskStatus(status)) as
        AgentTaskDependencySummary['status'],
    };
  });
}

function normalizeStageNodeType(value: unknown): AgentTaskStageNodeType {
  return String(value ?? '').trim().toUpperCase() === 'REVIEW' ? 'REVIEW' : 'EXECUTION';
}

const STAGE_STATUSES: readonly AgentTaskStageStatus[] = ['WAITING', 'READY', 'ACTIVE', 'APPROVED'];

function normalizeStageStatus(value: unknown): AgentTaskStageStatus {
  const normalized = String(value ?? '').trim().toUpperCase();
  // `READY`（轮到、未认领）是后端四态之一，必须原样保留——归成 `WAITING` 会让
  // 「已轮到未认领」在流程图上落成「待流转」。未知取值仍回退 `WAITING`。
  if ((STAGE_STATUSES as readonly string[]).includes(normalized)) {
    return normalized as AgentTaskStageStatus;
  }
  return 'WAITING';
}

export function normalizeTaskStages(value: unknown): AgentTaskStage[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item, index) => {
      const raw = (item ?? {}) as Record<string, unknown>;
      const stageIndex = Number(raw.stage_index ?? index);
      const ownerId = Number(raw.owner_id ?? 0);
      const ownerName = typeof raw.owner_name === 'string' && raw.owner_name.trim()
        ? raw.owner_name.trim()
        : null;
      return {
        stage_index: Number.isFinite(stageIndex) ? stageIndex : index,
        node_type: normalizeStageNodeType(raw.node_type),
        name: typeof raw.name === 'string' ? raw.name.trim() : '',
        owner_id: Number.isFinite(ownerId) ? ownerId : 0,
        owner_name: ownerName,
        stage_status: normalizeStageStatus(raw.stage_status),
      };
    })
    .sort((left, right) => left.stage_index - right.stage_index);
}

export function normalizeAgentTask(task: RawAgentTask): AgentTask {
  const normalized: AgentTask = {
    id: Number(task.id ?? 0),
    team_id: Number(task.team_id ?? 0),
    title: String(task.title ?? ''),
    description: typeof task.description === 'string' ? task.description : '',
    assignee_id: Number(task.assignee_id ?? 0),
    creator_id: Number(task.creator_id ?? 0),
    reviewer_id: typeof task.reviewer_id === 'number' ? task.reviewer_id : null,
    status: normalizeAgentTaskStatus(task.status),
    priority: normalizeAgentTaskPriority(task.priority),
    parent_id: typeof task.parent_id === 'number' ? task.parent_id : null,
    // 目录归属随任务一起透传；缺省/null 都落成 null（=「未归类」）。
    folder_id: typeof task.folder_id === 'number' && Number.isFinite(task.folder_id)
      ? task.folder_id
      : null,
    depends_on: Array.isArray(task.depends_on)
      ? task.depends_on
        .map((item) => Number(item))
        .filter((item) => Number.isFinite(item) && item > 0)
      : [],
    room_id: typeof task.room_id === 'number' ? task.room_id : null,
    created_at: typeof task.created_at === 'string' ? task.created_at : null,
    updated_at: typeof task.updated_at === 'string' ? task.updated_at : null,
    // #788：任务附件恒为数组（空数组 = 无附件；后端给 null 时归一成 []）。
    ...normalizeAttachmentFields(task as { resource_ids?: unknown; attachments?: unknown }),
  };

  // 列表接口不带这些字段，详情接口才带——缺省时保持 undefined，不要塞空数组冒充「没有事件」。
  if (Array.isArray(task.events)) {
    normalized.events = normalizeTaskEventList(task.events);
  }
  if (typeof task.events_total === 'number') {
    normalized.events_total = task.events_total;
  }
  if (typeof task.last_note === 'string') {
    normalized.last_note = task.last_note;
  }
  if (typeof task.current_block_reason === 'string' || task.current_block_reason === null) {
    normalized.current_block_reason =
      typeof task.current_block_reason === 'string' ? task.current_block_reason : null;
  }
  if (Array.isArray(task.depends_on_details)) {
    normalized.depends_on_details = normalizeDependencySummaries(task.depends_on_details);
  }
  if (typeof task.current_stage === 'number' && Number.isFinite(task.current_stage)) {
    normalized.current_stage = task.current_stage;
  }
  if (typeof task.current_owner_id === 'number' || task.current_owner_id === null) {
    normalized.current_owner_id =
      typeof task.current_owner_id === 'number' && Number.isFinite(task.current_owner_id)
        ? task.current_owner_id
        : null;
  }
  if (typeof task.current_owner_name === 'string' || task.current_owner_name === null) {
    normalized.current_owner_name =
      typeof task.current_owner_name === 'string' ? task.current_owner_name : null;
  }
  if (Array.isArray(task.stages)) {
    normalized.stages = normalizeTaskStages(task.stages);
  }
  // 列表接口的只读派生字段（节点总数 / 已完成数，均含「创建」节点）。
  // 非数字/缺省时保持 undefined —— 调用方据此回退到旧样式（不把「不知道」当成 0 段）。
  if (typeof task.stage_total === 'number' && Number.isFinite(task.stage_total)) {
    normalized.stage_total = task.stage_total;
  }
  if (typeof task.stage_done === 'number' && Number.isFinite(task.stage_done)) {
    normalized.stage_done = task.stage_done;
  }

  return normalized;
}
