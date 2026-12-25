import { describe, expect, it } from 'vitest';
import {
  formatDedicatedToolResult,
  isDedicatedToolResultTool,
} from '../activity/toolResultFormat';
import type { Translate } from '../activity/activityViewModel';

/**
 * #730：Agent 侧工具结果摘要里，事件时间线每条要**同时显示事件 id 与 actor 名（含 id）**。
 *
 * 判据：
 * - `get_task_detail.events` 每条渲染成 `#<id> <ACTION> · <name>(#<actor_id>) · <time> · <content>`；
 * - `list_task_events` 走同一排版（同一行构造，不各写一套）；
 * - 没有 `actor_name`（老数据/未解析）时退化成 `#<actor_id>`，不吞字段、不写 `undefined`。
 */

// 原样回显 key 的假 t（与 activityViewModel.test.ts 同款），断言不绑文案
const t: Translate = (key, named) => (named ? `${key}|${JSON.stringify(named)}` : key);

function detailPayload(events: unknown[]) {
  return {
    success: true,
    task: {
      id: 4361,
      title: '补 actor_name',
      status: 'IN_PROGRESS',
      events,
      events_total: events.length,
    },
  };
}

const EVENTS = [
  {
    id: 4370,
    action_type: 'CLAIM',
    actor_id: 6,
    actor_name: '小马哥',
    created_at: '2026-12-25 02:19:13.123456',
    content: '认领',
  },
  {
    id: 4369,
    action_type: 'CREATED',
    actor_id: -2,
    actor_name: '系统',
    created_at: '2026-12-25 02:18:00.000000',
    content: '',
  },
];

describe('#730 get_task_detail 事件时间线：id 与 actor 名同时可见', () => {
  it('每行同时带事件 id、actor 名与 actor id', () => {
    const text = formatDedicatedToolResult(t, 'get_task_detail', detailPayload(EVENTS));

    expect(text).not.toBeNull();
    expect(text).toContain('#4370 CLAIM · 小马哥(#6) · 2026-12-25 02:19:13');
    expect(text).toContain('#4369 CREATED · 系统(#-2) · 2026-12-25 02:18:00');
  });

  it('没有 actor_name 时退化成 #<actor_id>，不出现 undefined / [object Object]', () => {
    const text = formatDedicatedToolResult(
      t,
      'get_task_detail',
      detailPayload([
        {
          id: 4371,
          action_type: 'COMMENT',
          actor_id: 8,
          created_at: '2026-12-25 03:00:00.000000',
          content: '老数据没有 actor_name',
        },
      ]),
    );

    expect(text).not.toBeNull();
    expect(text).toContain('#4371 COMMENT · #8 · 2026-12-25 03:00:00');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('[object Object]');
  });
});

describe('#730 list_task_events 走专用排版：与 get_task_detail 同一行排版', () => {
  it('list_task_events 在专用工具清单里', () => {
    expect(isDedicatedToolResultTool('list_task_events')).toBe(true);
  });

  it('每条事件同时带事件 id、actor 名与 actor id', () => {
    const text = formatDedicatedToolResult(t, 'list_task_events', {
      success: true,
      events: EVENTS,
      count: 2,
      total: 2,
    });

    expect(text).not.toBeNull();
    expect(text).toContain('#4370 CLAIM · 小马哥(#6) · 2026-12-25 02:19:13');
    expect(text).toContain('#4369 CREATED · 系统(#-2) · 2026-12-25 02:18:00');
    // 表头走事件总数（跨页），与 get_task_detail 同款
    expect(text).toContain('agent.taskEventsLabel');
    expect(text).toContain('"count":2');
  });

  it('空事件列表：给表头 +「暂无事件记录」，不返回 null', () => {
    const text = formatDedicatedToolResult(t, 'list_task_events', {
      success: true,
      events: [],
      count: 0,
      total: 0,
    });

    expect(text).not.toBeNull();
    expect(text).toContain('agent.taskEventsEmpty');
  });

  it('events 不是数组 ⇒ 返回 null（交回通用路径，不吞错误信息）', () => {
    expect(
      formatDedicatedToolResult(t, 'list_task_events', { success: true, message: '结构不符' }),
    ).toBeNull();
  });
});
