import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { clearRuntimeStore } from '../../realtime/runtimeStore';
import type { AgentInfo, AgentTask } from '../../types';
import type { ResourceItem } from '../../api/resources';

/**
 * #788：新建任务时带附件（手机端 + PC）。
 *
 * 判据：选了附件 → 提交 payload 里带 `resource_ids`（与所选顺序一致）；
 * 没选附件 → payload 里**不出现** `resource_ids` 键（不给后端塞空数组，保持旧形状）。
 */

const { createTaskMock, listResourcesMock, uploadResourceMock, fetchResourceContentMock } = vi.hoisted(() => ({
  createTaskMock: vi.fn(),
  listResourcesMock: vi.fn(),
  uploadResourceMock: vi.fn(),
  fetchResourceContentMock: vi.fn(),
}));

vi.mock('../../api/resources', () => ({
  listResources: listResourcesMock,
  uploadResource: uploadResourceMock,
  fetchResourceContent: fetchResourceContentMock,
}));

vi.mock('../../api', () => ({
  createTask: (...args: unknown[]) => createTaskMock(...args),
}));

vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: vi.fn().mockResolvedValue([]),
  moveTaskToFolder: () => Promise.resolve(null),
}));

vi.mock('../../realtime/runtimeActions', () => ({
  loadRoleTemplates: () => Promise.resolve([]),
}));

vi.mock('../../realtime/selectors', async () => {
  const { ref } = await import('vue');
  const roleTemplates = ref([]);
  return { useRoleTemplates: () => roleTemplates };
});

// eslint-disable-next-line import/first
const MobileTaskCreatePage = (await import('../components/tasks/MobileTaskCreatePage.vue')).default;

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

const AGENTS: AgentInfo[] = [
  { id: 7, name: 'alice', status: 'idle', i18n: {} } as unknown as AgentInfo,
];

async function mountPage() {
  const wrapper = mount(MobileTaskCreatePage, {
    props: { teamId: 2, agents: AGENTS, tasks: [] },
    global: { plugins: [makeI18n()] },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  createTaskMock.mockReset();
  listResourcesMock.mockReset();
  listResourcesMock.mockResolvedValue({ items: [resource(42)], total: 1, hasMore: false });
  uploadResourceMock.mockReset();
  fetchResourceContentMock.mockReset();
  clearRuntimeStore();
});

describe('MobileTaskCreatePage · 带附件创建（#788）', () => {
  it('选了附件后提交：payload 里带 resource_ids（按所选顺序）', async () => {
    createTaskMock.mockResolvedValue({
      id: 901, team_id: 2, status: 'TODO', title: '带附件的任务',
      description: '', assignee_id: 7, creator_id: 7, reviewer_id: null,
      priority: 'NORMAL', parent_id: null, folder_id: null, depends_on: [], room_id: null,
      depends_on_details: [],
      created_at: '2026-12-30T10:00:00', updated_at: '2026-12-30T10:00:00',
    } as AgentTask);

    const wrapper = await mountPage();
    await wrapper.get('[data-test="mx-task-create-title"]').setValue('带附件的任务');

    // 打开「选已有资源」→ 勾选 → 确定
    await wrapper.get('[data-testid="mx-task-create-attachment-pick"]').trigger('click');
    await flushPromises();
    expect(listResourcesMock).toHaveBeenCalledTimes(1);
    await wrapper.get('[data-testid="mx-task-create-attachment-resource"]').trigger('click');
    await wrapper.get('[data-testid="mx-task-create-attachment-confirm"]').trigger('click');
    await flushPromises();

    expect(wrapper.findAll('[data-testid="mx-task-create-attachment-item"]')).toHaveLength(1);

    await wrapper.get('[data-test="mx-task-create-submit"]').trigger('click');
    await flushPromises();

    expect(createTaskMock).toHaveBeenCalledTimes(1);
    expect(createTaskMock.mock.calls[0][1].resource_ids).toEqual([42]);
  });

  it('没选附件时 payload 里不出现 resource_ids 键（保持旧形状）', async () => {
    createTaskMock.mockResolvedValue({ id: 902, team_id: 2, status: 'TODO', title: '不带附件' } as AgentTask);

    const wrapper = await mountPage();
    await wrapper.get('[data-test="mx-task-create-title"]').setValue('不带附件');
    await wrapper.get('[data-test="mx-task-create-submit"]').trigger('click');
    await flushPromises();

    expect(createTaskMock).toHaveBeenCalledTimes(1);
    expect('resource_ids' in createTaskMock.mock.calls[0][1]).toBe(false);
  });
});
