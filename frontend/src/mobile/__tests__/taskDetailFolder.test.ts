import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { clearRuntimeStore, setTeamTaskFolders } from '../../realtime/runtimeStore';
import type { AgentTask, TaskFolder } from '../../types';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';

/**
 * #570：手机端任务详情里的「所属目录」（显示 + 编辑）。
 *
 * 判据只咬用户看得见的东西：目录文案、能不能改、改完 emit 出来的任务快照、失败提示。
 */

const getTeamTaskFoldersMock = vi.fn();
const moveTaskToFolderMock = vi.fn();

vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: (...args: unknown[]) => getTeamTaskFoldersMock(...args),
  moveTaskToFolder: (...args: unknown[]) => moveTaskToFolderMock(...args),
}));

// #613：详情面板还会拉事件时间线首屏（`getTaskEventsPage`）——本文件只看目录，给个空页即可。
vi.mock('../../api', () => ({
  getTaskEventsPage: () => Promise.resolve({ events: [], total: 0 }),
}));

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

const FOLDERS: TaskFolder[] = [
  { id: 1, team_id: 2, name: 'v0.8 迭代', parent_id: null, created_at: null, updated_at: null },
  { id: 2, team_id: 2, name: '前端优化', parent_id: 1, created_at: null, updated_at: null },
  { id: 3, team_id: 2, name: '后端重构', parent_id: 1, created_at: null, updated_at: null },
];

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
    folder_id: 2,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-06T10:00:00',
    updated_at: '2026-12-06T10:00:00',
    depends_on_details: [],
    ...overrides,
  } as AgentTask;
}

async function mountPanel(task: AgentTask | null, folders: TaskFolder[] = FOLDERS) {
  getTeamTaskFoldersMock.mockResolvedValue(folders);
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

describe('手机端任务详情 · 所属目录（#570）', () => {
  beforeEach(() => {
    clearRuntimeStore();
    getTeamTaskFoldersMock.mockReset();
    moveTaskToFolderMock.mockReset();
  });

  it('显示当前所属目录（目录名），目录列表按 task.team_id 取', async () => {
    const wrapper = await mountPanel(makeTask({ folder_id: 2 }));
    expect(getTeamTaskFoldersMock).toHaveBeenCalledWith(2);
    expect(wrapper.find('[data-testid="mx-task-folder-current"]').text()).toBe('前端优化');
    expect(wrapper.find('[data-testid="mx-task-folder-select"]').exists()).toBe(true);
  });

  it('未归类（folder_id 为 null）时显示根标签「根目录」，与桌面同一文案', async () => {
    const wrapper = await mountPanel(makeTask({ folder_id: null }));
    expect(wrapper.find('[data-testid="mx-task-folder-current"]').text()).toBe('根目录');
  });

  it('该团队没有目录时不渲染目录行（不留空入口）', async () => {
    const wrapper = await mountPanel(makeTask(), []);
    expect(wrapper.find('[data-testid="mx-task-folder-select"]').exists()).toBe(false);
  });

  it('点所属目录行进入目录子页 → 点选目录弹出确认 → 确认后调 moveTaskToFolder 并 emit 新任务快照', async () => {
    const task = makeTask({ folder_id: 2 });
    moveTaskToFolderMock.mockResolvedValue({ ...task, folder_id: 3 });

    const wrapper = await mountPanel(task);
    await wrapper.find('[data-testid="mx-task-folder-select"]').trigger('click');
    expect(wrapper.find('[data-testid="mx-task-folder-picker"]').exists()).toBe(true);
    await wrapper.find('[data-testid="move-target-3"]').trigger('click');
    expect(moveTaskToFolderMock).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="mx-task-folder-confirm"]').exists()).toBe(true);

    await wrapper.find('[data-testid="move-confirm-ok"]').trigger('click');
    await flushPromises();

    expect(moveTaskToFolderMock).toHaveBeenCalledWith(155, 3);
    const emitted = wrapper.emitted('task-updated');
    expect(emitted).toBeTruthy();
    expect((emitted![0][0] as AgentTask).folder_id).toBe(3);
  });

  it('选「根级」确认 ⇒ moveTaskToFolder(taskId, null)', async () => {
    const task = makeTask({ folder_id: 2 });
    moveTaskToFolderMock.mockResolvedValue({ ...task, folder_id: null });

    const wrapper = await mountPanel(task);
    await wrapper.find('[data-testid="mx-task-folder-select"]').trigger('click');
    await wrapper.find('[data-testid="move-target-root"]').trigger('click');
    await wrapper.find('[data-testid="move-confirm-ok"]').trigger('click');
    await flushPromises();

    expect(moveTaskToFolderMock).toHaveBeenCalledWith(155, null);
    expect((wrapper.emitted('task-updated')![0][0] as AgentTask).folder_id).toBeNull();
  });

  it('改目录失败给出可读提示（不贴裸错误码），且不 emit 更新', async () => {
    moveTaskToFolderMock.mockRejectedValue(new Error('Request failed: 400 task_not_found'));

    const wrapper = await mountPanel(makeTask({ folder_id: 2 }));
    await wrapper.find('[data-testid="mx-task-folder-select"]').trigger('click');
    await wrapper.find('[data-testid="move-target-3"]').trigger('click');
    await wrapper.find('[data-testid="move-confirm-ok"]').trigger('click');
    await flushPromises();

    const error = wrapper.find('[data-testid="mx-task-folder-error"]');
    expect(error.exists()).toBe(true);
    expect(error.text()).toContain('任务已不存在');
    expect(error.text()).not.toContain('task_not_found');
    expect(wrapper.emitted('task-updated')).toBeUndefined();
  });

  it('目录已在 store 缓存里时不再打接口（同一份数据源，不重复请求）', async () => {
    setTeamTaskFolders(2, FOLDERS);
    const wrapper = await mountPanel(makeTask({ folder_id: 2 }));
    expect(getTeamTaskFoldersMock).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="mx-task-folder-current"]').text()).toBe('前端优化');
  });
});
