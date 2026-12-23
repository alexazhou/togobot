import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import AgentTaskWorkflowGraph from '../AgentTaskWorkflowGraph.vue';
import { normalizeTaskStages } from '../../../api/normalizers/task';
import type { AgentTask, AgentTaskStage } from '../../../types';

/**
 * #696：后端节点四态 `WAITING` / `READY`（轮到、未认领）/ `ACTIVE` / `APPROVED`
 * 进前端后，`READY` 曾被 normalizer 归成 `WAITING`，流程图里「已轮到未认领」那一格掉进兜底，
 * 显示成「待流转」——而同一种状态在 `fallbackStages` 路径（没有 stages 数据）上显示的是「待认领」。
 *
 * 这组用例咬住两件用户能看见的事：
 * 1. 真实数据里 `READY`（经 normalizer）渲染出来的就是既有 `fallbackStages` 那套「待认领」，
 *    两条路径不再各说各话（旧实现下真实数据那条是「待流转」，第 1、2 条会红）；
 * 2. 其余三态与既有分支口径不变（守回归）。
 */

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: 696,
    team_id: 2,
    title: '前端把后端 StageStatus.READY 归一成 WAITING',
    description: '',
    assignee_id: 7,
    creator_id: 6,
    reviewer_id: 34,
    status: 'TODO',
    priority: 'NORMAL',
    parent_id: null,
    folder_id: null,
    depends_on: [],
    room_id: null,
    created_at: '2026-12-23 09:03:26',
    updated_at: '2026-12-23 09:03:26',
    depends_on_details: [],
    ...overrides,
  };
}

/** 模拟后端返回的原始 stages（未经前端 normalizer），按真实链路过一遍 `normalizeTaskStages`。 */
function rawStages(value: unknown): AgentTaskStage[] {
  return normalizeTaskStages(value);
}

function mountGraph(task: AgentTask) {
  return mount(AgentTaskWorkflowGraph, {
    props: {
      task,
      events: [],
      creatorLabel: '小马哥',
      assigneeLabel: '阿张',
      reviewerLabel: '网关测试',
      actorLabel: (id: number) => `#${id}`,
    },
    global: { plugins: [makeI18n()] },
  });
}

function stageNodes(wrapper: ReturnType<typeof mountGraph>) {
  return wrapper.findAll('.task-workflow-graph__node[data-kind="stage"]');
}

describe('#696 READY（已轮到、未认领）在流程图上的表现', () => {
  it('TODO + 执行节点 READY（真实数据经 normalizer）⇒「待认领」当前节点，不是「待流转」', () => {
    const wrapper = mountGraph(
      makeTask({
        status: 'TODO',
        stages: rawStages([
          { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'READY' },
          { stage_index: 1, node_type: 'REVIEW', owner_id: 34, owner_name: '网关测试', stage_status: 'WAITING' },
        ]),
      }),
    );

    const nodes = stageNodes(wrapper);
    expect(nodes).toHaveLength(2);
    expect(nodes[0].attributes('data-state')).toBe('todo');
    expect(nodes[0].attributes('title')).toContain('待认领');
    expect(nodes[0].classes()).toContain('is-current');
    expect(nodes[0].attributes('title')).not.toContain('待流转');
    // 还没轮到的那个节点照旧是「待流转」
    expect(nodes[1].attributes('data-state')).toBe('waiting');
    expect(nodes[1].attributes('title')).toContain('待流转');
  });

  it('与 fallbackStages 路径对齐：同一 TODO 任务，真实 READY 数据与无 stages 数据渲染一致', () => {
    const real = mountGraph(
      makeTask({
        status: 'TODO',
        stages: rawStages([
          { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'READY' },
          { stage_index: 1, node_type: 'REVIEW', owner_id: 34, owner_name: '网关测试', stage_status: 'WAITING' },
        ]),
      }),
    );
    // 无 stages 数据 ⇒ 组件走 fallbackStages（既有路径：执行节点 ACTIVE + TODO ⇒「待认领」）
    const fallback = mountGraph(makeTask({ status: 'TODO' }));

    const realNodes = stageNodes(real);
    const fallbackNodes = stageNodes(fallback);
    expect(realNodes).toHaveLength(2);
    expect(fallbackNodes).toHaveLength(2);
    for (const index of [0, 1]) {
      expect(realNodes[index].attributes('data-state'), `node[${index}] data-state`).toBe(
        fallbackNodes[index].attributes('data-state'),
      );
      expect(realNodes[index].attributes('title'), `node[${index}] title`).toBe(
        fallbackNodes[index].attributes('title'),
      );
      expect(realNodes[index].classes().includes('is-current'), `node[${index}] is-current`).toBe(
        fallbackNodes[index].classes().includes('is-current'),
      );
    }
    expect(realNodes[0].attributes('title')).toContain('待认领');
  });

  it('ON_HOLD + 执行节点 READY ⇒「暂停」（与 ACTIVE + ON_HOLD 同表现），不退回「待流转」', () => {
    const stages = rawStages([
      { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'READY' },
    ]);
    const readyHold = stageNodes(mountGraph(makeTask({ status: 'ON_HOLD', reviewer_id: null, stages })))[0];
    const activeHold = stageNodes(
      mountGraph(
        makeTask({
          status: 'ON_HOLD',
          reviewer_id: null,
          stages: rawStages([
            { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'ACTIVE' },
          ]),
        }),
      ),
    )[0];

    expect(readyHold.attributes('data-state')).toBe('hold');
    expect(readyHold.attributes('title')).toContain('暂停');
    expect(readyHold.attributes('data-state')).toBe(activeHold.attributes('data-state'));
    expect(readyHold.attributes('title')).toBe(activeHold.attributes('title'));
  });

  it('WAIT_REVIEW + 审核节点 READY ⇒ 仍为「待验收」（#466 口径不被 READY 改掉）', () => {
    const wrapper = mountGraph(
      makeTask({
        status: 'WAIT_REVIEW',
        current_stage: 1,
        stages: rawStages([
          { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'APPROVED' },
          { stage_index: 1, node_type: 'REVIEW', owner_id: 34, owner_name: '网关测试', stage_status: 'READY' },
        ]),
      }),
    );

    const nodes = stageNodes(wrapper);
    expect(nodes[0].attributes('data-state')).toBe('approved');
    expect(nodes[1].attributes('data-state')).toBe('waiting');
    expect(nodes[1].attributes('title')).toContain('待验收');
    expect(wrapper.find('.task-workflow-graph').text()).not.toContain('验收中');
  });

  it('既有三态不回归：WAITING 仍「待流转」、ACTIVE 仍按任务状态、APPROVED 仍「已通过」', () => {
    const waiting = stageNodes(
      mountGraph(
        makeTask({
          status: 'TODO',
          stages: rawStages([
            { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'APPROVED' },
            { stage_index: 1, node_type: 'REVIEW', owner_id: 34, owner_name: '网关测试', stage_status: 'WAITING' },
          ]),
        }),
      ),
    );
    expect(waiting[0].attributes('data-state')).toBe('approved');
    // 执行节点的 APPROVED 文案是「已完成」（审核节点才是「已通过」，既有口径）
    expect(waiting[0].attributes('title')).toContain('已完成');
    expect(waiting[1].attributes('data-state')).toBe('waiting');
    expect(waiting[1].attributes('title')).toContain('待流转');

    const active = stageNodes(
      mountGraph(
        makeTask({
          status: 'IN_PROGRESS',
          stages: rawStages([
            { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'ACTIVE' },
          ]),
        }),
      ),
    );
    expect(active[0].attributes('data-state')).toBe('active');
    expect(active[0].attributes('title')).toContain('进行中');
  });
});
