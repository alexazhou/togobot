import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentTaskCreateModal from '../AgentTaskCreateModal.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore } from '../../../realtime/runtimeStore';
import type { AgentInfo, AgentTask } from '../../../types';
import type { ResourceItem } from '../../../api/resources';

/**
 * #788：PC 新建任务时带附件。
 *
 * 判据：选了附件 → `createTask` 的 payload 带 `resource_ids`（与所选顺序一致）；
 * 没选附件 → payload 里**不出现** `resource_ids` 键（请求体与改前一致）；
 * 重开弹窗时上一次的已选附件被清掉（不串单）。
 */

const { createTaskMock, listResourcesMock, uploadResourceMock, fetchResourceContentMock } = vi.hoisted(() => ({
  createTaskMock: vi.fn(),
  listResourcesMock: vi.fn(),
  uploadResourceMock: vi.fn(),
  fetchResourceContentMock: vi.fn(),
}));

vi.mock('../../../api/resources', () => ({
  listResources: listResourcesMock,
  uploadResource: uploadResourceMock,
  fetchResourceContent: fetchResourceContentMock,
}));

vi.mock('../../../api', () => ({
  createTask: createTaskMock,
}));

vi.mock('../../../realtime/runtimeActions', () => ({
  loadRoleTemplates: () => Promise.resolve([]),
}));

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

async function mountModal() {
  const wrapper = mount(AgentTaskCreateModal, {
    props: { open: true, teamId: 2, agents: AGENTS, folders: [] },
    global: { plugins: [i18n], stubs: { teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

/** 选第 1 步负责人：CustomSelect 直接发 update:modelValue。 */
async function pickOwner(wrapper: Awaited<ReturnType<typeof mountModal>>): Promise<void> {
  const ownerSelect = wrapper.findComponent('[data-testid="task-create-stage-owner-0"]');
  expect(ownerSelect.exists()).toBe(true);
  (ownerSelect as unknown as { vm: { $emit: (event: string, value: string) => void } }).vm
    .$emit('update:modelValue', '7');
  await flushPromises();
}

beforeEach(() => {
  createTaskMock.mockReset();
  listResourcesMock.mockReset();
  listResourcesMock.mockResolvedValue({ items: [resource(42)], total: 1, hasMore: false });
  uploadResourceMock.mockReset();
  fetchResourceContentMock.mockReset();
  clearRuntimeStore();
});

describe('AgentTaskCreateModal · 带附件创建（#788）', () => {
  it('选了附件后提交：payload 里带 resource_ids；重开弹窗后已选附件清空', async () => {
    createTaskMock.mockResolvedValue({
      id: 901, team_id: 2, status: 'TODO', title: '带附件的任务',
    } as AgentTask);

    const wrapper = await mountModal();
    await wrapper.find('[data-testid="task-create-title"]').setValue('带附件的任务');
    await pickOwner(wrapper);

    await wrapper.find('[data-testid="task-create-attachment-pick"]').trigger('click');
    await flushPromises();
    expect(listResourcesMock).toHaveBeenCalledTimes(1);
    await wrapper.find('[data-testid="task-create-attachment-resource"]').trigger('click');
    await wrapper.find('[data-testid="task-create-attachment-confirm"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-testid="task-create-attachment-item"]')).toHaveLength(1);

    expect(wrapper.find('[data-testid="task-create-submit"]').attributes('disabled')).toBeUndefined();
    await wrapper.find('[data-testid="task-create-modal"] form').trigger('submit');
    await flushPromises();

    expect(createTaskMock).toHaveBeenCalledTimes(1);
    expect(createTaskMock.mock.calls[0][1].resource_ids).toEqual([42]);

    // 关掉再打开：上一单的附件不能留在表单里
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(wrapper.findAll('[data-testid="task-create-attachment-item"]')).toHaveLength(0);
  });

  it('没选附件时 payload 里不出现 resource_ids 键（请求体与改前一致）', async () => {
    createTaskMock.mockResolvedValue({ id: 902, team_id: 2, status: 'TODO', title: '不带附件' } as AgentTask);

    const wrapper = await mountModal();
    await wrapper.find('[data-testid="task-create-title"]').setValue('不带附件');
    await pickOwner(wrapper);
    await wrapper.find('[data-testid="task-create-modal"] form').trigger('submit');
    await flushPromises();

    expect(createTaskMock).toHaveBeenCalledTimes(1);
    expect('resource_ids' in createTaskMock.mock.calls[0][1]).toBe(false);
  });
});
