import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { clearRuntimeStore } from '../../realtime/runtimeStore';
import type { AgentTask, AgentTaskEvent, TaskAttachment } from '../../types';
import type { ResourceItem } from '../../api/resources';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';

/**
 * #788：手机端任务 / 事件附件（与 PC 同一套口径）。
 *
 * 判据：
 *  - 任务附件与事件附件都能渲染；`missing: true`（资源已删）保留该行、显示「资源已删除」、不给下载；
 *  - 事件行显示附件计数，点开事件详情能看到附件；
 *  - 纯附件评论（正文留空）可提交，调 `commentTask(id, '', [resource_id])`；
 *  - 动作弹窗（暂停）里选的附件随备注一起提交。
 */

const {
  listResourcesMock,
  uploadResourceMock,
  fetchResourceContentMock,
  getTaskEventsPageMock,
  commentTaskMock,
  performTaskActionMock,
} = vi.hoisted(() => ({
  listResourcesMock: vi.fn(),
  uploadResourceMock: vi.fn(),
  fetchResourceContentMock: vi.fn(),
  getTaskEventsPageMock: vi.fn(),
  commentTaskMock: vi.fn(),
  performTaskActionMock: vi.fn(),
}));

vi.mock('../../api/resources', () => ({
  listResources: listResourcesMock,
  uploadResource: uploadResourceMock,
  fetchResourceContent: fetchResourceContentMock,
}));

vi.mock('../../api', () => ({
  getTaskEventsPage: (...args: unknown[]) => getTaskEventsPageMock(...args),
  commentTask: (...args: unknown[]) => commentTaskMock(...args),
  performTaskAction: (...args: unknown[]) => performTaskActionMock(...args),
}));

vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: vi.fn().mockResolvedValue([]),
  moveTaskToFolder: vi.fn(),
}));

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

function resource(id: number): ResourceItem {
  return {
    id,
    team_id: 2,
    creator_id: 7,
    resource_path: `/.system/task/20261230/spec-${id}.pdf`,
    mime_type: 'application/pdf',
    size_bytes: 2048,
    sha256: '',
    description: '',
    created_at: '2026-12-30T01:00:00Z',
    updated_at: '2026-12-30T01:00:00Z',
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

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 155,
    team_id: 2,
    title: '测试任务',
    description: '',
    assignee_id: 7,
    creator_id: 7,
    reviewer_id: null,
    status: 'IN_PROGRESS',
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-30T10:00:00',
    updated_at: '2026-12-30T10:00:00',
    depends_on_details: [],
    ...overrides,
  } as AgentTask;
}

function makeEvent(overrides: Partial<AgentTaskEvent> = {}): AgentTaskEvent {
  return {
    id: 1,
    task_id: 155,
    actor_id: 7,
    from_status: null,
    to_status: null,
    content: '有一条初始事件',
    created_at: '2026-12-30T03:00:00',
    updated_at: '2026-12-30T03:00:00',
    ...overrides,
  };
}

async function mountPanel(task: AgentTask = makeTask()) {
  const wrapper = mount(MobileTaskDetailPanel, {
    props: {
      task,
      loading: false,
      errorText: '',
      nameById: new Map([[7, 'alice']]),
    },
    global: { plugins: [makeI18n()], stubs: { teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  clearRuntimeStore();
  listResourcesMock.mockReset();
  listResourcesMock.mockResolvedValue({ items: [resource(42)], total: 1, hasMore: false });
  uploadResourceMock.mockReset();
  fetchResourceContentMock.mockReset();
  getTaskEventsPageMock.mockReset();
  getTaskEventsPageMock.mockResolvedValue({ events: [makeEvent()], total: 1 });
  commentTaskMock.mockReset();
  performTaskActionMock.mockReset();
});

describe('手机端任务详情 · 附件（#788）', () => {
  it('任务附件在详情里渲染：正常项有下载入口，missing 项显示「资源已删除」且不给下载', async () => {
    const wrapper = await mountPanel(makeTask({
      attachments: [attachment(42), missingAttachment(9)],
      resource_ids: [42, 9],
    }));

    expect(wrapper.find('[data-testid="mx-task-attachments"]').exists()).toBe(true);
    const items = wrapper.findAll('[data-testid="mx-task-attachment-item"]');
    expect(items).toHaveLength(2);

    expect(items[0].find('[data-testid="mx-task-attachment-name"]').text()).toBe('spec-42.pdf');
    expect(items[0].find('[data-testid="mx-task-attachment-download"]').exists()).toBe(true);

    expect(items[1].find('[data-testid="mx-task-attachment-missing"]').exists()).toBe(true);
    expect(items[1].find('[data-testid="mx-task-attachment-download"]').exists()).toBe(false);
    expect(items[1].text()).toContain('#9');
  });

  it('没有附件时不渲染附件区', async () => {
    const wrapper = await mountPanel(makeTask());
    expect(wrapper.find('[data-testid="mx-task-attachments"]').exists()).toBe(false);
  });

  it('事件行显示附件计数，点开事件详情能看到附件', async () => {
    getTaskEventsPageMock.mockResolvedValue({
      events: [makeEvent({ id: 5, content: '补了份规格', attachments: [attachment(42)], resource_ids: [42] })],
      total: 1,
    });

    const wrapper = await mountPanel();
    const count = wrapper.find('[data-testid="mx-task-event-attachment-count"]');
    expect(count.exists()).toBe(true);
    expect(count.text()).toContain('1');

    // 点开事件详情
    await wrapper.find('[data-testid="mx-task-events"] .mx-event-row').trigger('click');
    await flushPromises();
    const detail = wrapper.find('[data-testid="mx-task-event-detail"]');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('spec-42.pdf');
  });

  it('纯附件评论（正文留空）可提交：commentTask(id, "", [resource_id])', async () => {
    commentTaskMock.mockResolvedValue(makeEvent({
      id: 999,
      content: '',
      resource_ids: [42],
      attachments: [attachment(42)],
    }));

    const wrapper = await mountPanel(makeTask());

    expect(wrapper.find('[data-testid="mx-task-comment-submit"]').attributes('disabled')).toBeDefined();

    await wrapper.find('[data-testid="mx-task-comment-attachment-pick"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="mx-task-comment-attachment-resource"]').trigger('click');
    await wrapper.find('[data-testid="mx-task-comment-attachment-confirm"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="mx-task-comment-submit"]').attributes('disabled')).toBeUndefined();
    await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
    await flushPromises();

    expect(commentTaskMock).toHaveBeenCalledWith(155, '', [42]);
    await flushPromises();
    expect(wrapper.findAll('[data-testid="mx-task-comment-attachment-item"]')).toHaveLength(0);
  });

  it('动作弹窗（暂停）里选的附件随备注一起提交：performTaskAction(id, "hold", note, [resource_id])', async () => {
    performTaskActionMock.mockResolvedValue(makeTask({ status: 'ON_HOLD' }));

    const wrapper = await mountPanel(makeTask());
    await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(true);

    await wrapper.find('[data-testid="mx-task-action-attachment-pick"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="mx-task-action-attachment-resource"]').trigger('click');
    await wrapper.find('[data-testid="mx-task-action-attachment-confirm"]').trigger('click');
    await flushPromises();

    await wrapper.find('[data-testid="mx-task-action-note-input"]').setValue('先暂停等确认');
    await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
    await flushPromises();

    expect(performTaskActionMock).toHaveBeenCalledWith(155, 'hold', '先暂停等确认', [42]);
  });
});
