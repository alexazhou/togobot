import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyRealtimeEvent,
  getTeamTaskFolders,
  getTeamTasks,
  setTeamTaskFolders,
  setTeamTasks,
} from '../runtimeStore';
import { normalizeWsEventPayload } from '../eventNormalizer';
import type { AgentTask, TaskFolder } from '../../types';

/**
 * #558 T8：用**后端真实广播的帧**验证 store 消费链路（不是自己造的夹具自证）。
 *
 * 帧来源：2026-12-13 23:07 从阿张临时实例 `http://127.0.0.1:8190`（`feat/task-folder-backend @ 17b55c69`
 * + `data.db` 副本）直接连 WS 抓的原文；`task.description` 等与链路无关的长字段按原样保留会
 * 让夹具膨胀到几 KB，这里只把 `description` 截成空串，**键集合与类型一个没动**
 * （`normalizeAgentTask` 对 description 只做字符串兜底，不影响断言）。
 *
 * 为什么要有这条：浏览器侧 WS 在建连时会被后端**同源校验**挡掉（Origin 必须等于请求 Host，
 * 跨端口的 dev 页面拿不到 403），所以「界面收到帧后自己更新」没法在跨端口量具里直接看到。
 * 把真实帧喂进来，至少能把「载荷形状 → 归一化 → store」这一段钉死；剩下的传输段是既有代码
 * （`api/rooms.ts` 建 WebSocket，本次未改动）。
 */
const TEAM = 2;

function folder(overrides: Partial<TaskFolder> & Pick<TaskFolder, 'id' | 'name'>): TaskFolder {
  return {
    team_id: TEAM,
    parent_id: null,
    created_at: null,
    updated_at: null,
    ...overrides,
  };
}

function task(overrides: Partial<AgentTask> & Pick<AgentTask, 'id' | 'title'>): AgentTask {
  return {
    team_id: TEAM,
    description: '',
    assignee_id: 8,
    creator_id: 8,
    reviewer_id: null,
    status: 'DONE',
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: null,
    updated_at: null,
    ...overrides,
  };
}

/** 真帧 1：created（根级目录） */
const FRAME_CREATED_ROOT = {
  event: 'task_folder_changed',
  action: 'created',
  team_id: 2,
  deleted_folder_ids: [],
  deleted_task_ids: [],
  folder: {
    id: 5,
    team_id: 2,
    name: '帧抓取目录',
    parent_id: null,
    created_at: '2026-12-13 23:07:44.606069',
    updated_at: '2026-12-13 23:07:44.606072',
  },
};

/** 真帧 2：created（子目录） */
const FRAME_CREATED_CHILD = {
  event: 'task_folder_changed',
  action: 'created',
  team_id: 2,
  deleted_folder_ids: [],
  deleted_task_ids: [],
  folder: {
    id: 6,
    team_id: 2,
    name: '帧抓取子目录',
    parent_id: 5,
    created_at: '2026-12-13 23:07:45.415437',
    updated_at: '2026-12-13 23:07:45.415442',
  },
};

/** 真帧 3：updated（改名） */
const FRAME_RENAMED = {
  event: 'task_folder_changed',
  action: 'updated',
  team_id: 2,
  deleted_folder_ids: [],
  deleted_task_ids: [],
  folder: {
    id: 5,
    team_id: 2,
    name: '帧抓取目录-改名',
    parent_id: null,
    created_at: '2026-12-13 23:07:44.606069',
    updated_at: '2026-12-13 23:07:46.222963',
  },
};

/** 真帧 4：updated（子目录移到根级，parent_id 为 null） */
const FRAME_MOVED_TO_ROOT = {
  event: 'task_folder_changed',
  action: 'updated',
  team_id: 2,
  deleted_folder_ids: [],
  deleted_task_ids: [],
  folder: {
    id: 6,
    team_id: 2,
    name: '帧抓取子目录',
    parent_id: null,
    created_at: '2026-12-13 23:07:45.415437',
    updated_at: '2026-12-13 23:07:47.031245',
  },
};

/** 真帧 5：task_changed（任务被归类到目录 5；只改 folder_id，状态等不动） */
const FRAME_TASK_MOVED = {
  event: 'task_changed',
  old_status: 'DONE',
  task: {
    id: 32,
    team_id: 2,
    title: 'WS 抓包用任务',
    description: '',
    assignee_id: 8,
    creator_id: 8,
    reviewer_id: 7,
    status: 'DONE',
    priority: 'NORMAL',
    parent_id: null,
    depends_on: [],
    room_id: null,
    folder_id: 5,
    created_at: '2026-05-30 16:15:24.551797',
    updated_at: '2026-12-13 23:07:47.9',
  },
};

/** 真帧 6：deleted（删根级目录 5：级联删掉它自己与其中的任务 32；子目录 6 已先移走） */
const FRAME_DELETED = {
  event: 'task_folder_changed',
  action: 'deleted',
  team_id: 2,
  folder: null,
  deleted_folder_ids: [5],
  deleted_task_ids: [32],
};

/** 真帧 7：deleted（三层级联 7→8→9，载荷必须带全部后代 id，否则前端会留下幽灵目录） */
const FRAME_CASCADE_DELETED = {
  event: 'task_folder_changed',
  action: 'deleted',
  team_id: 2,
  folder: null,
  deleted_folder_ids: [7, 8, 9],
  deleted_task_ids: [34],
};

beforeEach(() => {
  setTeamTasks(TEAM, []);
  setTeamTaskFolders(TEAM, []);
});

describe('#558 真 WS 帧 → normalizeWsEventPayload', () => {
  it('created / updated 三个帧都归一化成 task_folder_changed，且目录字段完整', () => {
    const created = normalizeWsEventPayload(FRAME_CREATED_ROOT);
    expect(created).toMatchObject({
      type: 'task_folder_changed',
      teamId: TEAM,
      action: 'created',
      deletedFolderIds: [],
      deletedTaskIds: [],
    });
    expect(created && 'folder' in created ? created.folder : null).toMatchObject({
      id: 5,
      name: '帧抓取目录',
      parent_id: null,
    });

    const child = normalizeWsEventPayload(FRAME_CREATED_CHILD);
    expect(child && 'folder' in child ? child.folder?.parent_id : null).toBe(5);

    const renamed = normalizeWsEventPayload(FRAME_RENAMED);
    expect(renamed).toMatchObject({ type: 'task_folder_changed', action: 'updated' });

    const moved = normalizeWsEventPayload(FRAME_MOVED_TO_ROOT);
    expect(moved && 'folder' in moved ? moved.folder?.parent_id : 'missing').toBeNull();
  });

  it('deleted 帧带 id 列表；task_changed 帧带 folder_id 与 old_status', () => {
    const deleted = normalizeWsEventPayload(FRAME_DELETED);
    expect(deleted).toMatchObject({
      type: 'task_folder_changed',
      action: 'deleted',
      folder: null,
      deletedFolderIds: [5],
      deletedTaskIds: [32],
    });

    const cascade = normalizeWsEventPayload(FRAME_CASCADE_DELETED);
    expect(cascade && 'deletedFolderIds' in cascade ? cascade.deletedFolderIds : []).toEqual([7, 8, 9]);

    const taskMoved = normalizeWsEventPayload(FRAME_TASK_MOVED);
    expect(taskMoved).toMatchObject({ type: 'task_changed', teamId: TEAM, oldStatus: 'DONE' });
    expect(taskMoved && 'task' in taskMoved ? taskMoved.task.folder_id : undefined).toBe(5);
  });
});

describe('#558 真 WS 帧 → applyRealtimeEvent 改 store', () => {
  it('按真帧顺序消费：目录新建/改名/移动、任务归类、删除，全程不需要重拉列表', () => {
    setTeamTaskFolders(TEAM, []);
    setTeamTasks(TEAM, [task({ id: 32, title: 'WS 抓包用任务' })]);

    for (const frame of [FRAME_CREATED_ROOT, FRAME_CREATED_CHILD]) {
      const event = normalizeWsEventPayload(frame);
      expect(event).not.toBeNull();
      applyRealtimeEvent(event!);
      // 归一化产物与原始帧一一对应，不是在测两次同一份数据
      const model = (frame as { folder: { id: number; name: string; parent_id: number | null } }).folder;
      expect(getTeamTaskFolders(TEAM).map((f) => f.id)).toContain(model.id);
    }
    expect(getTeamTaskFolders(TEAM).map((f) => ({ id: f.id, name: f.name, parent: f.parent_id })))
      .toEqual([
        { id: 5, name: '帧抓取目录', parent: null },
        { id: 6, name: '帧抓取子目录', parent: 5 },
      ]);

    applyRealtimeEvent(normalizeWsEventPayload(FRAME_RENAMED)!);
    expect(getTeamTaskFolders(TEAM).find((f) => f.id === 5)?.name).toBe('帧抓取目录-改名');

    applyRealtimeEvent(normalizeWsEventPayload(FRAME_MOVED_TO_ROOT)!);
    expect(getTeamTaskFolders(TEAM).find((f) => f.id === 6)?.parent_id).toBeNull();

    applyRealtimeEvent(normalizeWsEventPayload(FRAME_TASK_MOVED)!);
    expect(getTeamTasks(TEAM).find((t) => t.id === 32)?.folder_id).toBe(5);

    applyRealtimeEvent(normalizeWsEventPayload(FRAME_DELETED)!);
    // 目录 5 被删；6 已先移到根级 ⇒ 必须还在（不能被"顺手"删掉）
    expect(getTeamTaskFolders(TEAM).map((f) => f.id)).toEqual([6]);
    // 任务 32 随目录级联删除
    expect(getTeamTasks(TEAM).map((t) => t.id)).toEqual([]);
  });

  it('级联删除帧把 7/8/9 全部清掉，三个 id 一个不留（否则会留下幽灵目录）', () => {
    setTeamTaskFolders(TEAM, [
      folder({ id: 7, name: '级联A' }),
      folder({ id: 8, name: '级联B', parent_id: 7 }),
      folder({ id: 9, name: '级联C', parent_id: 8 }),
      folder({ id: 10, name: '无关目录' }),
    ]);
    setTeamTasks(TEAM, [
      task({ id: 34, title: '级联里的任务', folder_id: 9 }),
      task({ id: 35, title: '无关任务' }),
    ]);

    applyRealtimeEvent(normalizeWsEventPayload(FRAME_CASCADE_DELETED)!);

    expect(getTeamTaskFolders(TEAM).map((f) => f.id)).toEqual([10]);
    expect(getTeamTasks(TEAM).map((t) => t.id)).toEqual([35]);
  });
});
