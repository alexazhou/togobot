import type { RawAgentTask, RawAgentTaskEvent } from './types/raw';
import { requestJson, withSearch } from './client';
import { normalizeAgentTask, normalizeAgentTaskEvent, normalizeTaskEventList } from './normalizers/task';
import type { AgentTask, AgentTaskEvent, AgentTaskPriority, AgentTaskStageNodeType } from '../types';

export interface TeamTasksPage {
  tasks: AgentTask[];
  /** 服务端全量总数（跨 limit 截断）。 */
  total: number;
}

export async function getTeamTasksPage(
  teamId: number,
  includeClosed = true,
  limit = 500,
): Promise<TeamTasksPage> {
  const data = await requestJson<{ tasks?: RawAgentTask[]; total?: unknown }>(
    withSearch(`/teams/${teamId}/tasks.json`, { include_closed: includeClosed ? 1 : 0, limit }),
  );
  const tasks = (data.tasks ?? []).map(normalizeAgentTask);
  const parsedTotal = Number(data.total);
  const total = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : tasks.length;
  return { tasks, total };
}

export async function getTeamTasks(teamId: number, includeClosed = true, limit = 500): Promise<AgentTask[]> {
  const page = await getTeamTasksPage(teamId, includeClosed, limit);
  return page.tasks;
}

/** 获取单个任务详情（含依赖摘要、时间线首屏与派生字段）。 */
export async function getTaskDetail(taskId: number): Promise<AgentTask> {
  const data = await requestJson<{ task: RawAgentTask }>(`/tasks/${taskId}.json`);
  return normalizeAgentTask(data.task ?? {});
}

export interface AgentTaskEventsPage {
  /** 本页事件，按 id **升序**（最新在末尾），便于直接渲染时间线。 */
  events: AgentTaskEvent[];
  /** 该任务事件**总数**（跨页），用于判断是否还有更早事件。 */
  total: number;
}

/** 按游标分页读取任务时间线；`beforeId` 省略时取最新一页。 */
export async function getTaskEventsPage(
  taskId: number,
  options?: { limit?: number; beforeId?: number },
): Promise<AgentTaskEventsPage> {
  const data = await requestJson<{ events?: RawAgentTaskEvent[]; total?: number }>(
    withSearch(`/tasks/${taskId}/events.json`, {
      limit: options?.limit,
      before_id: options?.beforeId,
    }),
  );
  return {
    events: normalizeTaskEventList(data.events),
    total: typeof data.total === 'number' ? data.total : 0,
  };
}

export interface CreateTaskStageInput {
  owner_id: number;
  node_type: AgentTaskStageNodeType;
  name?: string;
}

export interface CreateTaskPayload {
  title: string;
  stages: CreateTaskStageInput[];
  description?: string;
  priority?: AgentTaskPriority;
  folder_id?: number | null;
  depends_on?: number[];
  hold_on_create?: boolean;
  note?: string;
  /** #788：任务附件（团队已有 Resource 的 id 列表）；不传 = 无附件。 */
  resource_ids?: number[];
}

/** 人工（Operator）创建协作任务，返回完整任务详情。 */
export async function createTask(teamId: number, payload: CreateTaskPayload): Promise<AgentTask> {
  const data = await requestJson<{ task: RawAgentTask }>(`/teams/${teamId}/tasks/create.json`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return normalizeAgentTask(data.task ?? {});
}

export type OperatorTaskAction = 'resume' | 'hold' | 'cancel';

/**
 * 人工（Operator）对任务执行状态流转（恢复 / 暂停 / 取消），返回最新任务详情。
 *
 * #788：`resourceIds` 非空时随动作一起挂到对应事件上（`resource_ids` 只在有值时出现，
 * 保持无附件请求体与改前逐字节一致）。
 */
export async function performTaskAction(
  taskId: number,
  action: OperatorTaskAction,
  note = '',
  resourceIds: number[] = [],
): Promise<AgentTask> {
  const data = await requestJson<{ task: RawAgentTask }>(`/tasks/${taskId}/action.json`, {
    method: 'POST',
    body: JSON.stringify({
      action,
      note,
      ...(resourceIds.length > 0 ? { resource_ids: resourceIds } : {}),
    }),
  });
  return normalizeAgentTask(data.task ?? {});
}

/**
 * 人工（Operator）对任务追加评论，返回归一化后的事件记录。
 *
 * #788：支持**纯附件评论**——`content` 可为空串，只要 `resourceIds` 非空（后端同口径校验）。
 */
export async function commentTask(
  taskId: number,
  content: string,
  resourceIds: number[] = [],
): Promise<AgentTaskEvent> {
  const data = await requestJson<RawAgentTaskEvent>(`/tasks/${taskId}/comment.json`, {
    method: 'POST',
    body: JSON.stringify({
      content,
      ...(resourceIds.length > 0 ? { resource_ids: resourceIds } : {}),
    }),
  });
  const event = normalizeAgentTaskEvent(data);
  if (!event) {
    throw new Error('Invalid task comment event response');
  }
  return event;
}
