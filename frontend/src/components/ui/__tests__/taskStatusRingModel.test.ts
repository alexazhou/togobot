import { describe, expect, it } from 'vitest';
import type { AgentTaskStatus } from '../../../types';
import {
  LEGACY_RUNNING_DASH,
  LEGACY_TODO_DASH,
  MAX_SEGMENTS,
  RING_CIRCUMFERENCE,
  taskStatusRingModel,
  taskStatusTone,
} from '../taskStatusRing';

/**
 * #624：状态指示环的**纯数据判定**（从 `MobileTaskRow.vue` 抽出来的那份）。
 * 手机端与 PC 看板卡片现在共用这一份，所以这里同时钉住「两端读数一致」的前提。
 */
const ALL_STATUSES: AgentTaskStatus[] = [
  'TODO',
  'PENDING',
  'IN_PROGRESS',
  'WAIT_REVIEW',
  'REVIEWING',
  'ON_HOLD',
  'DONE',
  'CANCELLED',
];

const dashNumbers = (dash: string | null) => (dash ?? '').split(' ').map(Number);

describe('#624 状态指示环模型 · 状态 → 视觉档', () => {
  it('8 个状态各自映射到唯一视觉档（与 #508/#581 一致，未因抽取而变）', () => {
    const cases: Array<[AgentTaskStatus, string]> = [
      ['TODO', 'todo'],
      ['PENDING', 'todo'],
      ['IN_PROGRESS', 'running'],
      ['WAIT_REVIEW', 'review'],
      ['REVIEWING', 'review'],
      ['ON_HOLD', 'paused'],
      ['DONE', 'done'],
      ['CANCELLED', 'cancelled'],
    ];
    for (const [status, tone] of cases) {
      expect(taskStatusTone(status), status).toBe(tone);
      expect(taskStatusRingModel(status, null, null).tone, status).toBe(tone);
    }
    expect(ALL_STATUSES.every((status) => typeof taskStatusTone(status) === 'string')).toBe(true);
  });
});

describe('#624 状态指示环模型 · 未开始：段数 = 节点数', () => {
  it('N 个节点 ⇒ N 段（周长被等分），每段之间都留缝', () => {
    for (const total of [2, 3, 4, 5]) {
      const { todoDash } = taskStatusRingModel('TODO', total, 0);
      const [seg, gap] = dashNumbers(todoDash);
      expect(gap, `节点数 ${total}`).toBeGreaterThan(0);
      expect(Math.round(RING_CIRCUMFERENCE / (seg + gap)), `节点数 ${total}`).toBe(total);
    }
  });

  it('只有 1 个节点时是整环（一段就是一整圈，没有缝）', () => {
    const [seg, gap] = dashNumbers(taskStatusRingModel('PENDING', 1, 0).todoDash);
    expect(gap).toBe(0);
    expect(Math.round(seg)).toBe(Math.round(RING_CIRCUMFERENCE));
  });

  it('拿不到节点数（缺省 / 0 / 负数 / NaN / 字符串）⇒ 回退旧虚线圆，不画空环', () => {
    for (const total of [undefined, null, 0, -3, Number.NaN, '3']) {
      const model = taskStatusRingModel('TODO', total, 0);
      expect(model.stageTotal, String(total)).toBeNull();
      expect(model.todoDash, String(total)).toBeNull();
    }
    expect(LEGACY_TODO_DASH).toBe('3.4 3.2');
  });

  it('段数超过可读上限（>8）⇒ 回退旧虚线圆，不画一圈看不清的碎段', () => {
    expect(taskStatusRingModel('TODO', MAX_SEGMENTS, 0).todoDash).not.toBeNull();
    expect(taskStatusRingModel('TODO', MAX_SEGMENTS + 1, 0).todoDash).toBeNull();
    expect(taskStatusRingModel('TODO', 12, 0).todoDash).toBeNull();
  });
});

describe('#624 状态指示环模型 · 进行中：弧长 = 已完成阶段占比', () => {
  it('0% 不画弧（null：round 线帽会把 0 长度画成一个小点）', () => {
    expect(taskStatusRingModel('IN_PROGRESS', 4, 0).runningDash).toBeNull();
  });

  it('50% / 100% 的弧长占比正确', () => {
    const half = dashNumbers(taskStatusRingModel('IN_PROGRESS', 4, 2).runningDash);
    expect(half[0] / RING_CIRCUMFERENCE).toBeCloseTo(0.5, 2);

    const full = dashNumbers(taskStatusRingModel('IN_PROGRESS', 4, 4).runningDash);
    expect(full[0] / RING_CIRCUMFERENCE).toBeCloseTo(1, 2);
  });

  it('拿不到阶段数时回退旧的 70% 弧（legacy）', () => {
    expect(taskStatusRingModel('IN_PROGRESS', undefined, undefined).runningDash).toBe('legacy');
    expect(LEGACY_RUNNING_DASH).toBe('42.2 18.1');
  });

  it('脏数据（done > total / 负数）夹到 [0, total]，不画出超过一圈的弧', () => {
    const over = dashNumbers(taskStatusRingModel('IN_PROGRESS', 2, 5).runningDash);
    expect(over[0] / RING_CIRCUMFERENCE).toBeCloseTo(1, 2);

    const negative = taskStatusRingModel('IN_PROGRESS', 2, -3);
    expect(negative.stageDone).toBe(0);
    expect(negative.runningDash).toBeNull();
  });

  it('其它状态的 tone 不落在 todo / running（分段与进度弧只属于这两档的语义）', () => {
    for (const status of ['WAIT_REVIEW', 'REVIEWING', 'ON_HOLD', 'DONE', 'CANCELLED'] as const) {
      const model = taskStatusRingModel(status, 3, 1);
      expect(model.stageTotal, status).toBe(3);
      expect(model.tone, status).not.toBe('todo');
      expect(model.tone, status).not.toBe('running');
    }
  });
});
