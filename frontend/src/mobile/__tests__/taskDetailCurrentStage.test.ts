import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import { clearRuntimeStore } from '../../realtime/runtimeStore';
import type { AgentTask, AgentTaskStage } from '../../types';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';
import { taskCurrentStage } from '../components/tasks/taskView';

/**
 * #691：手机端任务详情里的「当前步骤」字段行（取代原来的「任务步骤」= 持棒人名）
 * + 「验收人」字段行已去掉。
 *
 * 判据只咬用户看得见的东西：字段行的标签/值、下方流程图区块标题不被带偏。
 * 旧实现（值 = ownerLabel 人名）会让本文件第一条用例变红。
 */

const getTeamTaskFoldersMock = vi.fn();

vi.mock('../../api/taskFolders', () => ({
  getTeamTaskFolders: (...args: unknown[]) => getTeamTaskFoldersMock(...args),
  moveTaskToFolder: vi.fn(),
}));

vi.mock('../../api', () => ({
  getTaskEventsPage: () => Promise.resolve({ events: [], total: 0 }),
}));

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 686,
    team_id: 2,
    title: '测试任务',
    description: '',
    assignee_id: 7,
    creator_id: 6,
    reviewer_id: 34,
    status: 'REVIEWING',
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

const NAME_BY_ID = new Map<number, string>([
  [6, '小马哥'],
  [7, '阿张'],
  [34, '网关测试'],
]);

async function mountPanel(task: AgentTask) {
  getTeamTaskFoldersMock.mockResolvedValue([]);
  const wrapper = mount(MobileTaskDetailPanel, {
    props: { task, loading: false, errorText: '', nameById: NAME_BY_ID },
    global: { plugins: [makeI18n()], stubs: { teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

/** 截图里的 #686：执行(阿张) 已过 → 当前在 验收(网关测试)。 */
function task686(overrides: Partial<AgentTask> = {}): AgentTask {
  return makeTask({
    id: 686,
    status: 'REVIEWING',
    assignee_id: 7,
    reviewer_id: 34,
    current_owner_id: 34,
    current_owner_name: '网关测试',
    current_stage: 1,
    stages: [
      stage({ stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'APPROVED' }),
      stage({ stage_index: 1, node_type: 'REVIEW', owner_id: 34, owner_name: '网关测试', stage_status: 'ACTIVE' }),
    ],
    ...overrides,
  });
}

describe('手机端任务详情 · 当前步骤字段行（#691）', () => {
  beforeEach(() => {
    clearRuntimeStore();
    getTeamTaskFoldersMock.mockReset();
  });

  it('#686 场景：字段行「当前步骤」= 「验收」（步骤名），不再是持棒人名「网关测试」', async () => {
    const wrapper = await mountPanel(task686());
    const value = wrapper.find('[data-testid="mx-task-current-stage"]');
    expect(value.exists()).toBe(true);
    expect(value.text()).toBe('验收');

    const row = value.element.closest('.mx-kv-row') as HTMLElement;
    expect(row.querySelector('.mx-kv-row__label')?.textContent?.trim()).toBe('当前步骤');
    // 旧实现（v-if + ownerLabel）这里会是「任务步骤 = 网关测试」→ 必红
    expect(row.textContent).not.toContain('网关测试');
  });

  it('不再渲染「验收人」字段行；流程图区块标题仍为「任务步骤」，验收人仍在流程图里', async () => {
    const wrapper = await mountPanel(task686());
    const labels = wrapper.findAll('.mx-kv-row__label').map((node) => node.text().trim());
    expect(labels).not.toContain('验收人');
    expect(labels).toContain('当前步骤');

    const sectionTitles = wrapper.findAll('.mx-set-section__title').map((node) => node.text().trim());
    expect(sectionTitles).toContain('任务步骤');
    // 验收人没被从流程图里删掉（reviewerLabel 仍传给流程图）
    expect(wrapper.text()).toContain('网关测试');
  });

  it('节点有自定义 name 时显示自定义步骤名（trim 后）', async () => {
    const wrapper = await mountPanel(
      makeTask({
        status: 'IN_PROGRESS',
        current_stage: 0,
        stages: [stage({ stage_index: 0, node_type: 'EXECUTION', name: ' 编写接口文档 ', stage_status: 'ACTIVE' })],
      }),
    );
    expect(wrapper.find('[data-testid="mx-task-current-stage"]').text()).toBe('编写接口文档');
  });

  it('current_stage 越界时回退到 ACTIVE 节点，不显示 undefined', async () => {
    const wrapper = await mountPanel(task686({ current_stage: 9 }));
    const text = wrapper.find('[data-testid="mx-task-current-stage"]').text();
    expect(text).toBe('验收');
    expect(text).not.toContain('undefined');
  });

  it('current_stage 缺失且全部 APPROVED（DONE）时回退到最后一个节点', async () => {
    const wrapper = await mountPanel(
      makeTask({
        status: 'DONE',
        current_stage: undefined,
        stages: [
          stage({ stage_index: 0, node_type: 'EXECUTION', stage_status: 'APPROVED' }),
          stage({ stage_index: 1, node_type: 'REVIEW', name: '终审', stage_status: 'APPROVED' }),
        ],
      }),
    );
    expect(wrapper.find('[data-testid="mx-task-current-stage"]').text()).toBe('终审');
  });

  it('老后端不给 stages（缺失）+ 验收中 ⇒ 按状态回退「验收」', async () => {
    const wrapper = await mountPanel(
      makeTask({ status: 'REVIEWING', reviewer_id: 34, stages: undefined, current_stage: undefined }),
    );
    const value = wrapper.find('[data-testid="mx-task-current-stage"]');
    expect(value.exists()).toBe(true);
    expect(value.text()).toBe('验收');
    expect(wrapper.text()).not.toContain('undefined');
  });

  it('stages 为空数组 + 进行中 ⇒ 按状态回退「执行」', async () => {
    const wrapper = await mountPanel(
      makeTask({ status: 'IN_PROGRESS', reviewer_id: null, stages: [], current_stage: 0 }),
    );
    expect(wrapper.find('[data-testid="mx-task-current-stage"]').text()).toBe('执行');
  });
});

describe('taskCurrentStage 纯函数（#691）', () => {
  it('按 stage_index 匹配 current_stage（不依赖数组下标）', () => {
    const info = taskCurrentStage(
      makeTask({
        current_stage: 1,
        status: 'REVIEWING',
        stages: [
          stage({ stage_index: 1, node_type: 'REVIEW', name: '验收节点', stage_status: 'ACTIVE' }),
          stage({ stage_index: 0, node_type: 'EXECUTION', stage_status: 'APPROVED' }),
        ],
      }),
    );
    expect(info).toEqual({ name: '验收节点', role: 'REVIEW' });
  });

  it('stages 缺失 + DONE + 有验收人 ⇒ 验收；DONE + 无验收人 ⇒ 执行', () => {
    expect(taskCurrentStage(makeTask({ status: 'DONE', reviewer_id: 34, stages: undefined }))).toEqual({
      name: '',
      role: 'REVIEW',
    });
    expect(taskCurrentStage(makeTask({ status: 'DONE', reviewer_id: null, stages: undefined }))).toEqual({
      name: '',
      role: 'EXECUTION',
    });
  });
});
