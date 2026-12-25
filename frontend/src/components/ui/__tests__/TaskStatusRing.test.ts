import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import i18n from '../../../i18n';
import type { AgentTaskStatus } from '../../../types';
import TaskStatusRing from '../TaskStatusRing.vue';
import { SEGMENT_GAP } from '../taskStatusRing';

/**
 * #624：独立组件 `TaskStatusRing`（从 `MobileTaskRow.vue` 抽出来的手机端同款圆环）。
 *
 * 判据分三层：
 * 1. **状态语义不丢** —— 8 个状态的读屏文案各自是自己的 `agent.taskStatus.*`
 *    （`WAIT_REVIEW` / `REVIEWING` 共图形但不共文案）；
 * 2. **图形随状态变** —— tone 类 + svg 形状数（不是「所有状态都同一个图标」）；
 * 3. **进度是真的** —— 分段数 = 节点数、弧长 = 已完成占比，缺数据回退旧样式。
 */
const CIRC = 2 * Math.PI * 9.6;

function mountRing(props: Record<string, unknown> = {}) {
  return mount(TaskStatusRing, {
    props: { status: 'IN_PROGRESS' as AgentTaskStatus, ...props },
    global: { plugins: [i18n] },
  });
}

const circles = (wrapper: ReturnType<typeof mountRing>) => wrapper.findAll('svg > circle');
const dashNumbers = (dash: string | undefined) => (dash ?? '').split(' ').map(Number);

describe('#624 TaskStatusRing · 8 个状态', () => {
  const CASES: Array<[AgentTaskStatus, string, string]> = [
    ['IN_PROGRESS', 'running', '进行中'],
    ['WAIT_REVIEW', 'review', '待验收'],
    ['REVIEWING', 'review', '验收中'],
    ['TODO', 'todo', '待开始'],
    ['PENDING', 'todo', '等待依赖'],
    ['ON_HOLD', 'paused', '暂停'],
    ['DONE', 'done', '已完成'],
    ['CANCELLED', 'cancelled', '已取消'],
  ];

  it('每个状态：tone 类唯一 + aria-label/title 是自己的状态文案（读屏与 hover 不丢）', () => {
    for (const [status, tone, label] of CASES) {
      const wrapper = mountRing({ status });
      expect(wrapper.classes(), status).toContain('task-status-ring');
      expect(wrapper.classes(), status).toContain(`task-status-ring--${tone}`);
      expect(wrapper.attributes('role'), status).toBe('img');
      expect(wrapper.attributes('aria-label'), status).toBe(label);
      expect(wrapper.attributes('title'), status).toBe(label);
    }
  });

  it('状态含义不是靠图形单独承载：共图形 ≠ 共文案（待验收 / 验收中 各自可辨）', () => {
    const review = mountRing({ status: 'WAIT_REVIEW' });
    const reviewing = mountRing({ status: 'REVIEWING' });
    expect(review.classes()).toEqual(reviewing.classes());
    expect(review.attributes('aria-label')).not.toBe(reviewing.attributes('aria-label'));
  });

  it('四种图形不同源：勾/叉/分段环/进度环的形状数不一样，不是「一把梭同一个图标」', () => {
    // done：实心圆 + 勾（1 circle + 1 path）
    expect(mountRing({ status: 'DONE' }).findAll('svg circle')).toHaveLength(1);
    expect(mountRing({ status: 'DONE' }).findAll('svg path')).toHaveLength(1);
    // cancelled：空心圆 + 叉
    expect(mountRing({ status: 'CANCELLED' }).findAll('svg path')).toHaveLength(1);
    // todo：只有分段圆环（1 circle，带 dasharray）
    const todo = mountRing({ status: 'TODO' });
    expect(circles(todo)).toHaveLength(1);
    expect(circles(todo)[0].attributes('stroke-dasharray')).toBeTruthy();
    // paused：分段圆环（保留进度展示，不再用独立暂停圆替代）
    const paused = mountRing({ status: 'ON_HOLD', stageTotal: 4, stageDone: 2 });
    expect(circles(paused)).toHaveLength(2);
    expect(circles(paused)[0].attributes('stroke-dasharray')).toBeTruthy();
    // running：分段底环 + 进行中蓝段 + 已完成绿段（3 circle）
    expect(circles(mountRing({ status: 'IN_PROGRESS', stageTotal: 4, stageDone: 2 }) )).toHaveLength(3);
    // review：分段底环 + 进行中蓝段 + 已完成绿段（3 circle）
    const review = mountRing({ status: 'REVIEWING', stageTotal: 4, stageDone: 1 });
    expect(circles(review)).toHaveLength(3);
    expect(circles(review).map((c) => c.attributes('stroke-dasharray')).filter(Boolean)).toHaveLength(3);
  });
});

describe('TaskStatusRing · 验收态（分段间隔 + 深灰底轨）', () => {
  it('底环按段数留间隔，不带淡色 opacity', () => {
    const wrapper = mountRing({ status: 'WAIT_REVIEW', stageTotal: 3, stageDone: 1 });
    const list = circles(wrapper);
    const [seg, gap] = dashNumbers(list[0].attributes('stroke-dasharray'));
    expect(gap).toBeCloseTo(SEGMENT_GAP, 2);
    expect(Math.round(CIRC / (seg + gap))).toBe(3);
    expect(list[0].attributes('opacity')).toBeUndefined();
  });

  it('已完成段深绿（#16a34a）、进行中段浅绿（#4ade80）、未开始段深灰（--text-tertiary）', () => {
    const wrapper = mountRing({ status: 'REVIEWING', stageTotal: 3, stageDone: 2 });
    const list = circles(wrapper);
    expect(list).toHaveLength(3);
    expect(list[0].attributes('stroke')).toBe('var(--text-tertiary)');
    expect(list[1].attributes('stroke')).toBe('#4ade80');
    expect(list[2].attributes('stroke')).toBe('#16a34a');
    const done = dashNumbers(list[2].attributes('stroke-dasharray'));
    expect(done).toHaveLength(4);
    expect(done[1]).toBeCloseTo(SEGMENT_GAP, 2);
    expect(list[2].attributes('stroke-dashoffset')).toBe(list[0].attributes('stroke-dashoffset'));
    expect(list[2].attributes('opacity')).toBeUndefined();
  });

  it('0 段完成 ⇒ 淡色分段底环 + 第 1 段蓝色进行中（2 个 circle，没有已完成绿层）', () => {
    const wrapper = mountRing({ status: 'WAIT_REVIEW', stageTotal: 3, stageDone: 0 });
    const list = circles(wrapper);
    expect(list).toHaveLength(2);
    expect(list[0].attributes('stroke-dasharray')).toBeTruthy();
    expect(list[1].attributes('stroke')).toBe('#4ade80');
  });

  it('拿不到阶段数 / 段数超上限 ⇒ 回退橙色整环（2 circle、无 dasharray —— 与 #643 之前一致）', () => {
    for (const stageTotal of [undefined, 0, 12]) {
      const list = circles(mountRing({ status: 'WAIT_REVIEW', stageTotal, stageDone: 1 }));
      expect(list, String(stageTotal)).toHaveLength(2);
      expect(list.map((c) => c.attributes('stroke-dasharray')).filter(Boolean), String(stageTotal)).toEqual([]);
    }
  });

  it('已完成段与底环均为分段间隔口径', () => {
    const review = circles(mountRing({ status: 'REVIEWING', stageTotal: 3, stageDone: 3 }));
    expect(review).toHaveLength(2);
    expect(review[1].attributes('stroke-dasharray')).toBe(review[0].attributes('stroke-dasharray'));
  });
});

describe('#624 TaskStatusRing · 进度（stage_total / stage_done）', () => {
  it('未开始：段数 = 节点数', () => {
    for (const total of [2, 3]) {
      const wrapper = mountRing({ status: 'TODO', stageTotal: total, stageDone: 0 });
      const [seg, gap] = dashNumbers(circles(wrapper)[0].attributes('stroke-dasharray'));
      expect(gap, `节点数 ${total}`).toBeGreaterThan(0);
      expect(Math.round(CIRC / (seg + gap)), `节点数 ${total}`).toBe(total);
    }
  });

  it('未开始：stage_done > 0 时叠画绿色已完成段（#16a34a），对齐分段偏移', () => {
    const wrapper = mountRing({ status: 'TODO', stageTotal: 3, stageDone: 1 });
    const list = circles(wrapper);
    expect(list).toHaveLength(2);
    expect(list[0].attributes('stroke')).toBe('currentColor');
    expect(list[1].attributes('stroke')).toBe('#16a34a');
    expect(list[1].attributes('stroke-dashoffset')).toBe(list[0].attributes('stroke-dashoffset'));
    expect(dashNumbers(list[1].attributes('stroke-dasharray'))).toHaveLength(2);
  });

  it('未开始：拿不到节点数 / 段数超上限 ⇒ 回退旧虚线圆', () => {
    expect(circles(mountRing({ status: 'TODO' }))[0].attributes('stroke-dasharray')).toBe('3.4 3.2');
    expect(circles(mountRing({ status: 'TODO', stageTotal: 0 }))[0].attributes('stroke-dasharray')).toBe('3.4 3.2');
    expect(circles(mountRing({ status: 'TODO', stageTotal: 12 }))[0].attributes('stroke-dasharray')).toBe('3.4 3.2');
  });

  it('进行中：总段数=步骤数，完成段深绿（#16a34a），进行中段浅绿（#4ade80），未开始段深灰 + 间隔', () => {
    const zeroDone = circles(mountRing({ status: 'IN_PROGRESS', stageTotal: 4, stageDone: 0 }));
    expect(zeroDone).toHaveLength(2);
    expect(zeroDone[0].attributes('stroke')).toBe('var(--text-tertiary)');
    expect(zeroDone[0].attributes('opacity')).toBeUndefined();
    expect(zeroDone[1].attributes('stroke')).toBe('#4ade80');

    const half = circles(mountRing({ status: 'IN_PROGRESS', stageTotal: 4, stageDone: 2 }));
    expect(half).toHaveLength(3);
    expect(half[1].attributes('stroke')).toBe('#4ade80');
    expect(half[2].attributes('stroke')).toBe('#16a34a');
    expect(dashNumbers(half[1].attributes('stroke-dasharray'))).toHaveLength(6);
    expect(dashNumbers(half[2].attributes('stroke-dasharray'))).toHaveLength(4);
    expect(half[1].attributes('stroke-dashoffset')).toBe(half[0].attributes('stroke-dashoffset'));
    expect(half[2].attributes('stroke-dashoffset')).toBe(half[0].attributes('stroke-dashoffset'));
  });

  it('进行中：拿不到阶段数 ⇒ 回退旧的 70% 弧', () => {
    const wrapper = mountRing({ status: 'IN_PROGRESS' });
    expect(circles(wrapper)[1].attributes('stroke-dasharray')).toBe('42.2 18.1');
  });
});

describe('#624 TaskStatusRing · 尺寸与文案覆盖', () => {
  it('size 走内联宽高（手机 20 / PC 16），类里不再写死像素', () => {
    const big = mountRing({ size: 20 });
    expect(big.attributes('style')).toContain('width: 20px');
    expect(big.attributes('style')).toContain('height: 20px');

    const small = mountRing({ size: 16 });
    expect(small.attributes('style')).toContain('width: 16px');
    expect(small.attributes('style')).toContain('height: 16px');
  });

  it('label 可覆盖（调用方已有文案时不必再翻一次）', () => {
    const wrapper = mountRing({ status: 'DONE', label: '已完成（自定文案）' });
    expect(wrapper.attributes('aria-label')).toBe('已完成（自定文案）');
    expect(wrapper.attributes('title')).toBe('已完成（自定文案）');
  });
});
