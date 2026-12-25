import { describe, expect, it } from 'vitest';
import type { AgentTaskStatus } from '../../../types';
import {
  LEGACY_RUNNING_DASH,
  LEGACY_TODO_DASH,
  MAX_SEGMENTS,
  RING_CIRCUMFERENCE,
  SEGMENT_GAP,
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

  it('未开始已完成段（todoDoneDash）：stage_done=0 为 null，1..total-1 保留段间缝隙，>=total 等于 todoDash', () => {
    expect(taskStatusRingModel('TODO', 3, 0).todoDoneDash).toBeNull();
    expect(taskStatusRingModel('TODO', undefined, 1).todoDoneDash).toBeNull();

    const oneOfThree = taskStatusRingModel('TODO', 3, 1);
    const [seg] = dashNumbers(oneOfThree.todoDash);
    const oneDash = dashNumbers(oneOfThree.todoDoneDash);
    expect(oneDash).toEqual([seg, Number(RING_CIRCUMFERENCE.toFixed(2))]);

    const twoOfThree = taskStatusRingModel('TODO', 3, 2);
    expect(dashNumbers(twoOfThree.todoDoneDash)).toEqual([
      seg,
      SEGMENT_GAP,
      seg,
      Number(RING_CIRCUMFERENCE.toFixed(2)),
    ]);

    const allDone = taskStatusRingModel('PENDING', 3, 3);
    expect(allDone.todoDoneDash).toBe(allDone.todoDash);
  });
});

describe('状态指示环模型 · 进行中：分段进度（总段数=步骤数，已完成绿色，进行中蓝色）', () => {
  it('done=0 时无完成段，第 1 段为进行中（activeDash 含第 1 段，doneDash 为 null）', () => {
    const model = taskStatusRingModel('IN_PROGRESS', 4, 0);
    const [seg, gap] = dashNumbers(model.runningTrackDash);
    expect(gap).toBeCloseTo(SEGMENT_GAP, 2);
    expect(Math.round(RING_CIRCUMFERENCE / (seg + gap))).toBe(4);
    expect(model.runningDoneDash).toBeNull();
    expect(dashNumbers(model.runningActiveDash)).toHaveLength(2);
    expect(dashNumbers(model.runningActiveDash)[0]).toBeCloseTo(seg, 2);
  });

  it('done=2 / total=4 时前 2 段完成，前 3 段含进行中（均带间隔）', () => {
    const half = taskStatusRingModel('IN_PROGRESS', 4, 2);
    const [seg] = dashNumbers(half.runningTrackDash);
    expect(dashNumbers(half.runningDoneDash)).toHaveLength(4);
    expect(dashNumbers(half.runningDoneDash)[0]).toBeCloseTo(seg, 2);
    expect(dashNumbers(half.runningActiveDash)).toHaveLength(6);
    expect(dashNumbers(half.runningActiveDash)[0]).toBeCloseTo(seg, 2);

    const full = taskStatusRingModel('IN_PROGRESS', 4, 4);
    expect(full.runningDoneDash).toBe(full.runningTrackDash);
    expect(full.runningActiveDash).toBeNull();
  });

  it('拿不到阶段数或超上限时回退旧的 70% 弧（legacy）', () => {
    const missing = taskStatusRingModel('IN_PROGRESS', undefined, undefined);
    expect(missing.runningTrackDash).toBeNull();
    expect(missing.runningDash).toBe('legacy');
    expect(LEGACY_RUNNING_DASH).toBe('42.2 18.1');

    const overMax = taskStatusRingModel('IN_PROGRESS', MAX_SEGMENTS + 1, 2);
    expect(overMax.runningTrackDash).toBeNull();
    expect(overMax.runningDash).toBe('legacy');
  });

  it('脏数据（done > total / 负数）夹到 [0, total]', () => {
    const over = taskStatusRingModel('IN_PROGRESS', 2, 5);
    expect(over.stageDone).toBe(2);
    expect(over.runningDoneDash).toBe(over.runningTrackDash);
    expect(over.runningActiveDash).toBeNull();

    const negative = taskStatusRingModel('IN_PROGRESS', 2, -3);
    expect(negative.stageDone).toBe(0);
    expect(negative.runningDoneDash).toBeNull();
    expect(dashNumbers(negative.runningActiveDash)).toHaveLength(2);
  });

  it('验收 / 暂停 / 完成 / 取消的 tone 各自独立于 todo / running（图形分档不合并）', () => {
    for (const status of ['WAIT_REVIEW', 'REVIEWING', 'ON_HOLD', 'DONE', 'CANCELLED'] as const) {
      const model = taskStatusRingModel(status, 3, 1);
      expect(model.stageTotal, status).toBe(3);
      expect(model.tone, status).not.toBe('todo');
      expect(model.tone, status).not.toBe('running');
    }
  });
});

describe('验收（待验收 / 验收中）：分段间隔，已完成段按 stage_done 占比区分', () => {
  it('底环按节点数分段留间隔', () => {
    for (const total of [2, 3, 4]) {
      const model = taskStatusRingModel('WAIT_REVIEW', total, 1);
      const [seg, gap] = dashNumbers(model.reviewDash);
      expect(gap, `节点数 ${total}`).toBeCloseTo(SEGMENT_GAP, 2);
      expect(Math.round(RING_CIRCUMFERENCE / (seg + gap)), `节点数 ${total}`).toBe(total);
    }
  });

  it('已完成段画前 stage_done 段（带分段间隔）', () => {
    const model = taskStatusRingModel('WAIT_REVIEW', 3, 2);
    const [seg] = dashNumbers(model.reviewDash);
    const values = dashNumbers(model.reviewDoneDash);
    expect(values).toHaveLength(4);
    expect(values[0]).toBeCloseTo(seg, 2);
    expect(values[1]).toBeCloseTo(SEGMENT_GAP, 2);

    const one = dashNumbers(taskStatusRingModel('WAIT_REVIEW', 3, 1).reviewDoneDash);
    expect(one).toHaveLength(2);
    expect(one[0]).toBeCloseTo(seg, 2);
  });

  it('全部完成（stage_done == stage_total）⇒ 整圈完成', () => {
    const model = taskStatusRingModel('REVIEWING', 3, 3);
    expect(model.reviewDoneDash).toBe(model.reviewDash);
  });

  it('0 段完成 ⇒ 不叠已完成层（reviewDoneDash 为 null），底环仍分段', () => {
    const model = taskStatusRingModel('WAIT_REVIEW', 3, 0);
    expect(model.reviewDoneDash).toBeNull();
    expect(model.reviewDash).not.toBeNull();
  });

  it('拿不到节点数 / 段数超上限 ⇒ reviewDash 为 null（组件回退橙色整环，不画空环）', () => {
    for (const total of [undefined, null, 0, -3, Number.NaN, '3']) {
      const model = taskStatusRingModel('WAIT_REVIEW', total, 1);
      expect(model.reviewDash, String(total)).toBeNull();
      expect(model.reviewDoneDash, String(total)).toBeNull();
    }
    expect(taskStatusRingModel('REVIEWING', MAX_SEGMENTS, 1).reviewDash).not.toBeNull();
    expect(taskStatusRingModel('REVIEWING', MAX_SEGMENTS + 1, 1).reviewDash).toBeNull();
  });
});
