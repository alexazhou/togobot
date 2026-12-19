import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { applyRealtimeEvent, clearRuntimeStore, getTaskEvents } from '../../realtime/runtimeStore';
import type { AgentTask, AgentTaskEvent } from '../../types';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';

/**
 * #613：手机端任务详情补上「事件时间线」。
 *
 * 判据只咬用户看得见 / 接口被怎么调：
 *  - 打开详情会拉事件首屏（与 PC 同一条 `getTaskEventsPage` + 同一个分页大小），事件渲染出时间/操作者/内容；
 *  - 事件类型（状态流转 / 评论 / 创建 / 迁移快照）都能读；
 *  - 还有更早事件时给出「加载更早的事件」，点它用**最早那条的 id** 当游标往前翻，合并后按钮消失；
 *  - 实时推送 `task_event_appended` 直接进列表（store 全局订阅，本组件不另起通道、不重复请求）；
 *  - 失败 / 空 / 重试三态可读。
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
    created_at: '2026-12-06T10:00:00',
    updated_at: '2026-12-06T10:00:00',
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
    content: '一条评论',
    created_at: '2026-12-17T03:00:00',
    updated_at: '2026-12-17T03:00:00',
    ...overrides,
  };
}

async function mountPanel(task: AgentTask | null = makeTask()) {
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

function itemTexts(wrapper: Awaited<ReturnType<typeof mountPanel>>): string[] {
  return wrapper.findAll('.task-timeline__item').map((item) => item.text());
}

describe('手机端任务详情 · 事件时间线（#613）', () => {
  beforeEach(() => {
    clearRuntimeStore();
    getTaskEventsPageMock.mockReset();
  });

  it('打开详情就拉事件首屏（同一套接口 + PC 同值分页），时间/操作者/内容可读', async () => {
    getTaskEventsPageMock.mockResolvedValue({
      events: [
        makeEvent({
          id: 1,
          actor_id: -1,
          from_status: 'TODO',
          to_status: 'IN_PROGRESS',
          content: '开工',
        }),
        makeEvent({ id: 2, actor_id: 7, content: '**完成** 了 `代码` 部分' }),
      ],
      total: 2,
    });

    const wrapper = await mountPanel();

    expect(getTaskEventsPageMock).toHaveBeenCalledWith(155, { limit: 20 });
    const text = wrapper.find('[data-testid="mx-task-events"]').text();
    expect(text).toContain('事件时间线');
    // 操作者：-1 由组件译成「操作者」，正数按成员表解析
    expect(text).toContain('操作者');
    expect(text).toContain('alice');
    expect(text).toContain('2026/12/17');
    // 状态流转：旧 → 新
    expect(text).toContain('待开始');
    expect(text).toContain('进行中');
    // 摘要里的 markdown 标记被压平
    expect(text).toContain('完成 了 代码 部分');
    expect(text).not.toContain('**完成**');
  });

  it('覆盖既有事件类型：评论 / 创建 / 迁移快照各有可读标签', async () => {
    getTaskEventsPageMock.mockResolvedValue({
      events: [
        makeEvent({ id: 1, from_status: null, to_status: 'TODO', content: '建任务' }),
        makeEvent({ id: 2, content: '纯评论' }),
        makeEvent({ id: 3, from_status: null, to_status: 'TODO', content: '【系统迁移自动生成】老数据快照' }),
      ],
      total: 3,
    });

    const wrapper = await mountPanel();
    const text = wrapper.find('[data-testid="mx-task-events"]').text();

    expect(text).toContain('创建');
    expect(text).toContain('评论');
    expect(text).toContain('历史迁移快照');
    // 快照事件的前缀只用于识别，不给人看
    expect(text).not.toContain('【系统迁移自动生成】');
  });

  it('还有更早事件时给出「加载更早的事件」：用最早那条 id 当游标往前翻，合并后按钮消失', async () => {
    getTaskEventsPageMock.mockResolvedValueOnce({
      events: [makeEvent({ id: 3, content: '第三' }), makeEvent({ id: 4, content: '第四' })],
      total: 4,
    });

    const wrapper = await mountPanel();
    expect(itemTexts(wrapper)).toHaveLength(2);
    const more = wrapper.find('.task-timeline__more');
    expect(more.exists()).toBe(true);

    getTaskEventsPageMock.mockResolvedValueOnce({
      events: [makeEvent({ id: 1, content: '第一' }), makeEvent({ id: 2, content: '第二' })],
      total: 4,
    });
    await more.trigger('click');
    await flushPromises();

    expect(getTaskEventsPageMock).toHaveBeenLastCalledWith(155, { limit: 20, beforeId: 3 });
    const texts = itemTexts(wrapper);
    expect(texts).toHaveLength(4);
    // 升序渲染：更早的在前
    expect(texts[0]).toContain('第一');
    expect(texts[3]).toContain('第四');
    // 4 条已全部到位（total=4）⇒ 不再显示「加载更早」
    expect(wrapper.find('.task-timeline__more').exists()).toBe(false);
  });

  it('实时推送 task_event_appended：新事件直接出现在列表里，不重新请求', async () => {
    getTaskEventsPageMock.mockResolvedValue({ events: [makeEvent({ id: 1, content: '旧事件' })], total: 1 });

    const wrapper = await mountPanel();
    expect(itemTexts(wrapper)).toHaveLength(1);

    applyRealtimeEvent({
      type: 'task_event_appended',
      teamId: 2,
      task: makeTask({ updated_at: '2026-12-17T03:05:00' }),
      event: makeEvent({ id: 2, content: '推送来的新事件' }),
    });
    await flushPromises();

    const texts = itemTexts(wrapper);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain('推送来的新事件');
    expect(getTaskEventsPageMock).toHaveBeenCalledTimes(1);
    expect(getTaskEvents(155).map((item) => item.id)).toEqual([1, 2]);
  });

  it('加载失败给可读提示 + 重试按钮，点重试成功后恢复正常', async () => {
    getTaskEventsPageMock.mockRejectedValueOnce(new Error('boom'));

    const wrapper = await mountPanel();
    const root = wrapper.find('[data-testid="mx-task-events"]');
    expect(root.text()).toContain('事件加载失败。');

    getTaskEventsPageMock.mockResolvedValueOnce({ events: [makeEvent({ id: 1, content: '重试后的事件' })], total: 1 });
    await wrapper.find('.task-timeline__retry').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="mx-task-events"]').text()).not.toContain('事件加载失败。');
    expect(itemTexts(wrapper)).toHaveLength(1);
    expect(itemTexts(wrapper)[0]).toContain('重试后的事件');
  });

  it('没有事件时显示空态文案', async () => {
    getTaskEventsPageMock.mockResolvedValue({ events: [], total: 0 });

    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="mx-task-events"]').text()).toContain('暂无事件记录。');
  });

  it('详情接口自带事件首屏时立刻可见（不必等第二次请求回来）', async () => {
    // 事件分页请求挂着不回（模拟慢网）：此时仍应看到详情带回来的那几条。
    getTaskEventsPageMock.mockReturnValue(new Promise(() => {}));

    const wrapper = await mountPanel(makeTask({
      events: [makeEvent({ id: 1, content: '详情自带的事件' })],
      events_total: 1,
    }));

    expect(itemTexts(wrapper)).toHaveLength(1);
    expect(itemTexts(wrapper)[0]).toContain('详情自带的事件');
  });

  it('点击事件行进入事件详情子页，点返回回到任务详情', async () => {
    getTaskEventsPageMock.mockResolvedValue({
      events: [
        makeEvent({
          id: 9,
          actor_id: 7,
          from_status: 'TODO',
          to_status: 'IN_PROGRESS',
          content: '**完整内容** 说明',
        }),
      ],
      total: 1,
    });

    const wrapper = await mountPanel();
    await wrapper.get('.mx-event-row').trigger('click');
    await flushPromises();

    const detail = wrapper.find('[data-testid="mx-task-event-detail"]');
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain('alice');
    expect(detail.text()).toContain('待开始 → 进行中');
    expect(detail.text()).toContain('完整内容 说明');

    await wrapper.get('.mx-page__header--detail button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="mx-task-event-detail"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mx-task-events"]').exists()).toBe(true);
  });
});
