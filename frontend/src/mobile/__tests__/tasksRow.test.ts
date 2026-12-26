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

  /*
   * #744 对齐（3344afa0，Operator 2026-12-25 21:57「unify task status ring segments and
   * show pause icon alongside ring」）：`paused`（ON_HOLD）的环不再是静态整环，改成与
   * `todo` 同一套分段环（段数 = 节点数）。所以「暂停样式不变」这条旧断言过期了：
   * 这里只保留真正没变的两个终态（已完成绿勾 / 已取消灰叉，无 dash）。
   */
  it('终态（已完成 / 已取消）样式不变：不按阶段数分段也不画进度弧', () => {
    for (const status of ['DONE', 'CANCELLED'] as const) {
      const wrapper = mountRow(task({ id: 1, status, stage_total: 3, stage_done: 1 }));
      const dashed = indicatorCircles(wrapper)
        .map((circle) => circle.attributes('stroke-dasharray'))
        .filter((value) => value !== undefined);
      expect(dashed, status).toEqual([]);
    }
  });

  it('暂停（ON_HOLD）：环与待开始同一套分段环（段数 = 节点数），不是静态整环', () => {
    const wrapper = mountRow(task({ id: 1, status: 'ON_HOLD', stage_total: 3, stage_done: 0 }));
    const circles = indicatorCircles(wrapper);
    expect(circles).toHaveLength(1);
    const [seg, gap] = dashNumbers(circles[0].attributes('stroke-dasharray'));
    expect(gap).toBeGreaterThan(0);
    expect(Math.round(CIRC / (seg + gap))).toBe(3);
  });

  it('#643 待验收 / 验收中：按节点数分段（段间留 SEGMENT_GAP），已完成段深绿、进行中段浅绿', () => {
    /** 段间缝宽（与 `taskStatusRing.ts` 的 SEGMENT_GAP 同值；写死数字，改缝宽要能变红）。 */
    const SEGMENT_GAP = 1.4;
    for (const status of ['WAIT_REVIEW', 'REVIEWING'] as const) {
      const wrapper = mountRow(task({ id: 1, status, stage_total: 3, stage_done: 2 }));
      const circles = indicatorCircles(wrapper);
      expect(circles, status).toHaveLength(3);
      const [seg, gap] = dashNumbers(circles[0].attributes('stroke-dasharray'));
      expect(gap, status).toBeCloseTo(SEGMENT_GAP, 2);
      expect(Math.round(CIRC / (seg + gap)), status).toBe(3);
      expect(circles[1].attributes('stroke'), status).toBe('#4ade80');
      expect(circles[2].attributes('stroke'), status).toBe('#16a34a');
      // 已完成 2 段：seg gap seg CIRC（最后一段收在整圈上，不留尾缝）
      const done = dashNumbers(circles[2].attributes('stroke-dasharray'));
      expect(done, status).toHaveLength(4);
      expect(done[0], status).toBeCloseTo(seg, 2);
      expect(done[1], status).toBeCloseTo(SEGMENT_GAP, 2);
      expect(done[2], status).toBeCloseTo(seg, 2);
      expect(done[3], status).toBeCloseTo(CIRC, 2);
    }
  });

  it('#643 待验收 / 验收中：拿不到节点数（老后端 / 缺链）⇒ 回退橙色整环，不画空环', () => {
    const wrapper = mountRow(task({ id: 1, status: 'WAIT_REVIEW' }));
    const circles = indicatorCircles(wrapper);
    expect(circles).toHaveLength(2);
    expect(circles.map((c) => c.attributes('stroke-dasharray')).filter(Boolean)).toEqual([]);
  });
});

describe('mobile 任务行 · 暂停图标（#744）', () => {
  const pauseIcon = (wrapper: ReturnType<typeof mountRow>) => wrapper.find('[data-testid="row-paused-icon"]');

  it('ON_HOLD：行内出现暂停图标，读屏/悬停文案取既有 taskStatus.ON_HOLD', () => {
    const wrapper = mountRow(task({ id: 1, status: 'ON_HOLD', stage_total: 3, stage_done: 1 }));
    const icon = pauseIcon(wrapper);
    expect(icon.exists()).toBe(true);
    expect(icon.attributes('role')).toBe('img');
    expect(icon.attributes('title')).toBe('暂停');
    expect(icon.attributes('aria-label')).toBe('暂停');
    expect(icon.find('svg').exists()).toBe(true);
    // 图标只是补充语义：状态环本身与它的状态文案原样保留（不是拿图标顶替状态环）
    const ring = wrapper.find('.task-status-ring');
    expect(ring.exists()).toBe(true);
    expect(ring.classes()).toContain('task-status-ring--paused');
    expect(ring.attributes('aria-label')).toBe('暂停');
  });

  it('其它 7 个状态都不出现暂停图标（不是给所有行都挂一个）', () => {
    const others: Array<AgentTask['status']> = [
      'TODO', 'PENDING', 'IN_PROGRESS', 'WAIT_REVIEW', 'REVIEWING', 'DONE', 'CANCELLED',
    ];
    for (const status of others) {
      const wrapper = mountRow(task({ id: 1, status, stage_total: 3, stage_done: 1 }));
      expect(pauseIcon(wrapper).exists(), status).toBe(false);
    }
  });

  it('图标落在行尾图标区，排在状态环之前（不挤掉头像与状态环）', () => {
    const wrapper = mountRow(task({ id: 1, status: 'ON_HOLD', stage_total: 3, stage_done: 1 }));
    const icons = wrapper.find('.mx-task-row__icons');
    expect(icons.find('[data-testid="row-paused-icon"]').exists()).toBe(true);
    expect(icons.find('.task-status-ring').exists()).toBe(true);
    const children = Array.from(icons.element.children);
    const iconIndex = children.findIndex((el) => el.getAttribute('data-testid') === 'row-paused-icon');
    const ringIndex = children.findIndex((el) => el.classList.contains('task-status-ring'));
    expect(iconIndex).toBeGreaterThan(-1);
    expect(ringIndex).toBeGreaterThan(iconIndex);
  });
});

describe('mobile 任务行 · 等待依赖沙漏图标（#747）', () => {
  const pendingIcon = (wrapper: ReturnType<typeof mountRow>) => wrapper.find('[data-testid="row-pending-icon"]');

  it('PENDING：行内出现沙漏图标，读屏/悬停文案取既有 taskStatus.PENDING', () => {
    const wrapper = mountRow(task({ id: 1, status: 'PENDING', stage_total: 3, stage_done: 0 }));
    const icon = pendingIcon(wrapper);
    expect(icon.exists()).toBe(true);
    expect(icon.attributes('role')).toBe('img');
    expect(icon.attributes('title')).toBe('等待依赖');
    expect(icon.attributes('aria-label')).toBe('等待依赖');
    expect(icon.find('svg').exists()).toBe(true);
    // 沙漏只是补充语义：状态环本身与它的状态文案原样保留
    const ring = wrapper.find('.task-status-ring');
    expect(ring.exists()).toBe(true);
    expect(ring.classes()).toContain('task-status-ring--todo');
    expect(ring.attributes('aria-label')).toBe('等待依赖');
  });

  it('其它 7 个状态都不出现沙漏图标（不是给所有行都挂一个）', () => {
    const others: Array<AgentTask['status']> = [
      'TODO', 'IN_PROGRESS', 'WAIT_REVIEW', 'REVIEWING', 'ON_HOLD', 'DONE', 'CANCELLED',
    ];
    for (const status of others) {
      const wrapper = mountRow(task({ id: 1, status, stage_total: 3, stage_done: 1 }));
      expect(pendingIcon(wrapper).exists(), status).toBe(false);
    }
  });

  it('沙漏与暂停图标互斥：PENDING 只出沙漏、ON_HOLD 只出暂停', () => {
    const pending = mountRow(task({ id: 1, status: 'PENDING', stage_total: 3, stage_done: 0 }));
    expect(pendingIcon(pending).exists()).toBe(true);
    expect(pending.find('[data-testid="row-paused-icon"]').exists()).toBe(false);

    const paused = mountRow(task({ id: 2, status: 'ON_HOLD', stage_total: 3, stage_done: 1 }));
    expect(paused.find('[data-testid="row-paused-icon"]').exists()).toBe(true);
    expect(pendingIcon(paused).exists()).toBe(false);
  });

  it('沙漏落在行尾图标区，排在状态环之前', () => {
    const wrapper = mountRow(task({ id: 1, status: 'PENDING', stage_total: 3, stage_done: 0 }));
    const icons = wrapper.find('.mx-task-row__icons');
    expect(icons.find('[data-testid="row-pending-icon"]').exists()).toBe(true);
    expect(icons.find('.task-status-ring').exists()).toBe(true);
    const children = Array.from(icons.element.children);
    const iconIndex = children.findIndex((el) => el.getAttribute('data-testid') === 'row-pending-icon');
    const ringIndex = children.findIndex((el) => el.classList.contains('task-status-ring'));
    expect(iconIndex).toBeGreaterThan(-1);
    expect(ringIndex).toBeGreaterThan(iconIndex);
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
