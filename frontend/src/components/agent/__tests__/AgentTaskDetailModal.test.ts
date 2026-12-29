import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentTaskDetailModal from '../AgentTaskDetailModal.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore, getTeamTasks, setTeamTasks } from '../../../realtime/runtimeStore';
import type {
  AgentInfo,
  AgentTask,
  AgentTaskDependencySummary,
  AgentTaskEvent,
  TaskFolder,
} from '../../../types';

const {
  getTaskDetailMock,
  getTaskEventsPageMock,
  getAgentsByTeamIdMock,
  getTeamTaskFoldersMock,
  moveTaskToFolderMock,
  commentTaskMock,
  performTaskActionMock,
} = vi.hoisted(() => ({
  getTaskDetailMock: vi.fn(),
  getTaskEventsPageMock: vi.fn(),
  getAgentsByTeamIdMock: vi.fn(),
  getTeamTaskFoldersMock: vi.fn(),
  moveTaskToFolderMock: vi.fn(),
  commentTaskMock: vi.fn(),
  performTaskActionMock: vi.fn(),
}));

vi.mock('../../../api', () => ({
  getTaskDetail: getTaskDetailMock,
  getTaskEventsPage: getTaskEventsPageMock,
  getAgentsByTeamId: getAgentsByTeamIdMock,
  commentTask: commentTaskMock,
  performTaskAction: performTaskActionMock,
}));

vi.mock('../../../api/taskFolders', () => ({
  getTeamTaskFolders: getTeamTaskFoldersMock,
  moveTaskToFolder: moveTaskToFolderMock,
}));

vi.mock('../../../realtime/wsClient', () => ({
  subscribeRealtimeEvents: () => () => {},
}));

/** 弹窗自取成员名（#570 后不再由调用方传 `*Label`）：这里给 1 创建人 / 2 处理人 / 3 验收人。 */
function agent(id: number, name: string): AgentInfo {
  return { id, name, i18n: {}, model: '', status: 'idle' } as AgentInfo;
}
const TEAM_AGENTS: AgentInfo[] = [agent(1, '创建人'), agent(2, '处理人'), agent(3, '验收人'), agent(7, '阿张')];

function baseTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 155,
    team_id: 1,
    title: '测试任务',
    description: '',
    assignee_id: 2,
    creator_id: 1,
    reviewer_id: null,
    status: 'PENDING',
    priority: 'HIGH',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-11-08 01:36:02',
    updated_at: '2026-11-08 01:36:02',
    depends_on_details: [],
    ...overrides,
  };
}

function dependency(overrides: Partial<AgentTaskDependencySummary> = {}): AgentTaskDependencySummary {
  return {
    task_id: 153,
    title: '托管容器加 note 说明字段：create_container 可传、list_containers 可见（DB+迁移+工具契约）',
    status: 'IN_PROGRESS',
    ...overrides,
  };
}

async function mountModal(task: AgentTask, events: AgentTaskEvent[] = [], folders: TaskFolder[] = []) {
  getTaskDetailMock.mockResolvedValue(task);
  getTaskEventsPageMock.mockResolvedValue({ events, total: events.length });
  getAgentsByTeamIdMock.mockResolvedValue(TEAM_AGENTS);
  getTeamTaskFoldersMock.mockResolvedValue(folders);

  const wrapper = mount(AgentTaskDetailModal, {
    // #570：对外只收 taskId（null = 关闭）；详情/目录/成员名/改目录都在弹窗自己做。
    props: { taskId: task.id },
    global: { plugins: [i18n], stubs: { teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  // #570：目录 / 成员名 / 垫屏快照都走 runtimeStore 缓存，逐条用例之间必须清干净，
  // 否则上一条用例 seed 进去的目录与成员会污染下一条。
  clearRuntimeStore();
  getAgentsByTeamIdMock.mockReset();
  getTeamTaskFoldersMock.mockReset();
  moveTaskToFolderMock.mockReset();
});

describe('AgentTaskDetailModal 依赖任务列表', () => {
  beforeEach(() => {
    getTaskDetailMock.mockReset();
    getTaskEventsPageMock.mockReset();
  });

  it('每个依赖显示为 #id 标签，hover 时通过 HoverTooltip 显示完整标题与状态', async () => {
    const wrapper = await mountModal(baseTask({
      depends_on: [153, 154],
      depends_on_details: [
        dependency(),
        dependency({ task_id: 154, title: '第二个依赖', status: 'DONE' }),
      ],
    }));

    const rows = wrapper.findAll('.task-detail-modal__dep');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toBe('#153');
    expect(rows[0].attributes('title')).toBeUndefined();
    expect(rows[1].text()).toBe('#154');

    const tooltips = wrapper.findAllComponents({ name: 'HoverTooltip' });
    expect(tooltips).toHaveLength(2);
    expect(tooltips[0].props('text')).toBe(
      '#153 托管容器加 note 说明字段：create_container 可传、list_containers 可见（DB+迁移+工具契约）（进行中）',
    );
    expect(tooltips[1].props('text')).toBe('#154 第二个依赖（已完成）');
  });

  it('已删除的依赖仍显示编号，HoverTooltip 提示已删除', async () => {
    const wrapper = await mountModal(baseTask({
      depends_on: [153],
      depends_on_details: [dependency({ status: 'UNKNOWN' })],
    }));

    const rows = wrapper.findAll('.task-detail-modal__dep');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toBe('#153');
    const tooltips = wrapper.findAllComponents({ name: 'HoverTooltip' });
    expect(tooltips[0].props('text')).toContain('（已删除）');
  });

  it('没有依赖详情时回退为编号列表', async () => {
    const wrapper = await mountModal(baseTask({ depends_on: [153, 154] }));

    expect(wrapper.findAll('.task-detail-modal__dep')).toHaveLength(0);
    const sectionText = wrapper.text();
    expect(sectionText).toContain('#153, #154');
  });
});

describe('AgentTaskDetailModal 多节点流转图', () => {
  beforeEach(() => {
    getTaskDetailMock.mockReset();
    getTaskEventsPageMock.mockReset();
  });

  it('用多节点连线图替代创建人/处理人/验收人字段，并展示多级节点与状态', async () => {
    const wrapper = await mountModal(baseTask({
      status: 'REVIEWING',
      current_stage: 1,
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '后端开发',
          owner_id: 2,
          owner_name: '网关开发',
          stage_status: 'APPROVED',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '组长初审',
          owner_id: 3,
          owner_name: '网关测试',
          stage_status: 'ACTIVE',
        },
        {
          stage_index: 2,
          node_type: 'REVIEW',
          name: '总监终审',
          owner_id: 4,
          owner_name: '技术总监',
          stage_status: 'WAITING',
        },
      ],
    }));

    // 原来的创建人/处理人/验收人已不在顶部元数据网格中（依赖任务已并入元信息网格）
    const dtLabels = wrapper.findAll('.task-detail-modal__grid dt').map((el) => el.text());
    expect(dtLabels).toEqual(['任务 ID', '创建时间', '房间', '依赖任务']);

    // 流转图渲染 4 个节点（创建人 + 3 个 stage）与 3 条连线
    const nodes = wrapper.findAll('.task-workflow-graph__node');
    const edges = wrapper.findAll('.task-workflow-graph__edge');
    expect(nodes).toHaveLength(4);
    expect(edges).toHaveLength(3);

    expect(nodes[0].find('.task-workflow-graph__stage').text()).toBe('创建');
    expect(nodes[0].find('.task-workflow-graph__owner').text()).toBe('创建人');
    expect(nodes[0].attributes('data-state')).toBe('approved');
    expect(edges[0].classes()).toContain('is-done');

    expect(nodes[1].find('.task-workflow-graph__stage').text()).toBe('后端开发');
    expect(nodes[1].find('.task-workflow-graph__owner').text()).toBe('网关开发');
    expect(nodes[1].attributes('data-state')).toBe('approved');
    expect(edges[1].classes()).toContain('is-done');

    expect(nodes[2].find('.task-workflow-graph__stage').text()).toBe('组长初审');
    expect(nodes[2].find('.task-workflow-graph__owner').text()).toBe('网关测试');
    expect(nodes[2].attributes('data-state')).toBe('active');
    expect(edges[2].classes()).not.toContain('is-done');

    expect(nodes[3].find('.task-workflow-graph__stage').text()).toBe('总监终审');
    expect(nodes[3].find('.task-workflow-graph__owner').text()).toBe('技术总监');
    expect(nodes[3].attributes('data-state')).toBe('waiting');
  });

  it('缺少 stages 时按 assignee_id / reviewer_id 回退生成节点链', async () => {
    const wrapper = await mountModal(baseTask({
      status: 'IN_PROGRESS',
      assignee_id: 2,
      reviewer_id: 3,
    }));

    const nodes = wrapper.findAll('.task-workflow-graph__node');
    expect(nodes).toHaveLength(3);
    expect(nodes[1].find('.task-workflow-graph__stage').text()).toBe('执行');
    expect(nodes[1].attributes('data-state')).toBe('active');
    expect(nodes[2].find('.task-workflow-graph__stage').text()).toBe('验收');
    expect(nodes[2].attributes('data-state')).toBe('waiting');
  });

  it('任务处于 TODO / ON_HOLD / DONE 时正确映射当前节点状态', async () => {
    const todoWrapper = await mountModal(baseTask({
      status: 'TODO',
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '',
          owner_id: 2,
          owner_name: '小马哥',
          stage_status: 'ACTIVE',
        },
      ],
    }));
    expect(todoWrapper.findAll('.task-workflow-graph__node')[1].attributes('data-state')).toBe('todo');

    const holdWrapper = await mountModal(baseTask({
      status: 'ON_HOLD',
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '',
          owner_id: 2,
          owner_name: '小马哥',
          stage_status: 'ACTIVE',
        },
      ],
    }));
    expect(holdWrapper.findAll('.task-workflow-graph__node')[1].attributes('data-state')).toBe('hold');

    const doneWrapper = await mountModal(baseTask({
      status: 'DONE',
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '',
          owner_id: 2,
          owner_name: '小马哥',
          stage_status: 'APPROVED',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '',
          owner_id: 3,
          owner_name: '验收员',
          stage_status: 'APPROVED',
        },
      ],
    }));
    const doneNodes = doneWrapper.findAll('.task-workflow-graph__node');
    expect(doneNodes[1].attributes('data-state')).toBe('approved');
    expect(doneNodes[2].attributes('data-state')).toBe('approved');
  });

  it('任务处于 PENDING（等待依赖）时创建节点显示为已完成（approved），后续执行节点显示为等待', async () => {
    const pendingWrapper = await mountModal(baseTask({
      status: 'PENDING',
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '',
          owner_id: 2,
          owner_name: '网关开发',
          stage_status: 'ACTIVE',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '',
          owner_id: 3,
          owner_name: '网关测试',
          stage_status: 'WAITING',
        },
      ],
    }));

    const nodes = pendingWrapper.findAll('.task-workflow-graph__node');
    const edges = pendingWrapper.findAll('.task-workflow-graph__edge');
    expect(nodes[0].attributes('data-state')).toBe('approved');
    expect(nodes[0].attributes('title')).toContain('已创建');
    expect(edges[0].classes()).toContain('is-done');
    expect(nodes[1].attributes('data-state')).toBe('waiting');
    expect(nodes[2].attributes('data-state')).toBe('waiting');
  });

  it('事件时间线存在 REJECT 时将对应打回节点标红，重新 ADVANCE 后恢复', async () => {
    const baseEvents: AgentTaskEvent[] = [
      {
        id: 1,
        task_id: 155,
        actor_id: 2,
        from_status: 'IN_PROGRESS',
        to_status: 'REVIEWING',
        content: '提审',
        action_type: 'ADVANCE',
        from_stage: 0,
        to_stage: 1,
        created_at: '2026-11-15 20:00:00',
        updated_at: '2026-11-15 20:00:00',
      },
      {
        id: 2,
        task_id: 155,
        actor_id: 3,
        from_status: 'REVIEWING',
        to_status: 'IN_PROGRESS',
        content: '需要补充测试',
        action_type: 'REJECT',
        from_stage: 1,
        to_stage: 0,
        created_at: '2026-11-15 20:10:00',
        updated_at: '2026-11-15 20:10:00',
      },
    ];

    const rejectedWrapper = await mountModal(baseTask({
      id: 201,
      status: 'IN_PROGRESS',
      current_stage: 0,
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '',
          owner_id: 2,
          owner_name: '二部开发',
          stage_status: 'ACTIVE',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '',
          owner_id: 3,
          owner_name: '二部测试',
          stage_status: 'WAITING',
        },
      ],
    }), baseEvents);

    const rejectedNodes = rejectedWrapper.findAll('.task-workflow-graph__node');
    expect(rejectedNodes[0].attributes('data-state')).toBe('approved');
    expect(rejectedNodes[1].attributes('data-state')).toBe('active');
    expect(rejectedNodes[2].attributes('data-state')).toBe('rejected');

    // 重新提审并通过阶段 1 进入阶段 2 后，阶段 1 恢复为绿色已通过
    const passedWrapper = await mountModal(baseTask({
      id: 202,
      status: 'REVIEWING',
      current_stage: 2,
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '',
          owner_id: 2,
          owner_name: '二部开发',
          stage_status: 'APPROVED',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '初审',
          owner_id: 3,
          owner_name: '二部测试',
          stage_status: 'APPROVED',
        },
        {
          stage_index: 2,
          node_type: 'REVIEW',
          name: '终审',
          owner_id: 4,
          owner_name: '总监',
          stage_status: 'ACTIVE',
        },
      ],
    }), [
      ...baseEvents,
      {
        id: 3,
        task_id: 202,
        actor_id: 2,
        from_status: 'IN_PROGRESS',
        to_status: 'REVIEWING',
        content: '已修复',
        action_type: 'ADVANCE',
        from_stage: 0,
        to_stage: 1,
        created_at: '2026-11-15 20:20:00',
        updated_at: '2026-11-15 20:20:00',
      },
      {
        id: 4,
        task_id: 202,
        actor_id: 3,
        from_status: 'REVIEWING',
        to_status: 'REVIEWING',
        content: '初审通过',
        action_type: 'ADVANCE',
        from_stage: 1,
        to_stage: 2,
        created_at: '2026-11-15 20:30:00',
        updated_at: '2026-11-15 20:30:00',
      },
    ]);

    const passedNodes = passedWrapper.findAll('.task-workflow-graph__node');
    expect(passedNodes[1].attributes('data-state')).toBe('approved');
    expect(passedNodes[2].attributes('data-state')).toBe('approved');
    expect(passedNodes[3].attributes('data-state')).toBe('active');
  });
});

// #466：任务状态拆出 `WAIT_REVIEW`（待验收，交棒未认领）与 `REVIEWING`（验收中，审核人已认领）。
// 这两态在详情里必须肉眼可分：徽章文案 + 流转图节点状态词/配色都要跟着走，
// 否则「拆分」只在数据库里成立，界面上仍然是同一个「待验收」。
describe('AgentTaskDetailModal 待验收 / 验收中两态（#466）', () => {
  beforeEach(() => {
    getTaskDetailMock.mockReset();
    getTaskEventsPageMock.mockReset();
  });

  it('WAIT_REVIEW：徽章与审核节点都为「待验收」，不出现「验收中」', async () => {
    const wrapper = await mountModal(baseTask({
      status: 'WAIT_REVIEW',
      current_stage: 1,
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '二部开发',
          owner_id: 2,
          owner_name: '二部开发',
          stage_status: 'APPROVED',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '阿张验收',
          owner_id: 7,
          owner_name: '阿张',
          // 后端 `StageStatus.READY`（轮到未认领）在前端归一化后落成 `WAITING`（前端枚举只有三态），
          // 两种都走同一条「待验收」渲染分支。
          stage_status: 'WAITING',
        },
      ],
    }));

    const badge = wrapper.find('.task-detail-modal__badge[data-status]');
    expect(badge.attributes('data-status')).toBe('WAIT_REVIEW');
    expect(badge.text()).toBe('待验收');

    const stageNodes = wrapper.findAll('.task-workflow-graph__node[data-kind="stage"]');
    expect(stageNodes[0].attributes('data-state')).toBe('approved');
    // 未认领：审核节点是「等待」态，状态词是「待验收」（改前这里会是 active + 「验收中」）
    expect(stageNodes[1].attributes('data-state')).toBe('waiting');
    expect(stageNodes[1].attributes('title')).toContain('待验收');
    expect(wrapper.find('.task-workflow-graph').text()).not.toContain('验收中');
  });

  it('REVIEWING：徽章与审核节点都为「验收中」', async () => {
    const wrapper = await mountModal(baseTask({
      status: 'REVIEWING',
      current_stage: 1,
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '二部开发',
          owner_id: 2,
          owner_name: '二部开发',
          stage_status: 'APPROVED',
        },
        {
          stage_index: 1,
          node_type: 'REVIEW',
          name: '阿张验收',
          owner_id: 7,
          owner_name: '阿张',
          stage_status: 'ACTIVE',
        },
      ],
    }));

    const badge = wrapper.find('.task-detail-modal__badge[data-status]');
    expect(badge.attributes('data-status')).toBe('REVIEWING');
    expect(badge.text()).toBe('验收中');

    const stageNodes = wrapper.findAll('.task-workflow-graph__node[data-kind="stage"]');
    expect(stageNodes[1].attributes('data-state')).toBe('active');
    expect(stageNodes[1].attributes('title')).toContain('验收中');
  });

  it('没有节点明细时（fallbackStages）同样按任务状态区分两态', async () => {
    const waiting = await mountModal(baseTask({ status: 'WAIT_REVIEW', reviewer_id: 7 }));
    const waitingNodes = waiting.findAll('.task-workflow-graph__node[data-kind="stage"]');
    // 已交棒：执行节点必须显示「已通过」，而不是看起来还在干活（改前会是 active）
    expect(waitingNodes[0].attributes('data-state')).toBe('approved');
    expect(waitingNodes[1].attributes('data-state')).toBe('waiting');
    expect(waitingNodes[1].attributes('title')).toContain('待验收');

    const reviewing = await mountModal(baseTask({ id: 156, status: 'REVIEWING', reviewer_id: 7 }));
    const reviewingNodes = reviewing.findAll('.task-workflow-graph__node[data-kind="stage"]');
    expect(reviewingNodes[0].attributes('data-state')).toBe('approved');
    expect(reviewingNodes[1].attributes('data-state')).toBe('active');
    expect(reviewingNodes[1].attributes('title')).toContain('验收中');
  });
});

/**
 * #558：详情弹窗里的「所属目录」选择器。
 *
 * 只覆盖三件承重的事：不传目录不出现（向后兼容）、传了按树展示当前目录、
 * 改选只 emit 不自己发请求（请求归容器）。
 */
describe('AgentTaskDetailModal 所属目录（#558 / #570）', () => {
  const folders: TaskFolder[] = [
    { id: 1, team_id: 1, name: 'v0.8 迭代', parent_id: null, created_at: null, updated_at: null },
    { id: 2, team_id: 1, name: '前端优化', parent_id: 1, created_at: null, updated_at: null },
    { id: 3, team_id: 1, name: '后端重构', parent_id: 1, created_at: null, updated_at: null },
  ];

  beforeEach(() => {
    getTaskDetailMock.mockReset();
    getTaskEventsPageMock.mockReset();
  });

  it('对外只收 taskId：不传 labels/目录/回调，弹窗自己渲染（props 只有 taskId）', async () => {
    const wrapper = await mountModal(baseTask({ folder_id: 2 }), [], folders);
    expect(Object.keys(wrapper.props())).toEqual(['taskId']);
    expect(wrapper.emitted('change-folder')).toBeUndefined();
    // 成员名自取（原来由外面传 `creatorLabel` 等）
    expect(wrapper.find('.task-workflow-graph').text()).toContain('创建人');
  });

  it('该团队没有目录时不渲染选择器（不猜、也不显示空入口）', async () => {
    const wrapper = await mountModal(baseTask(), [], []);
    expect(wrapper.find('[data-testid="task-detail-folder-select"]').exists()).toBe(false);
  });

  it('目录由弹窗自己取（getTeamTaskFolders(team_id)）：点开选择器展示「根级」+ 树形缩进目录并标出当前目录', async () => {
    const wrapper = await mountModal(baseTask({ folder_id: 2 }), [], folders);
    expect(getTeamTaskFoldersMock).toHaveBeenCalledWith(1);

    const trigger = wrapper.find('[data-testid="task-detail-folder-select"]');
    expect(trigger.exists()).toBe(true);
    expect(wrapper.find('[data-testid="task-detail-folder-current"]').text()).toBe('前端优化');

    await trigger.trigger('click');
    const rootOption = wrapper.find('[data-testid="move-target-root"]');
    expect(rootOption.text()).toBe('根目录');
    expect(wrapper.find('[data-testid="move-target-1"]').attributes('style')).toContain('padding-left: 24px');
    expect(wrapper.find('[data-testid="move-target-2"]').attributes('style')).toContain('padding-left: 40px');
    expect(wrapper.find('[data-testid="move-target-2"]').classes()).toContain('is-selected');
  });

  it('确认后弹窗自己发 moveTaskToFolder 并回写：详情里的当前目录与 store 缓存都跟着变', async () => {
    const task = baseTask({ folder_id: 2 });
    // 弹窗的「垫屏快照」来自 store 缓存 —— 先把任务放进缓存，回写才有的可写
    setTeamTasks(1, [task]);
    moveTaskToFolderMock.mockResolvedValue({ ...task, folder_id: 3 });

    const wrapper = await mountModal(task, [], folders);
    expect(wrapper.find('[data-testid="task-detail-folder-current"]').text()).toBe('前端优化');

    await wrapper.find('[data-testid="task-detail-folder-select"]').trigger('click');
    await wrapper.find('[data-testid="move-target-3"]').trigger('click');
    await wrapper.find('[data-testid="move-confirm"]').trigger('click');
    expect(moveTaskToFolderMock).not.toHaveBeenCalled();
    await wrapper.findComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
    await flushPromises();

    expect(moveTaskToFolderMock).toHaveBeenCalledWith(155, 3);
    expect(wrapper.find('[data-testid="task-detail-folder-current"]').text()).toBe('后端重构');
    expect(getTeamTasks(1)[0].folder_id).toBe(3);
    // 不再把请求推回父级
    expect(wrapper.emitted('change-folder')).toBeUndefined();
  });

  it('选「根级」确认 ⇒ moveTaskToFolder(taskId, null)，当前目录变「根级」', async () => {
    const task = baseTask({ folder_id: 2 });
    setTeamTasks(1, [task]);
    moveTaskToFolderMock.mockResolvedValue({ ...task, folder_id: null });

    const wrapper = await mountModal(task, [], folders);
    await wrapper.find('[data-testid="task-detail-folder-select"]').trigger('click');
    await wrapper.find('[data-testid="move-target-root"]').trigger('click');
    await wrapper.find('[data-testid="move-confirm"]').trigger('click');
    await wrapper.findComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
    await flushPromises();

    expect(moveTaskToFolderMock).toHaveBeenCalledWith(155, null);
    expect(wrapper.find('[data-testid="task-detail-folder-current"]').text()).toBe('根目录');
    expect(getTeamTasks(1)[0].folder_id).toBeNull();
  });

  it('改目录失败给出可读提示（错误码翻文案），且当前目录不变', async () => {
    const task = baseTask({ folder_id: 2 });
    setTeamTasks(1, [task]);
    moveTaskToFolderMock.mockRejectedValue(new Error('Request failed: 400 task_not_found'));

    const wrapper = await mountModal(task, [], folders);
    await wrapper.find('[data-testid="task-detail-folder-select"]').trigger('click');
    await wrapper.find('[data-testid="move-target-3"]').trigger('click');
    await wrapper.find('[data-testid="move-confirm"]').trigger('click');
    await wrapper.findComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
    await flushPromises();

    const error = wrapper.find('[data-testid="task-detail-folder-error"]');
    expect(error.exists()).toBe(true);
    expect(error.text()).toContain('任务已不存在');
    expect(error.text()).not.toContain('task_not_found');
    expect(wrapper.find('[data-testid="task-detail-folder-current"]').text()).toBe('前端优化');
  });

  it('任务在根目录（folder_id 为 null）时当前目录显示「根级」', async () => {
    const wrapper = await mountModal(baseTask({ folder_id: null }), [], folders);
    expect(wrapper.find('[data-testid="task-detail-folder-current"]').text()).toBe('根目录');
    await wrapper.find('[data-testid="task-detail-folder-select"]').trigger('click');
    expect(wrapper.find('[data-testid="move-target-root"]').classes()).toContain('is-selected');
  });

  it('左右两栏布局：左栏放任务信息、右栏放时间线与人工评论区，且支持提交评论', async () => {
    commentTaskMock.mockResolvedValue({
      id: 999,
      task_id: 155,
      actor_id: -1,
      from_status: null,
      to_status: null,
      content: '人工补充一条验收意见',
      action_type: null,
      from_stage: null,
      to_stage: null,
      created_at: '2026-12-23T15:20:00Z',
      updated_at: '2026-12-23T15:20:00Z',
    } satisfies AgentTaskEvent);

    const wrapper = await mountModal(baseTask({ creator_id: -1 }), [], folders);
    expect(wrapper.find('.task-detail-modal__left').exists()).toBe(true);
    expect(wrapper.find('.task-detail-modal__right .task-detail-modal__timeline-wrap').exists()).toBe(true);
    expect(wrapper.find('.task-detail-modal__right [data-testid="task-comment-form"]').exists()).toBe(true);
    expect(wrapper.find('.task-detail-modal__left').text()).toContain('操作者');

    const input = wrapper.find('[data-testid="task-comment-input"]');
    await input.setValue('  人工补充一条验收意见  ');
    await wrapper.find('[data-testid="task-comment-form"]').trigger('submit');
    await flushPromises();

    expect(commentTaskMock).toHaveBeenCalledWith(155, '人工补充一条验收意见', []);
    await flushPromises();
    expect((wrapper.find('[data-testid="task-comment-input"]').element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.find('.task-detail-modal__right').text()).toContain('人工补充一条验收意见');
    expect(wrapper.find('.task-detail-modal__right').text()).toContain('操作者');
  });

  it('暂停（ON_HOLD）任务显示恢复推进按钮，支持输入备注后提交', async () => {
    const onHoldTask = baseTask({ status: 'ON_HOLD' });
    const resumedTask = baseTask({
      status: 'TODO',
      events: [{
        id: 1001,
        task_id: 155,
        actor_id: -1,
        from_status: 'ON_HOLD',
        to_status: 'TODO',
        content: '人工放行开始推进',
        action_type: 'RESUME',
        from_stage: 0,
        to_stage: 0,
        created_at: '2026-12-24T00:50:00Z',
        updated_at: '2026-12-24T00:50:00Z',
      }],
      events_total: 1,
    });
    setTeamTasks(1, [onHoldTask]);
    performTaskActionMock.mockResolvedValue(resumedTask);

    const wrapper = await mountModal(onHoldTask, [], folders);
    expect(wrapper.find('[data-testid="task-action-resume"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="task-action-hold"]').exists()).toBe(false);

    await wrapper.find('[data-testid="task-action-resume"]').trigger('click');
    expect(wrapper.find('[data-testid="task-action-modal"]').exists()).toBe(true);

    await wrapper.find('[data-testid="task-action-note-input"]').setValue('  人工放行开始推进  ');
    await wrapper.find('[data-testid="task-action-modal"] form').trigger('submit');
    await flushPromises();

    expect(performTaskActionMock).toHaveBeenCalledWith(155, 'resume', '人工放行开始推进', []);
    expect(wrapper.find('.task-detail-modal__badge[data-status]').attributes('data-status')).toBe('TODO');
    expect(getTeamTasks(1)[0].status).toBe('TODO');
  });

  it('系统自动认领（CLAIM）事件展示对应节点认领人的名字和头像，而不是「系统」', async () => {
    const task = baseTask({
      assignee_id: 2,
      stages: [
        {
          stage_index: 0,
          node_type: 'EXECUTION',
          name: '执行',
          owner_id: 2,
          owner_name: '开发',
          stage_status: 'ACTIVE',
        },
      ],
    });
    const claimEvent: AgentTaskEvent = {
      id: 201,
      task_id: 155,
      actor_id: -2,
      from_status: 'TODO',
      to_status: 'IN_PROGRESS',
      content: '执行人认领，系统自动置位',
      action_type: 'CLAIM',
      from_stage: 0,
      to_stage: 0,
      created_at: '2026-12-24T02:19:29Z',
      updated_at: '2026-12-24T02:19:29Z',
    };

    const wrapper = await mountModal(task, [claimEvent], folders);
    const actorText = wrapper.find('.task-timeline__actor').text();
    expect(actorText).toBe('处理人');
    expect(wrapper.find('.task-timeline__avatar-img').exists()).toBe(true);
  });
});
