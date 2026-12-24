import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import i18n from '../../../../i18n';
import { setTeamTaskFolders, setTeamTasks, getTeamTasks as getCachedTasks, getTeamTaskFolders as getCachedFolders } from '../../../../realtime/runtimeStore';
import type { AgentInfo, AgentTask, TaskFolder } from '../../../../types';
import ConsoleTaskBoardView from '../ConsoleTaskBoardView.vue';

/**
 * #558 T8 容器接线测试。
 *
 * 判据边界（写清以免后来人误解覆盖面）：
 * - 这里验的是**容器**：请求哪个接口、拿到结果后 store/选中态怎么变、错误码怎么翻文案；
 * - 纯逻辑（构树/分列/排序/聚合）由 `utils/__tests__/taskBoard.test.ts` 覆盖，本文件不重复；
 * - 真实接口联调不在单测范围（mock 通过不算交付依据）—— 见交付报告里的真机读数。
 */

const TEAM_ID = 7;

vi.mock('../../../../api', () => ({
  getTeamTasksPage: vi.fn(),
}));

vi.mock('../../../../api/taskFolders', () => ({
  getTeamTaskFolders: vi.fn(),
  getTeamTaskFolderCountsBundle: vi.fn(),
  createTeamTaskFolder: vi.fn(),
  modifyTeamTaskFolder: vi.fn(),
  deleteTeamTaskFolder: vi.fn(),
  moveTaskToFolder: vi.fn(),
}));

import { getTeamTasksPage } from '../../../../api';
import {
  createTeamTaskFolder,
  deleteTeamTaskFolder,
  getTeamTaskFolderCountsBundle,
  getTeamTaskFolders,
  modifyTeamTaskFolder,
  moveTaskToFolder,
} from '../../../../api/taskFolders';

const mockedGetTeamTasksPage = vi.mocked(getTeamTasksPage);
const mockedGetFolders = vi.mocked(getTeamTaskFolders);
const mockedCounts = vi.mocked(getTeamTaskFolderCountsBundle);
const mockedCreate = vi.mocked(createTeamTaskFolder);
const mockedModify = vi.mocked(modifyTeamTaskFolder);
const mockedDelete = vi.mocked(deleteTeamTaskFolder);
const mockedMoveTask = vi.mocked(moveTaskToFolder);

/**
 * 夹具层级（与目录侧边栏测试同一套，便于对照）：
 *   1 版本 0.7 (depth 0)
 *   ├─ 2 前端   (depth 1)
 *   │   └─ 4 前端-回归 (depth 2)
 *   └─ 3 后端   (depth 1)
 */
function folder(id: number, name: string, parentId: number | null): TaskFolder {
  return { id, team_id: TEAM_ID, name, parent_id: parentId, created_at: null, updated_at: null };
}

function folders(): TaskFolder[] {
  return [
    folder(1, '版本 0.7', null),
    folder(2, '前端', 1),
    folder(3, '后端', 1),
    folder(4, '前端-回归', 2),
  ];
}

type TaskOverrides = Partial<AgentTask> & Pick<AgentTask, 'id' | 'title'>;

function task(overrides: TaskOverrides): AgentTask {
  return {
    team_id: TEAM_ID,
    description: '',
    assignee_id: 11,
    creator_id: 11,
    reviewer_id: null,
    status: 'TODO',
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-13 10:00:00',
    updated_at: '2026-12-13 10:00:00',
    ...overrides,
  };
}

/** 4 个任务：目录 2/4 各一个、未归类一个、已取消一个（默认不显示已取消列）。 */
function tasks(): AgentTask[] {
  return [
    task({ id: 101, title: '前端登录页', status: 'IN_PROGRESS', folder_id: 2 }),
    task({ id: 102, title: '前端回归用例', status: 'TODO', folder_id: 4 }),
    task({ id: 103, title: '未归类的卡片', status: 'TODO', folder_id: null }),
    task({ id: 104, title: '已取消的卡片', status: 'CANCELLED', folder_id: 2 }),
  ];
}

const AGENTS: AgentInfo[] = [
  {
    id: 11,
    name: 'dev_a',
    i18n: { display_name: { 'zh-CN': '甲', en: 'Jia' } },
  } as unknown as AgentInfo,
];

function countRow(folderId: number, taskCount: number, activeCount: number, cancelledCount = 0) {
  return { folder_id: folderId, task_count: taskCount, active_count: activeCount, cancelled_count: cancelledCount };
}

async function mountView(overrides: Partial<{ active: boolean; refreshToken: number }> = {}) {
  const wrapper = mount(ConsoleTaskBoardView, {
    props: {
      teamId: TEAM_ID,
      active: true,
      agents: AGENTS,
      refreshToken: 0,
      ...overrides,
    },
    global: {
      plugins: [i18n],
      // 详情弹窗有自己的单测（AgentTaskDetailModal.test.ts）；这里只关心容器传进去的 props。
      // ModalDialog 用 Teleport to body：stub 掉之后弹窗内容仍留在 wrapper 里，便于断言。
      stubs: { AgentTaskDetailModal: true, teleport: true },
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  await wrapper.vm.$nextTick();
  return wrapper;
}

function columnCount(wrapper: ReturnType<typeof mount> extends never ? never : any, key: string): string | null {
  const column = wrapper.find(`[data-column="${key}"]`);
  return column.exists() ? column.find('[data-testid="column-count"]').text() : null;
}

function cardIds(wrapper: any): number[] {
  return wrapper.findAll('.task-kanban-card').map((card: any) => Number(card.attributes('data-task-id')));
}

/**
 * #645：用例结束必须卸载组件，且不得留下挂起的 counts 去抖定时器。
 *
 * 组件挂载后 `watch(tasks)` / `watch(folders)` 会排一个 300ms 的 `countsTimer`（见
 * `ConsoleTaskBoardView.vue` 的 `scheduleCountsRefresh`），它只在 `onBeforeUnmount` 里被清。
 * 用例不 `unmount` 时这个真实定时器会活过用例：等它触发时 vitest 早已拆掉 happy-dom 环境
 * （`window` 全局没了），`refreshCounts()` 改 ref → Vue 调度一次 re-render → 模板里的 `t()`
 * → vue-i18n `resolveMessageFormat` 读 `window.performance.now()` →
 * `ReferenceError: window is not defined`（CI Frontend 就是这么红的）。
 * 所以：① `mountView` 记下每个 wrapper，`afterEach` 统一卸载；② 再断言一遍 300ms 去抖
 * 定时器已清空 —— 少了卸载（或组件将来丢了 `onBeforeUnmount` 里的 `clearTimeout`）就红。
 */
const pendingDebounceTimers = new Set<ReturnType<typeof setTimeout>>();
const mountedWrappers: { unmount: () => void }[] = [];
let originalSetTimeout: typeof globalThis.setTimeout;
let originalClearTimeout: typeof globalThis.clearTimeout;

function trackDebounceTimers(): void {
  originalSetTimeout = globalThis.setTimeout;
  originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    let timerId: ReturnType<typeof setTimeout>;
    const wrapped = typeof handler === 'function'
      ? (...callbackArgs: unknown[]) => {
          pendingDebounceTimers.delete(timerId);
          return (handler as (...cbArgs: unknown[]) => unknown)(...callbackArgs);
        }
      : handler;
    timerId = originalSetTimeout(wrapped as TimerHandler, timeout, ...args);
    // 按调用栈只认组件自己排的定时器（`scheduleCountsRefresh` 在 ConsoleTaskBoardView.vue 里）：
    // Vue 内部也有别的定时器（如 devtools 的 3000ms），不能按「所有定时器」算；也不写死
    // 300ms，组件以后改去抖时长时守卫不会退化成恒绿。
    if (typeof handler === 'function' && (new Error().stack ?? '').includes('ConsoleTaskBoardView.vue')) {
      pendingDebounceTimers.add(timerId);
    }
    return timerId;
  }) as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((timerId: ReturnType<typeof setTimeout>) => {
    pendingDebounceTimers.delete(timerId);
    return originalClearTimeout(timerId);
  }) as unknown as typeof globalThis.clearTimeout;
}

afterEach(() => {
  for (const wrapper of mountedWrappers.splice(0)) {
    wrapper.unmount();
  }
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  // 卸载必须把 300ms 去抖定时器清干净：残留 ⇒ teardown 后触发渲染 → vue-i18n window is not defined
  const leakedDebounceTimers = pendingDebounceTimers.size;
  pendingDebounceTimers.clear();
  expect(leakedDebounceTimers).toBe(0);
});

beforeEach(() => {
  trackDebounceTimers();
  vi.clearAllMocks();
  setTeamTasks(TEAM_ID, []);
  setTeamTaskFolders(TEAM_ID, []);
  mockedGetTeamTasksPage.mockResolvedValue({ tasks: tasks(), total: tasks().length });
  mockedGetFolders.mockResolvedValue(folders());
  mockedCounts.mockResolvedValue({
    counts: [countRow(1, 4, 3), countRow(2, 2, 1), countRow(3, 0, 0), countRow(4, 1, 1)],
    unfiledActive: 1,
    unfiledTotal: 1,
    unfiledCancelled: 0,
  });
  mockedCreate.mockResolvedValue(folder(9, '新目录', null));
  mockedModify.mockResolvedValue(folder(2, '前端组', 1));
  mockedDelete.mockResolvedValue({
    deletedFolderIds: [2, 4],
    deletedTaskIds: [101, 104, 102],
    deletedFolderCount: 2,
    deletedTaskCount: 3,
  });
  mockedMoveTask.mockImplementation(async (taskId: number, folderId: number | null) => (
    task({ id: taskId, title: '移过的卡片', folder_id: folderId })
  ));
});

describe('ConsoleTaskBoardView · 首屏与口径', () => {
  it('激活时拉任务/目录/计数三路，任务写入 store 且看板按状态分列', async () => {
    const wrapper = await mountView();

    expect(mockedGetTeamTasksPage).toHaveBeenCalledWith(TEAM_ID, true, 500);
    expect(mockedGetFolders).toHaveBeenCalledWith(TEAM_ID);
    expect(mockedCounts).toHaveBeenCalledWith(TEAM_ID);
    expect(getCachedTasks(TEAM_ID)).toHaveLength(4);
    expect(getCachedFolders(TEAM_ID)).toHaveLength(4);

    // 默认不显示「已取消」列
    expect(wrapper.find('[data-column="cancelled"]').exists()).toBe(false);
    expect(columnCount(wrapper, 'todo')).toBe('2');
    expect(columnCount(wrapper, 'inProgress')).toBe('1');
  });

  it('未激活时不发任何请求', async () => {
    await mountView({ active: false });
    expect(mockedGetTeamTasksPage).not.toHaveBeenCalled();
    expect(mockedGetFolders).not.toHaveBeenCalled();
    expect(mockedCounts).not.toHaveBeenCalled();
  });

  it('目录徽标用服务端 counts（与列头不同源）；「全部任务」= 未归类总数 + 根目录子树总数（服务端口径算术）', async () => {
    const wrapper = await mountView();

    // 服务端说目录 2 子树有 2 个总任务
    expect(wrapper.find('[data-testid="folder-badge-2"]').text()).toBe('2');
    // 根目录只有 1（2/3/4 都是它的后代）⇒ 4 + 未归类 1 = 5，**不是**把 4/2/0/1 全加起来（会重复计数）
    expect(wrapper.find('[data-testid="scope-all-badge"]').text()).toBe('5');
    expect(wrapper.find('[data-testid="scope-unfiled"]').exists()).toBe(false);
    // 服务端口径 ⇒ 不标注降级
    expect(wrapper.find('[data-testid="scope-all-badge"]').attributes('title')).toBeUndefined();
  });

  it('根目录缺 counts 条目不拿"少算的和"充数：退回客户端估算并标注降级', async () => {
    mockedCounts.mockResolvedValue({
      counts: [countRow(2, 2, 1)],
      unfiledActive: 1,
      unfiledTotal: 1,
      unfiledCancelled: 0,
    });
    const wrapper = await mountView();
    const badge = wrapper.find('[data-testid="scope-all-badge"]');
    // 默认不显示已取消：已加载 4 条里排除 1 条 CANCELLED → 3
    expect(badge.text()).toBe('3');
    expect(badge.attributes('title')).toContain('估算');
  });

  it('counts 接口整个不可用（unfiledTotal 为 null）时回落到已加载任务估算并标注降级', async () => {
    mockedCounts.mockResolvedValue({ counts: [], unfiledActive: null, unfiledTotal: null, unfiledCancelled: null });
    const wrapper = await mountView();

    const badge = wrapper.find('[data-testid="scope-all-badge"]');
    expect(badge.text()).toBe('3');
    expect(badge.attributes('title')).toContain('估算');
    expect(wrapper.find('[data-testid="folder-badge-2"]').text()).toBe('—');
  });

  it('左侧目录与顶栏汇总均按服务端总数统计，且随「显示已取消」开关扣除/包含已取消任务', async () => {
    mockedGetTeamTasksPage.mockResolvedValue({ tasks: tasks(), total: 597 });
    mockedCounts.mockResolvedValue({
      counts: [
        countRow(1, 590, 4, 20),
        countRow(2, 2, 1, 1),
        countRow(3, 0, 0, 0),
        countRow(4, 1, 1, 0),
      ],
      unfiledActive: 0,
      unfiledTotal: 7,
      unfiledCancelled: 3,
    });
    const wrapper = await mountView();

    // 未勾选显示已取消：全部任务 = (590 - 20) + (7 - 3) = 574，目录 2 = 2 - 1 = 1
    expect(wrapper.find('[data-testid="scope-all-badge"]').text()).toBe('574');
    expect(wrapper.find('[data-testid="folder-badge-2"]').text()).toBe('1');
    expect(wrapper.find('[data-testid="task-kanban-summary"]').text()).toContain('574');
    expect(wrapper.find('[data-testid="task-kanban-summary"]').text()).toContain('4');

    // 勾选显示已取消：全部任务 = 590 + 7 = 597，目录 2 = 2
    await wrapper.find('[data-testid="task-kanban-show-cancelled"]').setValue(true);
    await flushPromises();
    expect(wrapper.find('[data-testid="scope-all-badge"]').text()).toBe('597');
    expect(wrapper.find('[data-testid="folder-badge-2"]').text()).toBe('2');
    expect(wrapper.find('[data-testid="task-kanban-summary"]').text()).toContain('597');
  });

  it('看板列头数字在无客户端筛选时也使用服务端 status_counts，与左侧目录严格对齐', async () => {
    mockedGetTeamTasksPage.mockResolvedValue({ tasks: tasks(), total: 597 });
    mockedCounts.mockResolvedValue({
      counts: [
        {
          folder_id: 1,
          task_count: 590,
          active_count: 3,
          cancelled_count: 33,
          status_counts: { IN_PROGRESS: 2, WAIT_REVIEW: 1, DONE: 554, CANCELLED: 33 },
        },
        countRow(2, 2, 1, 1),
        countRow(3, 0, 0, 0),
        countRow(4, 1, 1, 0),
      ],
      unfiledActive: 0,
      unfiledTotal: 7,
      unfiledCancelled: 3,
      unfiledStatusCounts: { DONE: 4, CANCELLED: 3 },
    });
    const wrapper = await mountView();

    // 左侧全部任务 = 561，右侧 4 列之和 = 0 + 2 + 1 + 558 = 561
    expect(wrapper.find('[data-testid="scope-all-badge"]').text()).toBe('561');
    expect(columnCount(wrapper, 'todo')).toBe('0');
    expect(columnCount(wrapper, 'inProgress')).toBe('2');
    expect(columnCount(wrapper, 'review')).toBe('1');
    expect(columnCount(wrapper, 'done')).toBe('558');
  });
});

describe('ConsoleTaskBoardView · 目录范围与筛选', () => {
  it('选中父目录时包含其子目录任务，选中子目录时只含该目录', async () => {
    const wrapper = await mountView();

    await wrapper.find('[data-testid="folder-label-2"]').trigger('click');
    await flushPromises();
    expect(cardIds(wrapper).sort()).toEqual([101, 102]);

    await wrapper.find('[data-testid="folder-label-4"]').trigger('click');
    await flushPromises();
    expect(cardIds(wrapper)).toEqual([102]);
  });

  it('打开「显示已取消」才出现第 5 列，且内容正确', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-testid="task-kanban-show-cancelled"]').setValue(true);
    await flushPromises();

    expect(wrapper.find('[data-column="cancelled"]').exists()).toBe(true);
    expect(columnCount(wrapper, 'cancelled')).toBe('1');
  });

  it('关键词筛选后列头数字跟着变（列头 = 已加载且过滤后）', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-testid="task-kanban-search"]').setValue('回归');
    await flushPromises();
    expect(columnCount(wrapper, 'todo')).toBe('1');
    expect(cardIds(wrapper)).toEqual([102]);
  });
});

describe('ConsoleTaskBoardView · 目录 CRUD 与任务归类', () => {
  it('拖到目录：调 moveTaskToFolder 并把返回的任务写回 store', async () => {
    const wrapper = await mountView();
    const row = wrapper.find('[data-folder-id="2"] > .folder-node__row');
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { types: ['text/plain'], getData: () => '103', dropEffect: 'none' },
    });
    row.element.dispatchEvent(dropEvent);
    await flushPromises();

    expect(mockedMoveTask).toHaveBeenCalledWith(103, 2);
    expect(getCachedTasks(TEAM_ID).find((item) => item.id === 103)?.folder_id).toBe(2);
  });

  it('拖到「全部任务」（根目录）：folderId 传 null', async () => {
    const wrapper = await mountView();
    const root = wrapper.find('[data-testid="scope-all"]');
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { types: ['text/plain'], getData: () => '101', dropEffect: 'none' },
    });
    root.element.dispatchEvent(dropEvent);
    await flushPromises();

    expect(mockedMoveTask).toHaveBeenCalledWith(101, null);
  });

  it('新建根级目录：调 createTeamTaskFolder 并把返回目录写入 store', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-testid="folder-create-root"]').trigger('click');
    await wrapper.find('[data-testid="folder-root-input"]').setValue('新目录');
    await wrapper.find('[data-testid="folder-root-submit"]').trigger('click');
    await flushPromises();

    expect(mockedCreate).toHaveBeenCalledWith(TEAM_ID, { name: '新目录', parentId: null });
    expect(getCachedFolders(TEAM_ID).some((item) => item.id === 9)).toBe(true);
  });

  it('重命名：只传 name；移动：显式传 parentId（null = 移根级）', async () => {
    const wrapper = await mountView();

    await wrapper.find('[data-testid="folder-rename-2"]').trigger('click');
    await wrapper.find('[data-testid="folder-rename-input"]').setValue('前端组');
    await wrapper.find('[data-testid="folder-rename-input"]').trigger('keydown.enter');
    await flushPromises();
    expect(mockedModify).toHaveBeenLastCalledWith(TEAM_ID, 2, { name: '前端组' });

    await wrapper.find('[data-testid="folder-move-3"]').trigger('click');
    await wrapper.find('[data-testid="move-target-root"]').trigger('click');
    await wrapper.find('[data-testid="move-confirm"]').trigger('click');
    await flushPromises();
    expect(mockedModify).toHaveBeenLastCalledWith(TEAM_ID, 3, { parentId: null });
  });

  it('删除当前选中的目录：清缓存后回退到父目录，且被删任务从 store 移除', async () => {
    const wrapper = await mountView();

    await wrapper.find('[data-testid="folder-label-2"]').trigger('click');
    await flushPromises();

    await wrapper.find('[data-testid="folder-delete-2"]').trigger('click');
    await wrapper.find('[data-testid="delete-confirm"]').trigger('click');
    await flushPromises();

    expect(mockedDelete).toHaveBeenCalledWith(TEAM_ID, 2);
    // 目录 2/4 被删；回退到 2 的父目录（1），看板只剩目录 1 范围内未删的任务
    expect(getCachedFolders(TEAM_ID).map((item) => item.id)).toEqual([1, 3]);
    expect(getCachedTasks(TEAM_ID).map((item) => item.id)).toEqual([103]);
    expect(wrapper.find('[data-testid="folder-label-1"]').classes()).toContain('is-selected');
  });

  it('删除根级目录时回退到「全部任务」', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-testid="folder-label-1"]').trigger('click');
    await flushPromises();

    mockedDelete.mockResolvedValue({
      deletedFolderIds: [1, 2, 3, 4],
      deletedTaskIds: [],
      deletedFolderCount: 4,
      deletedTaskCount: 0,
    });
    await wrapper.find('[data-testid="folder-delete-1"]').trigger('click');
    await wrapper.find('[data-testid="delete-confirm"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="scope-all"]').classes()).toContain('is-selected');
  });

  it('打开任务后该任务被删，详情弹窗自动关闭（taskId 回到 null）', async () => {
    const wrapper = await mountView();

    await wrapper.find('.task-kanban-card[data-task-id="103"]').trigger('click');
    await flushPromises();
    const modal = wrapper.findComponent({ name: 'AgentTaskDetailModal' });
    expect(modal.props('taskId')).toBe(103);

    // 模拟 WS 删除：store 里少一条（T5 的 runtimeStore 消费 task_folder_changed 后就是这个结果）
    setTeamTasks(TEAM_ID, getCachedTasks(TEAM_ID).filter((item) => item.id !== 103));
    await flushPromises();

    expect(wrapper.findComponent({ name: 'AgentTaskDetailModal' }).props('taskId')).toBeNull();
  });

  it('从任务详情点头像打开 Agent 活动弹窗后关闭，自动回到该任务详情', async () => {
    const wrapper = await mountView();

    await wrapper.find('.task-kanban-card[data-task-id="103"]').trigger('click');
    await flushPromises();
    const modal = wrapper.findComponent({ name: 'AgentTaskDetailModal' });
    expect(modal.props('taskId')).toBe(103);

    modal.vm.$emit('open-agent', 2);
    await flushPromises();

    expect(wrapper.emitted('open-agent')).toEqual([[2]]);
    expect(wrapper.findComponent({ name: 'AgentTaskDetailModal' }).props('taskId')).toBeNull();

    await wrapper.setProps({ agentDialogOpen: true });
    await flushPromises();
    await wrapper.setProps({ agentDialogOpen: false });
    await flushPromises();

    expect(wrapper.findComponent({ name: 'AgentTaskDetailModal' }).props('taskId')).toBe(103);
  });
});

describe('ConsoleTaskBoardView · 错误映射', () => {
  it('folder_name_conflict 翻译成同名提示，而不是裸错误码', async () => {
    mockedCreate.mockRejectedValue(new Error('Request failed: 400 folder_name_conflict'));
    const wrapper = await mountView();

    await wrapper.find('[data-testid="folder-create-root"]').trigger('click');
    await wrapper.find('[data-testid="folder-root-input"]').setValue('重复名');
    await wrapper.find('[data-testid="folder-root-submit"]').trigger('click');
    await flushPromises();

    const banner = wrapper.find('.error-banner');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('同名');
    expect(banner.text()).not.toContain('folder_name_conflict');
  });

  it('认不出的错误退回通用文案（不把裸错误码贴到界面）', async () => {
    mockedMoveTask.mockRejectedValue(new Error('Request failed: 500 internal_boom'));
    const wrapper = await mountView();
    const row = wrapper.find('[data-folder-id="2"] > .folder-node__row');
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { types: ['text/plain'], getData: () => '103', dropEffect: 'none' },
    });
    row.element.dispatchEvent(dropEvent);
    await flushPromises();

    const banner = wrapper.find('.error-banner');
    expect(banner.text()).toContain('任务归类失败');
    expect(banner.text()).not.toContain('internal_boom');
  });
});
