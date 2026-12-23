import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { clearRuntimeStore } from '../../realtime/runtimeStore';
import type { AgentTask, AgentTaskEvent, AgentTaskStage } from '../../types';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';
import { claimActorId, withClaimActors } from '../components/tasks/taskView';

/**
 * #703：手机端任务详情「事件时间线」里，系统自动认领（actor_id=-2 且 CLAIM）的事件
 * 要显示**实际认领人**，而不是「系统」——映射口径与 PC `AgentTaskDetailModal.timelineEvents` 一致。
 *
 * 判据只咬用户看得见的东西：时间线行上的操作者名、事件明细里的操作者名。
 */

const getTaskEventsPageMock = vi.fn();

vi.mock('../../api', () => ({
  getTaskEventsPage: (...args: unknown[]) => getTaskEventsPageMock(...args),
}));

vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: vi.fn().mockResolvedValue([]),
  moveTaskToFolder: vi.fn(),
}));

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

const NAME_BY_ID = new Map<number, string>([
  [6, '小马哥'],
  [7, '阿张'],
  [34, '网关测试'],
]);

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 155,
    team_id: 2,
    title: '测试任务',
    description: '',
    assignee_id: 7,
    creator_id: 6,
    reviewer_id: 34,
    status: 'IN_PROGRESS',
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-06T10:00:00',
    updated_at: '2026-12-06T10:00:00',
    depends_on_details: [],
    ...overrides,
  } as AgentTask;
}

function stage(overrides: Partial<AgentTaskStage> = {}): AgentTaskStage {
  return {
    stage_index: 0,
    node_type: 'EXECUTION',
    name: '',
    owner_id: 7,
    owner_name: '阿张',
    stage_status: 'ACTIVE',
    ...overrides,
  };
}

/** 系统自动认领事件（后端 `actor_id = -2`）。 */
function claimEvent(overrides: Partial<AgentTaskEvent> = {}): AgentTaskEvent {
  return {
    id: 201,
    task_id: 155,
    actor_id: -2,
    from_status: 'TODO',
    to_status: 'IN_PROGRESS',
    content: '执行人认领，系统自动置位',
    action_type: 'CLAIM',
    from_stage: 0,
    to_stage: 0,
    created_at: '2026-12-24T02:19:29',
    updated_at: '2026-12-24T02:19:29',
    ...overrides,
  };
}

async function mountPanel(task: AgentTask, events: AgentTaskEvent[]) {
  getTaskEventsPageMock.mockResolvedValue({ events, total: events.length });
  const wrapper = mount(MobileTaskDetailPanel, {
    props: { task, loading: false, errorText: '', nameById: NAME_BY_ID },
    global: { plugins: [makeI18n()], stubs: { teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

describe('手机端任务详情 · 系统 CLAIM 事件显示认领人（#703）', () => {
  beforeEach(() => {
    clearRuntimeStore();
    getTaskEventsPageMock.mockReset();
  });

  it('stage owner 命中：CLAIM 事件显示节点负责人名，不再是「系统」', async () => {
    // 节点负责人(34) 与处理人(7) 不同，确认命中的是 stage owner 而不是兜底 assignee
    const wrapper = await mountPanel(makeTask({ stages: [stage({ owner_id: 34, owner_name: '网关测试' })] }), [claimEvent()]);
    const actors = wrapper.findAll('.mx-event-row__actor').map((node) => node.text().trim());
    expect(actors).toEqual(['网关测试']);
  });

  it('无节点命中且 to_status=REVIEWING ⇒ 兜底验收人', async () => {
    const wrapper = await mountPanel(makeTask(), [
      claimEvent({ id: 202, from_status: 'IN_PROGRESS', to_status: 'REVIEWING', from_stage: null, to_stage: null }),
    ]);
    expect(wrapper.find('.mx-event-row__actor').text().trim()).toBe('网关测试');
  });

  it('无节点命中且非 REVIEWING ⇒ 兜底处理人', async () => {
    const wrapper = await mountPanel(makeTask(), [
      claimEvent({ id: 203, from_stage: null, to_stage: null }),
    ]);
    expect(wrapper.find('.mx-event-row__actor').text().trim()).toBe('阿张');
  });

  it('拿不到认领人（无节点、无处理人/验收人）⇒ 保留原行为「系统」', async () => {
    const wrapper = await mountPanel(
      makeTask({ assignee_id: 0, reviewer_id: null }),
      [claimEvent({ id: 204, from_stage: null, to_stage: null })],
    );
    expect(wrapper.find('.mx-event-row__actor').text().trim()).toBe('系统');
  });

  it('非 CLAIM 的系统事件保持「系统」', async () => {
    const wrapper = await mountPanel(makeTask({ stages: [stage()] }), [
      claimEvent({ id: 205, action_type: null, content: '系统迁移快照（v1 → v2）' }),
    ]);
    expect(wrapper.find('.mx-event-row__actor').text().trim()).toBe('系统');
  });

  it('点开事件明细，操作者与列表一致（同样是认领人名）', async () => {
    const wrapper = await mountPanel(makeTask({ stages: [stage()] }), [claimEvent({ content: '认领置位' })]);
    await wrapper.find('.mx-event-row').trigger('click');
    const detail = wrapper.find('[data-testid="mx-task-event-detail"]');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('阿张');
    expect(detail.text()).not.toContain('系统');
  });
});

describe('withClaimActors / claimActorId 纯函数（#703）', () => {
  it('只替换系统 CLAIM 事件的 actor_id，不改原事件、不动其它事件', () => {
    const task = makeTask({ stages: [stage({ stage_index: 1, owner_id: 34 })] });
    const claim = claimEvent({ to_stage: 1, from_stage: 0 });
    const comment = claimEvent({ id: 300, actor_id: 7, action_type: 'COMMENT', to_stage: null, from_stage: null });

    const mapped = withClaimActors([claim, comment], task);
    expect(mapped[0].actor_id).toBe(34);
    expect(claim.actor_id).toBe(-2); // 不改原对象
    expect(mapped[1]).toBe(comment);

    expect(claimActorId(claim, task)).toBe(34);
    expect(claimActorId(claimEvent({ from_stage: null, to_stage: null, to_status: 'REVIEWING' }), task)).toBe(34);
    expect(claimActorId(claimEvent({ from_stage: null, to_stage: null }), task)).toBe(7);
    expect(claimActorId(claimEvent({ from_stage: null, to_stage: null }), makeTask({ assignee_id: 0, reviewer_id: null }))).toBeNull();
  });
});
