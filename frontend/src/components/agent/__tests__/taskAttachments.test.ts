import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import TaskAttachmentList from '../TaskAttachmentList.vue';
import TaskAttachmentPicker from '../TaskAttachmentPicker.vue';
import AgentTaskEventTimeline from '../AgentTaskEventTimeline.vue';
import AgentTaskDetailModal from '../AgentTaskDetailModal.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore } from '../../../realtime/runtimeStore';
import { useTaskAttachments } from '../../../composables/useTaskAttachments';
import type { ResourceItem } from '../../../api/resources';
import type { AgentInfo, AgentTask, AgentTaskEvent, TaskAttachment } from '../../../types';

/**
 * #788：任务 / 事件附件（PC）。
 *
 * 判据只咬**用户可见 / 接口被怎么调**：
 *  - 附件展示：正常项给「预览 + 下载」；`missing: true`（资源已删）只显示 `#id` + 「资源已删除」，
 *    不给下载按钮（点了只会拿到空文件），但**这一条不隐藏**；
 *  - 选择器：从团队已有资源里挑 → 写进状态机 → 提交时带上 `resource_ids`；超上限要给可读提示；
 *  - 纯附件评论（正文留空）必须能提交，且调 `commentTask(id, '', [resource_id])`；
 *  - 时间线：事件附件挂在正文下面，正文为空时附件照样渲染（纯附件评论可见）。
 */

const {
  listResourcesMock,
  uploadResourceMock,
  fetchResourceContentMock,
  getTaskDetailMock,
  getTaskEventsPageMock,
  getAgentsByTeamIdMock,
  getTeamTaskFoldersMock,
  moveTaskToFolderMock,
  commentTaskMock,
  performTaskActionMock,
} = vi.hoisted(() => ({
  listResourcesMock: vi.fn(),
  uploadResourceMock: vi.fn(),
  fetchResourceContentMock: vi.fn(),
  getTaskDetailMock: vi.fn(),
  getTaskEventsPageMock: vi.fn(),
  getAgentsByTeamIdMock: vi.fn(),
  getTeamTaskFoldersMock: vi.fn(),
  moveTaskToFolderMock: vi.fn(),
  commentTaskMock: vi.fn(),
  performTaskActionMock: vi.fn(),
}));

vi.mock('../../../api/resources', () => ({
  listResources: listResourcesMock,
  uploadResource: uploadResourceMock,
  fetchResourceContent: fetchResourceContentMock,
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

function resource(id: number, overrides: Partial<ResourceItem> = {}): ResourceItem {
  return {
    id,
    team_id: 1,
    creator_id: 7,
    resource_path: `/.system/task/20261230/spec-${id}.pdf`,
    mime_type: 'application/pdf',
    size_bytes: 2048,
    sha256: '',
    description: '',
    created_at: '2026-12-30T01:00:00Z',
    updated_at: '2026-12-30T01:00:00Z',
    ...overrides,
  };
}

function attachment(id: number, overrides: Partial<TaskAttachment> = {}): TaskAttachment {
  return {
    resource_id: id,
    filename: `spec-${id}.pdf`,
    resource_path: `/.system/task/20261230/spec-${id}.pdf`,
    mime_type: 'application/pdf',
    size_bytes: 2048,
    ...overrides,
  };
}

function missingAttachment(id: number): TaskAttachment {
  return {
    resource_id: id,
    filename: '',
    resource_path: '',
    mime_type: '',
    size_bytes: 0,
    missing: true,
  };
}

function agent(id: number, name: string): AgentInfo {
  return { id, name, i18n: {}, model: '', status: 'idle' } as AgentInfo;
}
const TEAM_AGENTS: AgentInfo[] = [agent(1, '创建人'), agent(2, '处理人')];

function baseTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 155,
    team_id: 1,
    title: '测试任务',
    description: '',
    assignee_id: 2,
    creator_id: 1,
    reviewer_id: null,
    status: 'IN_PROGRESS',
    priority: 'HIGH',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-30 01:36:02',
    updated_at: '2026-12-30 01:36:02',
    depends_on_details: [],
    ...overrides,
  };
}

function eventOf(overrides: Partial<AgentTaskEvent> & Pick<AgentTaskEvent, 'id'>): AgentTaskEvent {
  return {
    task_id: 155,
    actor_id: 1,
    from_status: null,
    to_status: null,
    content: '',
    created_at: '2026-12-30T01:00:00Z',
    updated_at: '2026-12-30T01:00:00Z',
    ...overrides,
  } as AgentTaskEvent;
}

beforeEach(() => {
  clearRuntimeStore();
  listResourcesMock.mockReset();
  listResourcesMock.mockResolvedValue({ items: [resource(42)], total: 1, hasMore: false });
  uploadResourceMock.mockReset();
  fetchResourceContentMock.mockReset();
  getTaskDetailMock.mockReset();
  getTaskEventsPageMock.mockReset();
  getAgentsByTeamIdMock.mockReset();
  getTeamTaskFoldersMock.mockReset();
  moveTaskToFolderMock.mockReset();
  commentTaskMock.mockReset();
  performTaskActionMock.mockReset();
});

describe('TaskAttachmentList（PC 展示）', () => {
  it('正常项显示文件名 / 体积 / 下载，没有附件时整块不渲染', async () => {
    const empty = mount(TaskAttachmentList, {
      props: { attachments: [], teamId: 1 },
      global: { plugins: [i18n] },
    });
    expect(empty.find('[data-testid="task-attachments"]').exists()).toBe(false);

    const wrapper = mount(TaskAttachmentList, {
      props: { attachments: [attachment(42)], teamId: 1 },
      global: { plugins: [i18n] },
    });
    await nextTick();
    expect(wrapper.find('[data-testid="task-attachment-item"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="task-attachment-name"]').text()).toBe('spec-42.pdf');
    expect(wrapper.text()).toContain('2.0 KB');
    expect(wrapper.find('[data-testid="task-attachment-download"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="task-attachment-missing"]').exists()).toBe(false);
  });

  it('missing 项（资源已删）保留该行、显示「资源已删除」，且不给下载按钮', async () => {
    const wrapper = mount(TaskAttachmentList, {
      props: { attachments: [missingAttachment(9), attachment(42)], teamId: 1 },
      global: { plugins: [i18n] },
    });
    await nextTick();

    const items = wrapper.findAll('[data-testid="task-attachment-item"]');
    expect(items).toHaveLength(2);
    expect(items[0].text()).toContain('#9');
    expect(items[0].find('[data-testid="task-attachment-missing"]').exists()).toBe(true);
    expect(items[0].find('[data-testid="task-attachment-download"]').exists()).toBe(false);
    // 只有未删的那条有下载按钮
    expect(wrapper.findAll('[data-testid="task-attachment-download"]')).toHaveLength(1);
  });
});

describe('TaskAttachmentPicker（PC 选择器）', () => {
  async function mountPicker() {
    const model = reactive(useTaskAttachments());
    const wrapper = mount(TaskAttachmentPicker, {
      props: { model, teamId: 1, testId: 'tp' },
      global: { plugins: [i18n], stubs: { teleport: true } },
    });
    await flushPromises();
    return { wrapper, model };
  }

  it('从团队已有资源里挑一个：确定后进已选列表，resourceIds 跟着变', async () => {
    const { wrapper, model } = await mountPicker();

    await wrapper.find('[data-testid="tp-pick"]').trigger('click');
    await flushPromises();
    expect(listResourcesMock).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="tp-modal"]').exists()).toBe(true);

    await wrapper.find('[data-testid="tp-resource"]').trigger('click');
    await wrapper.find('[data-testid="tp-confirm"]').trigger('click');
    await flushPromises();

    expect(model.items).toHaveLength(1);
    expect(model.items.map((item: TaskAttachment) => item.resource_id)).toEqual([42]);
    expect(wrapper.findAll('[data-testid="tp-item"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="tp-modal"]').exists()).toBe(false);
  });

  it('点 × 摘掉已选附件', async () => {
    const { wrapper, model } = await mountPicker();

    await wrapper.find('[data-testid="tp-pick"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="tp-resource"]').trigger('click');
    await wrapper.find('[data-testid="tp-confirm"]').trigger('click');
    await flushPromises();
    expect(model.items).toHaveLength(1);

    await wrapper.find('[data-testid="tp-remove"]').trigger('click');
    expect(model.items).toHaveLength(0);
    expect(wrapper.findAll('[data-testid="tp-item"]')).toHaveLength(0);
  });

  it('资源列表加载失败给出可读提示（不是裸错误码）', async () => {
    listResourcesMock.mockRejectedValue(new Error('boom'));
    const { wrapper } = await mountPicker();

    await wrapper.find('[data-testid="tp-pick"]').trigger('click');
    await flushPromises();
    const modal = wrapper.find('[data-testid="tp-modal"]');
    expect(modal.exists()).toBe(true);
    // 给的是可读文案，不是裸错误码
    expect(modal.text()).toContain('加载团队资源失败');
    expect(modal.text()).not.toContain('boom');
  });

  it('已选满 10 个时再选：给出「最多 10 个」提示且不再增加', async () => {
    const model = reactive(useTaskAttachments());
    model.addExisting(Array.from({ length: 10 }, (_, i) => resource(i + 1)));
    const wrapper = mount(TaskAttachmentPicker, {
      props: { model, teamId: 1, testId: 'tp' },
      global: { plugins: [i18n], stubs: { teleport: true } },
    });
    await flushPromises();

    await wrapper.find('[data-testid="tp-pick"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="tp-resource"]').trigger('click');
    await wrapper.find('[data-testid="tp-confirm"]').trigger('click');
    await flushPromises();

    expect(model.items).toHaveLength(10);
    const error = wrapper.find('[data-testid="tp-error"]');
    expect(error.exists()).toBe(true);
    expect(error.text()).toContain('10');
  });
});

describe('AgentTaskEventTimeline（事件附件）', () => {
  async function mountTimeline(events: AgentTaskEvent[], teamId: number | null = 1) {
    const wrapper = mount(AgentTaskEventTimeline, {
      props: {
        events,
        total: events.length,
        actorLabel: (id: number) => `Agent#${id}`,
        teamId,
      },
      global: { plugins: [i18n] },
    });
    await flushPromises();
    return wrapper;
  }

  it('事件附件挂在正文下方渲染', async () => {
    const wrapper = await mountTimeline([
      eventOf({ id: 1, content: '补了份规格', attachments: [attachment(42)] }),
    ]);

    const item = wrapper.find('.task-timeline__item');
    expect(item.text()).toContain('补了份规格');
    expect(item.find('[data-testid="task-attachments"]').exists()).toBe(true);
    expect(item.find('[data-testid="task-attachment-name"]').text()).toBe('spec-42.pdf');
  });

  it('正文为空的事件（纯附件评论）附件照样渲染', async () => {
    const wrapper = await mountTimeline([
      eventOf({ id: 2, content: '', attachments: [attachment(42)] }),
    ]);

    const item = wrapper.find('.task-timeline__item');
    expect(item.find('[data-testid="task-attachment-item"]').exists()).toBe(true);
  });

  it('没有附件的事件不渲染附件区', async () => {
    const wrapper = await mountTimeline([eventOf({ id: 3, content: '普通评论' })]);
    expect(wrapper.find('[data-testid="task-attachments"]').exists()).toBe(false);
  });
});

describe('AgentTaskDetailModal（任务附件 + 评论 / 动作带附件）', () => {
  async function mountModal(task: AgentTask, events: AgentTaskEvent[] = []) {
    getTaskDetailMock.mockResolvedValue(task);
    getTaskEventsPageMock.mockResolvedValue({ events, total: events.length });
    getAgentsByTeamIdMock.mockResolvedValue(TEAM_AGENTS);
    getTeamTaskFoldersMock.mockResolvedValue([]);

    const wrapper = mount(AgentTaskDetailModal, {
      props: { taskId: task.id },
      global: { plugins: [i18n], stubs: { teleport: true } },
    });
    await flushPromises();
    return wrapper;
  }

  it('任务自身附件在详情里渲染（含 missing 降级）', async () => {
    const wrapper = await mountModal(baseTask({
      attachments: [attachment(42), missingAttachment(9)],
      resource_ids: [42, 9],
    }));

    const area = wrapper.find('[data-testid="task-detail-attachments"]');
    expect(area.exists()).toBe(true);
    expect(area.findAll('[data-testid="task-attachment-item"]')).toHaveLength(2);
    expect(area.text()).toContain('spec-42.pdf');
    expect(area.text()).toContain('资源已删除');
  });

  it('纯附件评论（正文留空）可以提交，调 commentTask(id, "", [resource_id])，提交后清空已选', async () => {
    commentTaskMock.mockResolvedValue({
      id: 999,
      task_id: 155,
      actor_id: -1,
      from_status: null,
      to_status: null,
      content: '',
      action_type: null,
      from_stage: null,
      to_stage: null,
      created_at: '2026-12-30T02:00:00Z',
      updated_at: '2026-12-30T02:00:00Z',
      resource_ids: [42],
      attachments: [attachment(42)],
    } satisfies AgentTaskEvent);

    const wrapper = await mountModal(baseTask());

    // 正文留空时提交按钮本来不可用；选了附件之后必须放行
    const submitButton = wrapper.find('[data-testid="task-comment-submit"]');
    expect(submitButton.exists()).toBe(true);
    expect(submitButton.attributes('disabled')).toBeDefined();

    await wrapper.find('[data-testid="task-comment-attachment-pick"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="task-comment-attachment-resource"]').trigger('click');
    await wrapper.find('[data-testid="task-comment-attachment-confirm"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="task-comment-submit"]').attributes('disabled')).toBeUndefined();
    await wrapper.find('[data-testid="task-comment-form"]').trigger('submit');
    await flushPromises();

    expect(commentTaskMock).toHaveBeenCalledWith(155, '', [42]);
    // 提交成功后已选附件清空
    await flushPromises();
    expect(wrapper.findAll('[data-testid="task-comment-attachment-item"]')).toHaveLength(0);
  });

  it('动作弹窗（暂停）里选的附件随备注一起提交：performTaskAction(id, "hold", note, [resource_id])', async () => {
    performTaskActionMock.mockResolvedValue(baseTask({ status: 'ON_HOLD' }));

    const wrapper = await mountModal(baseTask());
    await wrapper.find('[data-testid="task-action-hold"]').trigger('click');
    expect(wrapper.find('[data-testid="task-action-modal"]').exists()).toBe(true);

    await wrapper.find('[data-testid="task-action-attachment-pick"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="task-action-attachment-resource"]').trigger('click');
    await wrapper.find('[data-testid="task-action-attachment-confirm"]').trigger('click');
    await flushPromises();

    const noteInput = wrapper.find('[data-testid="task-action-note-input"]');
    if (noteInput.exists()) {
      await noteInput.setValue('补个附件');
    }
    await wrapper.find('[data-testid="task-action-modal"] form').trigger('submit');
    await flushPromises();

    expect(performTaskActionMock).toHaveBeenCalledWith(155, 'hold', '补个附件', [42]);
  });

  it('时间线里带附件的事件在详情右栏可见（正文为空也渲染附件）', async () => {
    const wrapper = await mountModal(baseTask(), [
      eventOf({ id: 5, content: '', attachments: [attachment(42)], resource_ids: [42] }),
    ]);

    const right = wrapper.find('.task-detail-modal__right');
    expect(right.find('[data-testid="task-attachment-item"]').exists()).toBe(true);
    expect(right.text()).toContain('spec-42.pdf');
  });
});
