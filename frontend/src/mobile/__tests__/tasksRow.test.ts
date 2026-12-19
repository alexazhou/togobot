import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import type { AgentTask } from '../../types';
import MobileTaskRow from '../components/tasks/MobileTaskRow.vue';

/**
 * 列表行判据（#502 建立，#508 按参考图补元素后重写）。
 *
 * 判据刻意只断言「用户/读屏能感知到的东西」：编号、标签、头像、状态指示的语义标签，
 * 不断言内部实现（不查 ref、不查组件名），这样改布局不会误伤判据。
 */
function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

function task(overrides: Partial<AgentTask> & Pick<AgentTask, 'id' | 'status'>): AgentTask {
  return {
    team_id: 2,
    title: `任务 ${overrides.id}`,
    description: '',
    assignee_id: 7,
    creator_id: 0,
    reviewer_id: null,
    priority: 'NORMAL',
    parent_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-06T10:00:00',
    updated_at: '2026-12-06T10:00:00',
    ...overrides,
  } as AgentTask;
}

function mountRow(target: AgentTask, owner = 'alice', avatarUrl = '/avatars/012.png') {
  return mount(MobileTaskRow, {
    props: { task: target, owner, avatarUrl },
    global: { plugins: [makeI18n()] },
  });
}

describe('mobile 任务行 · 编号与标签（#508）', () => {
  it('编号取任务真实 id，标签取真实优先级，两者都来自任务数据', () => {
    const wrapper = mountRow(task({ id: 492, status: 'IN_PROGRESS', priority: 'HIGH' }));
    expect(wrapper.find('.mx-task-row__id').text()).toBe('#492');
    expect(wrapper.find('.mx-task-row__tag').text()).toBe('高优先级');
  });

  it('优先级换值，标签跟着换（不是写死的高优先级）', () => {
    expect(mountRow(task({ id: 1, status: 'TODO', priority: 'LOW' })).find('.mx-task-row__tag').text()).toBe('低优先级');
    expect(mountRow(task({ id: 2, status: 'TODO', priority: 'NORMAL' })).find('.mx-task-row__tag').text()).toBe('普通');
  });

  it('#671 tag 上带 data-priority，值就是任务自己的 priority（配色按它分档）', () => {
    for (const priority of ['HIGH', 'NORMAL', 'LOW'] as const) {
      const tag = mountRow(task({ id: 1, status: 'TODO', priority })).find('.mx-task-row__tag');
      expect(tag.attributes('data-priority'), priority).toBe(priority);
    }
  });
});

describe('mobile 任务行 · 执行人头像（#508）', () => {
  it('有头像地址就渲染头像，且名字放在 alt/title 里（只给头像不丢可访问信息）', () => {
    const wrapper = mountRow(task({ id: 1, status: 'IN_PROGRESS' }), 'alice', '/avatars/007.png');
    const img = wrapper.find('.mx-task-row__avatar');
    expect(img.exists()).toBe(true);
    expect(img.attributes('src')).toBe('/avatars/007.png');
    expect(img.attributes('alt')).toBe('alice');
    expect(img.attributes('title')).toBe('alice');
  });

  it('取不到负责人时不留空壳（不渲染半张破图）', () => {
    const wrapper = mountRow(task({ id: 2, status: 'TODO' }), '', '');
    expect(wrapper.find('.mx-task-row__avatar').exists()).toBe(false);
  });
});

describe('mobile 任务行 · 状态指示（#508）', () => {
  it('8 个状态各自映射到唯一视觉档，且读屏文案取真实状态', () => {
    const cases: Array<[AgentTask['status'], string, string]> = [
      ['IN_PROGRESS', 'running', '进行中'],
      ['WAIT_REVIEW', 'review', '待验收'],
      ['REVIEWING', 'review', '验收中'],
      ['TODO', 'todo', '待开始'],
      ['PENDING', 'todo', '等待依赖'],
      ['ON_HOLD', 'paused', '暂停'],
      ['DONE', 'done', '已完成'],
      ['CANCELLED', 'cancelled', '已取消'],
    ];
    for (const [status, tone, label] of cases) {
      const wrapper = mountRow(task({ id: 1, status }));
      const indicator = wrapper.find('.task-status-ring');
      expect(indicator.exists(), status).toBe(true);
      expect(indicator.classes(), status).toContain(`task-status-ring--${tone}`);
      // 共用图形不等于状态被抹平：读屏文案仍是该状态自己的文案
      expect(indicator.attributes('aria-label'), status).toBe(label);
    }
  });

  it('状态指示不是纯装饰：没有 title/aria 的空 span 不算过（这里两者都必须有）', () => {
    const indicator = mountRow(task({ id: 3, status: 'DONE' })).find('.task-status-ring');
    expect(indicator.attributes('role')).toBe('img');
    expect(indicator.attributes('aria-label')).toBeTruthy();
    expect(indicator.attributes('title')).toBeTruthy();
  });
});

describe('mobile 任务行 · 指示器圆环：未开始按节点数分段、进行中按已完成阶段百分比（#581）', () => {
  /** 与组件同一半径（r=9.6）的周长，用来验「段数 / 弧度占比」而不是硬抄字符串。 */
  const CIRC = 2 * Math.PI * 9.6;
  const dashNumbers = (dash: string | undefined) => (dash ?? '').split(' ').map(Number);
  const indicatorCircles = (wrapper: ReturnType<typeof mountRow>) => (
    wrapper.findAll('.task-status-ring svg > circle')
  );

  it('未开始：段数 = 节点数（2 个节点 2 段、3 个节点 3 段）', () => {
    for (const total of [2, 3]) {
      const wrapper = mountRow(task({ id: 1, status: 'TODO', stage_total: total, stage_done: 0 }));
      const circles = indicatorCircles(wrapper);
      expect(circles, `节点数 ${total}`).toHaveLength(1);
      const [seg, gap] = dashNumbers(circles[0].attributes('stroke-dasharray'));
      expect(gap, `节点数 ${total}`).toBeGreaterThan(0);
      expect(Math.round(CIRC / (seg + gap)), `节点数 ${total}`).toBe(total);
    }
  });

  it('未开始：只有 1 个节点时是整环（一段就是一整圈，没有缝）', () => {
    const wrapper = mountRow(task({ id: 1, status: 'PENDING', stage_total: 1, stage_done: 0 }));
    const [seg, gap] = dashNumbers(indicatorCircles(wrapper)[0].attributes('stroke-dasharray'));
    expect(gap).toBe(0);
    expect(Math.round(seg)).toBe(Math.round(CIRC));
  });

  it('未开始：拿不到节点数（老后端 / 缺链）时回退旧虚线圆，不画空环', () => {
    const legacy = mountRow(task({ id: 1, status: 'TODO' }));
    expect(indicatorCircles(legacy)[0].attributes('stroke-dasharray')).toBe('3.4 3.2');

    const zero = mountRow(task({ id: 2, status: 'TODO', stage_total: 0, stage_done: 0 }));
    expect(indicatorCircles(zero)[0].attributes('stroke-dasharray')).toBe('3.4 3.2');
  });

  it('未开始：段数超过可读上限（>8）时回退旧虚线圆，不画一圈看不清的碎段', () => {
    const wrapper = mountRow(task({ id: 1, status: 'TODO', stage_total: 12, stage_done: 0 }));
    expect(indicatorCircles(wrapper)[0].attributes('stroke-dasharray')).toBe('3.4 3.2');
  });

  it('进行中：总段数=步骤数，完成段绿色、进行中段蓝色', () => {
    const zero = mountRow(task({ id: 1, status: 'IN_PROGRESS', stage_total: 4, stage_done: 0 }));
    const zeroCircles = indicatorCircles(zero);
    expect(zeroCircles).toHaveLength(2);
    expect(zeroCircles[1].attributes('stroke')).toBe('#4ade80');

    const half = mountRow(task({ id: 2, status: 'IN_PROGRESS', stage_total: 4, stage_done: 2 }));
    const halfCircles = indicatorCircles(half);
    expect(halfCircles).toHaveLength(3);
    expect(halfCircles[1].attributes('stroke')).toBe('#4ade80');
    expect(halfCircles[2].attributes('stroke')).toBe('#16a34a');

    const full = mountRow(task({ id: 3, status: 'IN_PROGRESS', stage_total: 4, stage_done: 4 }));
    const fullCircles = indicatorCircles(full);
    expect(fullCircles).toHaveLength(2);
    expect(fullCircles[1].attributes('stroke')).toBe('#16a34a');
    expect(fullCircles[1].attributes('stroke-dasharray')).toBe(fullCircles[0].attributes('stroke-dasharray'));
  });

  it('进行中：拿不到阶段数时回退旧的 70% 弧（42.2 18.1）', () => {
    const wrapper = mountRow(task({ id: 1, status: 'IN_PROGRESS' }));
    expect(indicatorCircles(wrapper)[1].attributes('stroke-dasharray')).toBe('42.2 18.1');
  });

  it('进行中：脏数据（已完成 > 总数）夹到 100%，全段绿色', () => {
    const wrapper = mountRow(task({ id: 1, status: 'IN_PROGRESS', stage_total: 2, stage_done: 5 }));
    const circles = indicatorCircles(wrapper);
    expect(circles).toHaveLength(2);
    expect(circles[1].attributes('stroke')).toBe('#16a34a');
    expect(circles[1].attributes('stroke-dasharray')).toBe(circles[0].attributes('stroke-dasharray'));
  });

  it('其它状态（暂停 / 已完成 / 已取消）样式不变：不按阶段数分段也不画进度弧', () => {
    for (const status of ['ON_HOLD', 'DONE', 'CANCELLED'] as const) {
      const wrapper = mountRow(task({ id: 1, status, stage_total: 3, stage_done: 1 }));
      const dashed = indicatorCircles(wrapper)
        .map((circle) => circle.attributes('stroke-dasharray'))
        .filter((value) => value !== undefined);
      expect(dashed, status).toEqual([]);
    }
  });

  it('#643 待验收 / 验收中：各段无缝连接，已完成段深绿、进行中段浅绿', () => {
    for (const status of ['WAIT_REVIEW', 'REVIEWING'] as const) {
      const wrapper = mountRow(task({ id: 1, status, stage_total: 3, stage_done: 2 }));
      const circles = indicatorCircles(wrapper);
      expect(circles, status).toHaveLength(3);
      const [seg, gap] = dashNumbers(circles[0].attributes('stroke-dasharray'));
      expect(gap, status).toBe(0);
      expect(seg, status).toBeCloseTo(CIRC, 2);
      expect(circles[1].attributes('stroke'), status).toBe('#4ade80');
      expect(circles[2].attributes('stroke'), status).toBe('#16a34a');
      const done = dashNumbers(circles[2].attributes('stroke-dasharray'));
      expect(done[0], status).toBeCloseTo(CIRC * (2 / 3), 2);
      expect(done[1], status).toBeCloseTo(CIRC, 2);
    }
  });

  it('#643 待验收 / 验收中：拿不到节点数（老后端 / 缺链）⇒ 回退橙色整环，不画空环', () => {
    const wrapper = mountRow(task({ id: 1, status: 'WAIT_REVIEW' }));
    const circles = indicatorCircles(wrapper);
    expect(circles).toHaveLength(2);
    expect(circles.map((c) => c.attributes('stroke-dasharray')).filter(Boolean)).toEqual([]);
  });
});

describe('mobile 任务行 · 只读入口', () => {
  it('整行是进入详情的按钮，点击只发出 open（没有任何写操作按钮）', async () => {
    const wrapper = mountRow(task({ id: 11, status: 'IN_PROGRESS' }));
    expect(wrapper.element.tagName).toBe('BUTTON');
    await wrapper.trigger('click');
    expect(wrapper.emitted('open')).toHaveLength(1);
    // 只读：行内不应出现任何 form 元素
    expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
  });

  it('标题保留完整文本（两行截断是样式，不改文本内容）', () => {
    const title = '手机端任务页：列表可读可用 + 任务详情（只读，不做写操作）';
    expect(mountRow(task({ id: 12, status: 'IN_PROGRESS', title })).find('.mx-task-row__title').text()).toBe(title);
  });
});
