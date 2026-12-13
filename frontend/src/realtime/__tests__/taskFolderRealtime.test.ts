import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeWsEventPayload } from '../eventNormalizer';
import {
  applyRealtimeEvent,
  clearRuntimeStore,
  getTeamTaskFolders,
  getTeamTasks,
  removeTeamTaskFolder,
  setTeamTasks,
  setTeamTaskFolders,
  upsertTeamTaskFolder,
} from '../runtimeStore';
import type { AgentTask, TaskFolder } from '../../types';

/**
 * #558：目录树的两段链路
 * 1. WS 载荷 → `task_folder_changed`（eventNormalizer，脏载荷必须被丢弃）；
 * 2. 事件 → store 缓存（runtimeStore：created/updated 覆盖、deleted 连同被删任务一起清）。
 */

function createFolder(overrides: Partial<TaskFolder> & Pick<TaskFolder, 'id'>): TaskFolder {
  return {
    id: overrides.id,
    team_id: overrides.team_id ?? 1,
    name: overrides.name ?? `目录${overrides.id}`,
    parent_id: overrides.parent_id ?? null,
    created_at: overrides.created_at ?? null,
    updated_at: overrides.updated_at ?? null,
  };
}

function createTask(overrides: Partial<AgentTask> & Pick<AgentTask, 'id'>): AgentTask {
  return {
    id: overrides.id,
    team_id: overrides.team_id ?? 1,
    title: overrides.title ?? '任务',
    description: '',
    assignee_id: overrides.assignee_id ?? 3,
    creator_id: overrides.creator_id ?? 1,
    reviewer_id: null,
    status: overrides.status ?? 'TODO',
    priority: overrides.priority ?? 'NORMAL',
    parent_id: overrides.parent_id ?? null,
    folder_id: overrides.folder_id ?? null,
    depends_on: [],
    room_id: null,
    created_at: null,
    updated_at: null,
  };
}

beforeEach(() => {
  clearRuntimeStore();
});

afterEach(() => {
  clearRuntimeStore();
});

describe('normalizeWsEventPayload: task_folder_changed', () => {
  it('created：带目录对象', () => {
    const event = normalizeWsEventPayload({
      event: 'task_folder_changed',
      action: 'created',
      team_id: 2,
      folder: { id: 7, team_id: 2, name: '前端优化', parent_id: 1 },
      deleted_folder_ids: [],
      deleted_task_ids: [],
    });
    expect(event).toEqual({
      type: 'task_folder_changed',
      teamId: 2,
      action: 'created',
      folder: {
        id: 7,
        team_id: 2,
        name: '前端优化',
        parent_id: 1,
        created_at: null,
        updated_at: null,
      },
      deletedFolderIds: [],
      deletedTaskIds: [],
    });
  });

  it('deleted：带被删目录与任务 id 列表（去重、丢非法项）', () => {
    const event = normalizeWsEventPayload({
      event: 'task_folder_changed',
      action: 'deleted',
      team_id: 2,
      folder: null,
      deleted_folder_ids: [4, 5, 5, 0, 'x'],
      deleted_task_ids: [11, 12],
    });
    expect(event).toMatchObject({
      type: 'task_folder_changed',
      action: 'deleted',
      folder: null,
      deletedFolderIds: [4, 5],
      deletedTaskIds: [11, 12],
    });
  });

  it('action 非法 → 丢弃', () => {
    expect(
      normalizeWsEventPayload({
        event: 'task_folder_changed',
        action: 'renamed',
        team_id: 2,
        folder: { id: 1, team_id: 2, name: 'x' },
      }),
    ).toBeNull();
  });

  it('缺 team_id → 丢弃', () => {
    expect(
      normalizeWsEventPayload({
        event: 'task_folder_changed',
        action: 'created',
        folder: { id: 1, team_id: 2, name: 'x' },
      }),
    ).toBeNull();
  });

  it('created/updated 缺目录对象 → 丢弃（半个载荷不许动缓存）', () => {
    expect(
      normalizeWsEventPayload({
        event: 'task_folder_changed',
        action: 'updated',
        team_id: 2,
        folder: null,
      }),
    ).toBeNull();
  });

  it('deleted 缺目录 id 列表 → 丢弃（无从清理，等下次刷新兜底）', () => {
    expect(
      normalizeWsEventPayload({
        event: 'task_folder_changed',
        action: 'deleted',
        team_id: 2,
        deleted_folder_ids: [],
      }),
    ).toBeNull();
  });
});

describe('runtimeStore: 目录缓存', () => {
  it('set / get 按 team 隔离', () => {
    setTeamTaskFolders(1, [createFolder({ id: 1, team_id: 1 })]);
    setTeamTaskFolders(2, [createFolder({ id: 9, team_id: 2 })]);
    expect(getTeamTaskFolders(1).map((folder) => folder.id)).toEqual([1]);
    expect(getTeamTaskFolders(2).map((folder) => folder.id)).toEqual([9]);
    expect(getTeamTaskFolders(null)).toEqual([]);
    expect(getTeamTaskFolders(404)).toEqual([]);
  });

  it('upsert：同 id 覆盖、新 id 追加', () => {
    setTeamTaskFolders(1, [createFolder({ id: 1, name: '旧名' })]);
    upsertTeamTaskFolder(1, createFolder({ id: 1, name: '新名' }));
    upsertTeamTaskFolder(1, createFolder({ id: 2, name: '第二个' }));
    expect(getTeamTaskFolders(1).map((folder) => `${folder.id}:${folder.name}`)).toEqual([
      '1:新名', '2:第二个',
    ]);
  });

  it('remove：子目录挂到被删目录的父级，不静默丢目录', () => {
    setTeamTaskFolders(1, [
      createFolder({ id: 1, name: '根' }),
      createFolder({ id: 2, name: '中间', parent_id: 1 }),
      createFolder({ id: 3, name: '叶子', parent_id: 2 }),
    ]);
    removeTeamTaskFolder(1, 2);
    const folders = getTeamTaskFolders(1);
    expect(folders.map((folder) => folder.id)).toEqual([1, 3]);
    expect(folders.find((folder) => folder.id === 3)?.parent_id).toBe(1);
  });

  it('remove 不存在的目录是空操作（不产生新数组内容变化）', () => {
    setTeamTaskFolders(1, [createFolder({ id: 1 })]);
    removeTeamTaskFolder(1, 999);
    expect(getTeamTaskFolders(1).map((folder) => folder.id)).toEqual([1]);
  });
});

describe('runtimeStore: 消费 task_folder_changed', () => {
  it('created / updated 写入缓存', () => {
    applyRealtimeEvent({
      type: 'task_folder_changed',
      teamId: 1,
      action: 'created',
      folder: createFolder({ id: 5, name: '新目录' }),
      deletedFolderIds: [],
      deletedTaskIds: [],
    });
    expect(getTeamTaskFolders(1).map((folder) => folder.name)).toEqual(['新目录']);

    applyRealtimeEvent({
      type: 'task_folder_changed',
      teamId: 1,
      action: 'updated',
      folder: createFolder({ id: 5, name: '改过的名字' }),
      deletedFolderIds: [],
      deletedTaskIds: [],
    });
    expect(getTeamTaskFolders(1).map((folder) => folder.name)).toEqual(['改过的名字']);
  });

  it('deleted：目录与被一并删掉的任务都从缓存清掉，其它团队不受影响', () => {
    setTeamTaskFolders(1, [
      createFolder({ id: 1, name: '保留' }),
      createFolder({ id: 2, name: '被删', parent_id: 1 }),
      createFolder({ id: 3, name: '被删的子目录', parent_id: 2 }),
    ]);
    setTeamTasks(1, [
      createTask({ id: 11, folder_id: 2 }),
      createTask({ id: 12, folder_id: 3 }),
      createTask({ id: 13, folder_id: 1 }),
    ]);
    setTeamTaskFolders(2, [createFolder({ id: 9, team_id: 2 })]);
    setTeamTasks(2, [createTask({ id: 99, team_id: 2 })]);

    applyRealtimeEvent({
      type: 'task_folder_changed',
      teamId: 1,
      action: 'deleted',
      folder: null,
      deletedFolderIds: [2, 3],
      deletedTaskIds: [11, 12],
    });

    expect(getTeamTaskFolders(1).map((folder) => folder.id)).toEqual([1]);
    expect(getTeamTasks(1).map((task) => task.id)).toEqual([13]);
    // 另一个团队的两份缓存都不许被动
    expect(getTeamTaskFolders(2).map((folder) => folder.id)).toEqual([9]);
    expect(getTeamTasks(2).map((task) => task.id)).toEqual([99]);
  });

  it('clearRuntimeStore 把目录缓存一起清空', () => {
    setTeamTaskFolders(1, [createFolder({ id: 1 })]);
    clearRuntimeStore();
    expect(getTeamTaskFolders(1)).toEqual([]);
  });
});
