import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { clearRuntimeStore, getTaskEvents } from '../../realtime/runtimeStore';
import type { AgentTask, AgentTaskEvent } from '../../types';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';

/**
 * #762：手机端任务详情的「人工评论」与「Operator 三动作（暂停 / 恢复推进 / 取消）」。
 *
 * 判据只咬用户可见 / 接口被怎么调（与 PC `AgentTaskDetailModal` 同一套口径）：
 *  - 非终态任务给暂停（ON_HOLD 时换成恢复推进）+ 取消；终态任务（DONE / CANCELLED）不给动作入口；
 *  - 评论入口始终在；终态时给出「仅作记录」提示（`agent.taskCommentTerminalHint`）；
 *  - 提交评论：空 / 纯空白不能提交；成功后清空输入、新评论直接出现在同一条时间线上；
 *  - 三动作：点按钮先开确认弹窗（可填备注、可留空），确认后调 `performTaskAction(id, action, note)`，
 *    成功后 emit `task-updated`（页面据此刷新详情与列表）并刷新时间线；
 *  - 失败：给出可读提示（后端文案优先、空文案回落通用文案），不 emit、弹窗保持打开；
 *  - 提交中：按钮禁用 + 「发送中… / 处理中…」文案，重复点击不重复打接口。
 */

const getTaskEventsPageMock = vi.fn();
const commentTaskMock = vi.fn();
const performTaskActionMock = vi.fn();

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
    content: '有一条初始事件',
    created_at: '2026-12-17T03:00:00',
    updated_at: '2026-12-17T03:00:00',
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

function timelineTexts(wrapper: Awaited<ReturnType<typeof mountPanel>>): string[] {
  return wrapper.findAll('.task-timeline__item').map((item) => item.text());
}

describe('手机端任务详情 · 人工评论 + Operator 操作（#762）', () => {
  beforeEach(() => {
    clearRuntimeStore();
    getTaskEventsPageMock.mockReset();
    getTaskEventsPageMock.mockResolvedValue({ events: [makeEvent()], total: 1 });
    commentTaskMock.mockReset();
    performTaskActionMock.mockReset();
  });

  describe('入口与终态口径', () => {
    it('非终态任务给「暂停 + 取消」两个动作入口（不给恢复推进）', async () => {
      const wrapper = await mountPanel(makeTask({ status: 'IN_PROGRESS' }));

      expect(wrapper.find('[data-testid="mx-task-actions"]').exists()).toBe(true);
      const hold = wrapper.find('[data-testid="mx-task-action-hold"]');
      const cancel = wrapper.find('[data-testid="mx-task-action-cancel"]');
      expect(hold.exists()).toBe(true);
      expect(hold.text()).toBe('暂停');
      expect(cancel.exists()).toBe(true);
      expect(cancel.text()).toBe('取消任务');
      expect(wrapper.find('[data-testid="mx-task-action-resume"]').exists()).toBe(false);
    });

    it('ON_HOLD 任务把暂停换成「恢复推进」（恢复与暂停互斥，与 PC 同口径）', async () => {
      const wrapper = await mountPanel(makeTask({ status: 'ON_HOLD' }));

      const resume = wrapper.find('[data-testid="mx-task-action-resume"]');
      expect(resume.exists()).toBe(true);
      expect(resume.text()).toBe('恢复推进');
      expect(wrapper.find('[data-testid="mx-task-action-hold"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mx-task-action-cancel"]').exists()).toBe(true);
    });

    it.each(['DONE', 'CANCELLED'] as const)('终态任务（%s）不给任何动作入口，评论入口仍在并提示仅作记录', async (status) => {
      const wrapper = await mountPanel(makeTask({ status }));

      expect(wrapper.find('[data-testid="mx-task-actions"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mx-task-action-hold"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mx-task-action-cancel"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="mx-task-comment-form"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="mx-task-comment-terminal-hint"]').text()).toBe('任务已结束，评论仅作记录');
    });

    it('非终态任务不显示「仅作记录」提示', async () => {
      const wrapper = await mountPanel(makeTask({ status: 'IN_PROGRESS' }));
      expect(wrapper.find('[data-testid="mx-task-comment-terminal-hint"]').exists()).toBe(false);
    });
  });

  describe('人工评论', () => {
    it('空内容 / 纯空白不能提交：按钮禁用，提交也不打接口', async () => {
      const wrapper = await mountPanel();
      const submit = wrapper.find('[data-testid="mx-task-comment-submit"]');
      expect((submit.element as HTMLButtonElement).disabled).toBe(true);

      await wrapper.find('[data-testid="mx-task-comment-input"]').setValue('   \n  ');
      expect((submit.element as HTMLButtonElement).disabled).toBe(true);
      await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
      await flushPromises();

      expect(commentTaskMock).not.toHaveBeenCalled();
    });

    it('提交评论：去掉首尾空白后调 commentTask，输入清空，新评论进同一条时间线（操作者署名）', async () => {
      commentTaskMock.mockResolvedValue(makeEvent({
        id: 900,
        task_id: 155,
        actor_id: -1,
        from_status: null,
        to_status: null,
        content: '人工补充一条验收意见',
      }));

      const wrapper = await mountPanel();
      const input = wrapper.find('[data-testid="mx-task-comment-input"]');
      const submit = wrapper.find('[data-testid="mx-task-comment-submit"]');

      await input.setValue('  人工补充一条验收意见  ');
      expect((submit.element as HTMLButtonElement).disabled).toBe(false);
      await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
      await flushPromises();

      expect(commentTaskMock).toHaveBeenCalledWith(155, '人工补充一条验收意见', []);
      expect((input.element as HTMLTextAreaElement).value).toBe('');
      // 新评论直接落 store 的事件缓存 → 时间线渲染出来
      expect(getTaskEvents(155).map((item) => item.id)).toContain(900);
      const texts = timelineTexts(wrapper);
      expect(texts.some((text) => text.includes('人工补充一条验收意见'))).toBe(true);
      expect(texts.some((text) => text.includes('操作者'))).toBe(true);
    });

    it('评论提交中：按钮显示「发送中…」且禁用、输入框禁用，重复提交不重复打接口', async () => {
      let resolveComment!: (event: AgentTaskEvent) => void;
      commentTaskMock.mockReturnValue(new Promise<AgentTaskEvent>((resolve) => {
        resolveComment = resolve;
      }));

      const wrapper = await mountPanel();
      await wrapper.find('[data-testid="mx-task-comment-input"]').setValue('提交中的评论');
      await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
      await nextTick();

      const submit = wrapper.find('[data-testid="mx-task-comment-submit"]');
      expect(submit.text()).toBe('发送中…');
      expect((submit.element as HTMLButtonElement).disabled).toBe(true);
      expect((wrapper.find('[data-testid="mx-task-comment-input"]').element as HTMLTextAreaElement).disabled).toBe(true);

      await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
      expect(commentTaskMock).toHaveBeenCalledTimes(1);

      resolveComment(makeEvent({ id: 901, actor_id: -1, content: '提交中的评论' }));
      await flushPromises();

      expect(wrapper.find('[data-testid="mx-task-comment-submit"]').text()).toBe('发送评论');
      expect(timelineTexts(wrapper).some((text) => text.includes('提交中的评论'))).toBe(true);
    });

    it('评论失败：给出可读提示、保留草稿、不往时间线里塞事件', async () => {
      commentTaskMock.mockRejectedValue(new Error('Request failed: 400 评论内容不能为空'));

      const wrapper = await mountPanel();
      const input = wrapper.find('[data-testid="mx-task-comment-input"]');
      await input.setValue('要失败的评论');
      await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
      await flushPromises();

      const error = wrapper.find('[data-testid="mx-task-comment-error"]');
      expect(error.exists()).toBe(true);
      expect(error.text()).toContain('评论内容不能为空');
      // 草稿不丢，用户可以直接改了重发
      expect((input.element as HTMLTextAreaElement).value).toBe('要失败的评论');
      expect(getTaskEvents(155).map((item) => item.id)).toEqual([1]);
      expect(timelineTexts(wrapper)).toHaveLength(1);
    });

    it('错误对象没有可读文案时回落到通用文案 agent.taskCommentFailed', async () => {
      commentTaskMock.mockRejectedValue(new Error('   '));

      const wrapper = await mountPanel();
      await wrapper.find('[data-testid="mx-task-comment-input"]').setValue('要失败的评论');
      await wrapper.find('[data-testid="mx-task-comment-form"]').trigger('submit');
      await flushPromises();

      expect(wrapper.find('[data-testid="mx-task-comment-error"]').text()).toBe('发送评论失败，请重试。');
    });

    it('Cmd/Ctrl + Enter 也能提交评论', async () => {
      commentTaskMock.mockResolvedValue(makeEvent({ id: 902, actor_id: -1, content: '快捷键评论' }));

      const wrapper = await mountPanel();
      const input = wrapper.find('[data-testid="mx-task-comment-input"]');
      await input.setValue('快捷键评论');
      await input.trigger('keydown', { key: 'Enter', ctrlKey: true });
      await flushPromises();

      expect(commentTaskMock).toHaveBeenCalledWith(155, '快捷键评论', []);
    });
  });

  describe('Operator 三动作', () => {
    it('暂停：点按钮开确认弹窗（标题带任务 id）→ 填备注 → 确认调 performTaskAction 并刷新状态与时间线', async () => {
      const updated = makeTask({
        status: 'ON_HOLD',
        events: [
          makeEvent(),
          makeEvent({
            id: 1001,
            actor_id: -1,
            from_status: 'IN_PROGRESS',
            to_status: 'ON_HOLD',
            content: '先暂停等确认',
          }),
        ],
        events_total: 2,
      });
      performTaskActionMock.mockResolvedValue(updated);

      const wrapper = await mountPanel(makeTask({ status: 'IN_PROGRESS' }));
      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');

      const dialog = wrapper.find('[data-testid="mx-task-action-dialog"]');
      expect(dialog.exists()).toBe(true);
      expect(dialog.find('.mx-alert-title').text()).toBe('暂停任务 #155');
      expect(performTaskActionMock).not.toHaveBeenCalled();

      await wrapper.find('[data-testid="mx-task-action-note-input"]').setValue('  先暂停等确认  ');
      await dialog.find('form').trigger('submit');
      await flushPromises();

      expect(performTaskActionMock).toHaveBeenCalledWith(155, 'hold', '先暂停等确认', []);
      const emitted = wrapper.emitted('task-updated');
      expect(emitted).toBeTruthy();
      expect((emitted![0][0] as AgentTask).status).toBe('ON_HOLD');
      // 弹窗关闭 + 时间线刷新（详情带回的事件落缓存）
      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(false);
      expect(getTaskEvents(155).map((item) => item.id)).toEqual([1, 1001]);
      const texts = timelineTexts(wrapper);
      expect(texts).toHaveLength(2);
      expect(texts[1]).toContain('先暂停等确认');
      expect(texts[1]).toContain('暂停');
    });

    it('恢复推进：ON_HOLD 任务走 resume，备注可以留空', async () => {
      const resumed = makeTask({
        status: 'TODO',
        events: [makeEvent({ id: 1002, actor_id: -1, from_status: 'ON_HOLD', to_status: 'TODO', content: '' })],
        events_total: 1,
      });
      performTaskActionMock.mockResolvedValue(resumed);

      const wrapper = await mountPanel(makeTask({ status: 'ON_HOLD' }));
      await wrapper.find('[data-testid="mx-task-action-resume"]').trigger('click');
      expect(wrapper.find('.mx-alert-title').text()).toBe('恢复推进 #155');

      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      await flushPromises();

      expect(performTaskActionMock).toHaveBeenCalledWith(155, 'resume', '', []);
      expect((wrapper.emitted('task-updated')![0][0] as AgentTask).status).toBe('TODO');
    });

    it('取消：确认按钮带危险态类名，确认后调 cancel 并 emit 新状态', async () => {
      const cancelled = makeTask({ status: 'CANCELLED', events: [makeEvent()], events_total: 1 });
      performTaskActionMock.mockResolvedValue(cancelled);

      const wrapper = await mountPanel(makeTask({ status: 'IN_PROGRESS' }));
      await wrapper.find('[data-testid="mx-task-action-cancel"]').trigger('click');
      expect(wrapper.find('.mx-alert-title').text()).toBe('取消任务 #155');
      const confirm = wrapper.find('[data-testid="mx-task-action-confirm"]');
      expect(confirm.classes()).toContain('mx-alert-btn--danger');

      await wrapper.find('[data-testid="mx-task-action-note-input"]').setValue('需求作废');
      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      await flushPromises();

      expect(performTaskActionMock).toHaveBeenCalledWith(155, 'cancel', '需求作废', []);
      expect((wrapper.emitted('task-updated')![0][0] as AgentTask).status).toBe('CANCELLED');
    });

    it('动作详情没带回事件时补拉一页时间线（limit = max(当前条数, 20)，与 PC 同一条路）', async () => {
      performTaskActionMock.mockResolvedValue(makeTask({ status: 'ON_HOLD' }));
      getTaskEventsPageMock.mockResolvedValueOnce({ events: [makeEvent()], total: 1 });
      getTaskEventsPageMock.mockResolvedValueOnce({
        events: [makeEvent(), makeEvent({ id: 1003, actor_id: -1, content: '补拉来的事件' })],
        total: 2,
      });

      const wrapper = await mountPanel(makeTask({ status: 'IN_PROGRESS' }));
      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      await flushPromises();

      expect(getTaskEventsPageMock).toHaveBeenLastCalledWith(155, { limit: 20 });
      expect(getTaskEvents(155).map((item) => item.id)).toEqual([1, 1003]);
      expect(timelineTexts(wrapper).some((text) => text.includes('补拉来的事件'))).toBe(true);
    });

    it('动作失败：弹窗保持打开并显示可读提示，不 emit 更新', async () => {
      performTaskActionMock.mockRejectedValue(new Error('Request failed: 400 任务已处于终态'));

      const wrapper = await mountPanel(makeTask({ status: 'IN_PROGRESS' }));
      await wrapper.find('[data-testid="mx-task-action-cancel"]').trigger('click');
      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      await flushPromises();

      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(true);
      const error = wrapper.find('[data-testid="mx-task-action-error"]');
      expect(error.exists()).toBe(true);
      expect(error.text()).toContain('任务已处于终态');
      expect(wrapper.emitted('task-updated')).toBeUndefined();
    });

    it('错误对象没有可读文案时回落到通用文案 agent.taskActionFailed', async () => {
      performTaskActionMock.mockRejectedValue(new Error(''));

      const wrapper = await mountPanel();
      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      await flushPromises();

      expect(wrapper.find('[data-testid="mx-task-action-error"]').text()).toBe('操作任务失败，请重试。');
    });

    it('动作提交中：确认按钮显示「处理中…」且禁用，重复提交不重复打接口', async () => {
      let resolveAction!: (task: AgentTask) => void;
      performTaskActionMock.mockReturnValue(new Promise<AgentTask>((resolve) => {
        resolveAction = resolve;
      }));

      const wrapper = await mountPanel();
      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      await nextTick();

      const confirm = wrapper.find('[data-testid="mx-task-action-confirm"]');
      expect(confirm.text()).toBe('处理中…');
      expect((confirm.element as HTMLButtonElement).disabled).toBe(true);
      // 提交中不允许关弹窗
      await wrapper.find('[data-testid="mx-task-action-dismiss"]').trigger('click');
      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(true);
      await wrapper.find('[data-testid="mx-task-action-dialog"] form').trigger('submit');
      expect(performTaskActionMock).toHaveBeenCalledTimes(1);

      resolveAction(makeTask({ status: 'ON_HOLD', events: [makeEvent()], events_total: 1 }));
      await flushPromises();
      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(false);
    });

    it('点「取消」或点遮罩空白处只关弹窗，不打接口', async () => {
      const wrapper = await mountPanel();
      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
      await wrapper.find('[data-testid="mx-task-action-dismiss"]').trigger('click');
      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(false);

      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
      await wrapper.find('[data-testid="mx-task-action-dialog"]').trigger('click');
      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(false);

      expect(performTaskActionMock).not.toHaveBeenCalled();
    });
  });

  describe('切任务时的状态清理', () => {
    it('换到另一个任务：未提交的评论草稿与打开的弹窗都被清掉', async () => {
      const wrapper = await mountPanel(makeTask({ id: 155 }));
      await wrapper.find('[data-testid="mx-task-comment-input"]').setValue('写给 155 的草稿');
      await wrapper.find('[data-testid="mx-task-action-hold"]').trigger('click');
      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(true);

      await wrapper.setProps({ task: makeTask({ id: 156, title: '另一个任务' }) });
      await flushPromises();

      expect(wrapper.find('[data-testid="mx-task-action-dialog"]').exists()).toBe(false);
      expect((wrapper.find('[data-testid="mx-task-comment-input"]').element as HTMLTextAreaElement).value).toBe('');
    });
  });
});
