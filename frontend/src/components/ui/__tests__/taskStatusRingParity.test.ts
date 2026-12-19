import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import i18n from '../../../i18n';
import type { AgentTask, AgentTaskStatus } from '../../../types';
import MobileTaskRow from '../../../mobile/components/tasks/MobileTaskRow.vue';
import TaskKanbanCard from '../../console/tasks/TaskKanbanCard.vue';

/**
 * #624 的**跨端一致**判据：手机端任务行与 PC 看板卡片画的是**同一个环**。
 *
 * 光有「两端各自有圆环用例」不够 —— 两边各写一套也能各自绿。这里同一份任务分别挂到
 * 两端，逐项比对环的 DOM：tone 类、读屏文案、每个 circle 的 stroke-dasharray。
 * 只要有一端偷偷改了分段/进度/文案，这里就红。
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

function task(status: AgentTaskStatus, stageTotal: number, stageDone: number): AgentTask {
  return {
    id: 624,
    team_id: 2,
    title: '状态环对齐',
    description: '',
    assignee_id: 7,
    creator_id: 0,
    reviewer_id: null,
    status,
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-18T01:44:00',
    updated_at: '2026-12-18T01:44:00',
    stage_total: stageTotal,
    stage_done: stageDone,
  };
}

function ringOf(wrapper: ReturnType<typeof mount>) {
  const ring = wrapper.find('.task-status-ring');
  expect(ring.exists()).toBe(true);
  return {
    tone: ring.classes().find((name) => name.startsWith('task-status-ring--')) ?? '',
    label: ring.attributes('aria-label'),
    title: ring.attributes('title'),
    role: ring.attributes('role'),
    dashes: ring.findAll('svg circle').map((circle) => circle.attributes('stroke-dasharray') ?? ''),
    paths: ring.findAll('svg path').length,
  };
}

function mountMobile(target: AgentTask) {
  return mount(MobileTaskRow, {
    props: { task: target, owner: '小美', avatarUrl: '/avatars/007.png' },
    global: { plugins: [i18n] },
  });
}

function mountCard(target: AgentTask) {
  return mount(TaskKanbanCard, {
    props: { task: target, agentLabels: { 7: '小美' }, agentAvatars: { 7: '/avatars/007.png' } },
    global: { plugins: [i18n] },
  });
}

describe('#624 手机端与 PC 看板画同一个状态环', () => {
  it('8 个状态 × 有阶段数据：两端 ring 的类/文案/图形逐项相同', () => {
    for (const status of ALL_STATUSES) {
      const fixture = task(status, 3, 1);
      const mobile = ringOf(mountMobile(fixture));
      const pc = ringOf(mountCard(fixture));
      expect(pc, status).toEqual(mobile);
    }
  });

  it('拿不到阶段数据时两端一起回退旧样式（不会一端画空环一端画虚线）', () => {
    const fixture = task('IN_PROGRESS', undefined as unknown as number, undefined as unknown as number);
    const mobile = ringOf(mountMobile(fixture));
    const pc = ringOf(mountCard(fixture));
    expect(mobile.dashes).toEqual(['', '42.2 18.1']);
    expect(pc, 'PC 端回退').toEqual(mobile);
  });

  it('PC 端的环比手机端小（16 vs 24），但几何一致：尺寸只是 style，不影响图形数据', () => {
    const fixture = task('IN_PROGRESS', 4, 2);
    const mobileRing = mountMobile(fixture).find('.task-status-ring');
    const pcRing = mountCard(fixture).find('.task-status-ring');
    // 手机行直径 24（#651 前是 20，73304195 的行布局调整改成 24）；PC 看板卡片 16。
    expect(mobileRing.attributes('style')).toContain('width: 24px');
    expect(pcRing.attributes('style')).toContain('width: 16px');
    // 直径变了，弧长数据不变（同一个 r、同一份模型）
    expect(pcRing.findAll('svg circle').map((c) => c.attributes('stroke-dasharray')))
      .toEqual(mobileRing.findAll('svg circle').map((c) => c.attributes('stroke-dasharray')));
  });
});
