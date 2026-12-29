import { describe, expect, it } from 'vitest';

import {
  normalizeAgentTask,
  normalizeAgentTaskEvent,
  normalizeResourceIds,
  normalizeTaskAttachments,
} from '../task';

/**
 * #788：任务 / 事件附件归一化（raw → typed）。
 *
 * 后端契约（#786）：`attachments` 项为
 * `{ resource_id, filename, resource_path, mime_type, size_bytes, missing? }`；
 * `resource_ids` 是同一批 id 的声明式列表。判据取**渲染前提**：
 *  - 没有合法 `resource_id` 的项渲染不出来（定位不到资源）→ 丢项；
 *  - `missing: true`（资源已删除，其余字段是空串 / 0）**必须保留**——界面要能说「这里挂过东西」；
 *  - `size_bytes` 非法收敛成 0（界面据此不显示体积），不因此丢项；
 *  - `resource_ids` 去重保序；接口缺这个键但有 attachments 时用附件 id 兜底。
 */
describe('normalizeResourceIds', () => {
  it('正整数原样保留，顺序不变', () => {
    expect(normalizeResourceIds([3, 1, 2])).toEqual([3, 1, 2]);
  });

  it('去重保序（保留第一次出现的位置，与后端同口径）', () => {
    expect(normalizeResourceIds([3, 1, 3, 2, 1])).toEqual([3, 1, 2]);
  });

  it('非正整数 / 非数字项被丢弃', () => {
    expect(normalizeResourceIds([0, -3, 1.5, 'abc', null, undefined, 5])).toEqual([5]);
  });

  it('数字字符串按数字收敛（后端偶有 string 化）', () => {
    expect(normalizeResourceIds(['7', '7', '8'])).toEqual([7, 8]);
  });

  it('非数组 / null / undefined 一律成空数组（调用方无需兜底）', () => {
    expect(normalizeResourceIds(undefined)).toEqual([]);
    expect(normalizeResourceIds(null)).toEqual([]);
    expect(normalizeResourceIds('[]')).toEqual([]);
    expect(normalizeResourceIds({ resource_ids: [1] })).toEqual([]);
  });
});

describe('normalizeTaskAttachments', () => {
  it('完整项原样带出', () => {
    expect(normalizeTaskAttachments([
      {
        resource_id: 42,
        filename: 'spec.pdf',
        resource_path: '/.system/task/20261230/spec.pdf',
        mime_type: 'application/pdf',
        size_bytes: 1024,
      },
    ])).toEqual([
      {
        resource_id: 42,
        filename: 'spec.pdf',
        resource_path: '/.system/task/20261230/spec.pdf',
        mime_type: 'application/pdf',
        size_bytes: 1024,
      },
    ]);
  });

  it('资源已删除（missing: true + 空字符串 + size 0）的项必须保留', () => {
    expect(normalizeTaskAttachments([
      {
        resource_id: 9,
        filename: '',
        resource_path: '',
        mime_type: '',
        size_bytes: 0,
        missing: true,
      },
    ])).toEqual([
      {
        resource_id: 9,
        filename: '',
        resource_path: '',
        mime_type: '',
        size_bytes: 0,
        missing: true,
      },
    ]);
  });

  it('missing 只有严格 true 才算（false / 字符串 / 缺省都不带这个字段）', () => {
    const normalized = normalizeTaskAttachments([
      { resource_id: 1, missing: false },
      { resource_id: 2, missing: 'true' },
      { resource_id: 3 },
    ]);
    expect(normalized.map((item) => 'missing' in item)).toEqual([false, false, false]);
  });

  it('没有合法 resource_id 的项被丢弃', () => {
    expect(normalizeTaskAttachments([
      { filename: 'no-id.pdf' },
      { resource_id: 0 },
      { resource_id: -3 },
      { resource_id: 1.5 },
      { resource_id: 'abc' },
      { resource_id: null },
      null,
      'x',
    ])).toEqual([]);
  });

  it('其余字段缺失只补默认值，不整条丢弃；size_bytes 非法收敛成 0', () => {
    expect(normalizeTaskAttachments([
      { resource_id: 5 },
      { resource_id: 6, size_bytes: -1, filename: 123 },
    ])).toEqual([
      { resource_id: 5, filename: '', resource_path: '', mime_type: '', size_bytes: 0 },
      { resource_id: 6, filename: '', resource_path: '', mime_type: '', size_bytes: 0 },
    ]);
  });

  it('非数组 / null / undefined 一律成空数组', () => {
    expect(normalizeTaskAttachments(undefined)).toEqual([]);
    expect(normalizeTaskAttachments(null)).toEqual([]);
    expect(normalizeTaskAttachments('[]')).toEqual([]);
  });

  it('顺序保持不变（附件展示顺序 = 后端存序）', () => {
    const ids = normalizeTaskAttachments([
      { resource_id: 3 }, { resource_id: 1 }, { resource_id: 2 },
    ]).map((item) => item.resource_id);
    expect(ids).toEqual([3, 1, 2]);
  });
});

describe('任务 / 事件挂上附件字段', () => {
  const baseEvent = {
    id: 11,
    task_id: 155,
    actor_id: 7,
    from_status: null,
    to_status: null,
    content: '提交了附件',
    created_at: '2026-12-30T01:00:00Z',
    updated_at: '2026-12-30T01:00:00Z',
  };

  it('事件：resource_ids 与 attachments 同时带出', () => {
    const event = normalizeAgentTaskEvent({
      ...baseEvent,
      resource_ids: [42],
      attachments: [
        {
          resource_id: 42,
          filename: 'spec.pdf',
          resource_path: '/.system/task/20261230/spec.pdf',
          mime_type: 'application/pdf',
          size_bytes: 1024,
        },
      ],
    });
    expect(event?.resource_ids).toEqual([42]);
    expect(event?.attachments).toHaveLength(1);
    expect(event?.attachments?.[0].filename).toBe('spec.pdf');
  });

  it('事件：接口只给了 attachments（旧形状）时 resource_ids 用附件 id 兜底', () => {
    const event = normalizeAgentTaskEvent({
      ...baseEvent,
      attachments: [{ resource_id: 42 }, { resource_id: 43 }],
    });
    expect(event?.resource_ids).toEqual([42, 43]);
  });

  it('事件：接口只给了 resource_ids 时 attachments 是空数组（不让渲染侧拿 undefined）', () => {
    const event = normalizeAgentTaskEvent({ ...baseEvent, resource_ids: [42] });
    expect(event?.resource_ids).toEqual([42]);
    expect(event?.attachments).toEqual([]);
  });

  it('事件：两个键都缺（旧后端）时都收敛成空数组', () => {
    const event = normalizeAgentTaskEvent(baseEvent);
    expect(event?.resource_ids).toEqual([]);
    expect(event?.attachments).toEqual([]);
  });

  it('任务：resource_ids / attachments 同样带出（null 视为无附件）', () => {
    const task = normalizeAgentTask({
      id: 155,
      team_id: 1,
      title: '带附件的任务',
      description: '',
      assignee_id: 7,
      creator_id: 7,
      reviewer_id: null,
      status: 'IN_PROGRESS',
      priority: 'NORMAL',
      parent_id: null,
      folder_id: null,
      depends_on: [],
      room_id: null,
      created_at: '2026-12-30T01:00:00Z',
      updated_at: '2026-12-30T01:00:00Z',
      resource_ids: null,
      attachments: null,
    } as unknown as Parameters<typeof normalizeAgentTask>[0]);
    expect(task.resource_ids).toEqual([]);
    expect(task.attachments).toEqual([]);
  });

  it('任务：附件里的 missing 项照样保留（列表与详情都要能渲染「资源已删除」）', () => {
    const task = normalizeAgentTask({
      id: 155,
      team_id: 1,
      title: '附件被删',
      description: '',
      assignee_id: 7,
      creator_id: 7,
      reviewer_id: null,
      status: 'IN_PROGRESS',
      priority: 'NORMAL',
      parent_id: null,
      folder_id: null,
      depends_on: [],
      room_id: null,
      created_at: '2026-12-30T01:00:00Z',
      updated_at: '2026-12-30T01:00:00Z',
      resource_ids: [9],
      attachments: [
        { resource_id: 9, filename: '', resource_path: '', mime_type: '', size_bytes: 0, missing: true },
      ],
    });
    expect(task.attachments).toHaveLength(1);
    expect(task.attachments?.[0].missing).toBe(true);
    expect(task.resource_ids).toEqual([9]);
  });
});
