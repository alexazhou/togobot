import { describe, expect, it } from 'vitest';
import {
  normalizeFolderTaskCounts,
  normalizeTaskFolder,
  normalizeTaskFolderList,
} from '../normalizers/taskFolder';

describe('normalizeTaskFolder（#558 目录归一化）', () => {
  it('完整字段原样归一化', () => {
    expect(
      normalizeTaskFolder({
        id: 3,
        team_id: 2,
        name: '  前端优化  ',
        parent_id: 1,
        created_at: '2026-12-13 10:00:00.000000',
        updated_at: '2026-12-13 11:00:00.000000',
      }),
    ).toEqual({
      id: 3,
      team_id: 2,
      name: '前端优化',
      parent_id: 1,
      created_at: '2026-12-13 10:00:00.000000',
      updated_at: '2026-12-13 11:00:00.000000',
    });
  });

  it('根级目录：parent_id 为 null / 缺省 / 0 / 空串都归一化为 null', () => {
    for (const parentId of [null, undefined, 0, '']) {
      const folder = normalizeTaskFolder({ id: 5, team_id: 2, name: '根', parent_id: parentId });
      expect(folder?.parent_id, `parent_id=${String(parentId)} 应归一化为 null`).toBeNull();
    }
  });

  it('字符串数字的 id / team_id / parent_id 被转成数字', () => {
    const folder = normalizeTaskFolder({ id: '7', team_id: '2', name: '目录', parent_id: '3' });
    expect(folder).toMatchObject({ id: 7, team_id: 2, parent_id: 3 });
  });

  it('缺 id / id 非法 id 的直接丢弃（null）', () => {
    expect(normalizeTaskFolder(null)).toBeNull();
    expect(normalizeTaskFolder({})).toBeNull();
    expect(normalizeTaskFolder({ id: 0, name: 'x' })).toBeNull();
    expect(normalizeTaskFolder({ id: 'abc', name: 'x' })).toBeNull();
  });

  it('缺时间的容忍为 null，缺 name 落成空串', () => {
    const folder = normalizeTaskFolder({ id: 9, team_id: 1 });
    expect(folder).toEqual({
      id: 9,
      team_id: 1,
      name: '',
      parent_id: null,
      created_at: null,
      updated_at: null,
    });
  });
});

describe('normalizeTaskFolderList（平铺列表）', () => {
  it('过滤非法项并按 id 升序', () => {
    const list = normalizeTaskFolderList([
      { id: 5, team_id: 1, name: 'E' },
      { id: 2, team_id: 1, name: 'B' },
      { team_id: 1, name: '无 id' },
      { id: 9, team_id: 1, name: 'I' },
      null,
    ]);
    expect(list.map((folder) => folder.id)).toEqual([2, 5, 9]);
  });

  it('非数组输入返回空列表（不让脏载荷炸掉整棵树）', () => {
    expect(normalizeTaskFolderList(undefined)).toEqual([]);
    expect(normalizeTaskFolderList({ id: 1 })).toEqual([]);
  });
});

describe('normalizeFolderTaskCounts（子树计数）', () => {
  it('读 folder_id / task_count / active_count，按 folder_id 升序', () => {
    const counts = normalizeFolderTaskCounts([
      { folder_id: 4, task_count: 12, active_count: 3 },
      { folder_id: 2, task_count: '5', active_count: '1' },
    ]);
    expect(counts).toEqual([
      { folder_id: 2, task_count: 5, active_count: 1 },
      { folder_id: 4, task_count: 12, active_count: 3 },
    ]);
  });

  it('负值 / 非数字一律落 0；缺 folder_id 的项丢弃', () => {
    const counts = normalizeFolderTaskCounts([
      { folder_id: 1, task_count: -3, active_count: 'abc' },
      { task_count: 2 },
    ]);
    expect(counts).toEqual([{ folder_id: 1, task_count: 0, active_count: 0 }]);
  });

  it('兼容 id 作为 folder_id 的别名', () => {
    expect(normalizeFolderTaskCounts([{ id: 8, task_count: 1, active_count: 1 }])).toEqual([
      { folder_id: 8, task_count: 1, active_count: 1 },
    ]);
  });

  it('非数组输入返回空', () => {
    expect(normalizeFolderTaskCounts(null)).toEqual([]);
  });
});
