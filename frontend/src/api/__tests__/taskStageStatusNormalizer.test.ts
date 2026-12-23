import { describe, expect, it } from 'vitest';
import { normalizeAgentTask, normalizeTaskStages } from '../normalizers/task';

/**
 * #696：后端 `StageStatus` 是四值（`src/constants.py:345-350`）——
 * `WAITING` 还没轮到 / `READY` 轮到、未认领 / `ACTIVE` 已认领在做 / `APPROVED` 已通过。
 *
 * 前端 normalizer 原来只认三值，`READY` 被归成 `WAITING`：「已轮到未认领」进到展示层就变成了
 * 「还没轮到」。这组用例咬住的是「`READY` 不许在归一化这一步被抹掉」。
 * 旧实现（`normalizeStageStatus` 只认 APPROVED / ACTIVE / WAITING）第 1、2、4 条会红。
 */
describe('#696 任务节点 stage_status 归一化（后端四态）', () => {
  it('READY（轮到、未认领）原样保留，不再被归成 WAITING', () => {
    const stages = normalizeTaskStages([
      { stage_index: 0, node_type: 'EXECUTION', owner_id: 7, owner_name: '阿张', stage_status: 'READY' },
      { stage_index: 1, node_type: 'REVIEW', owner_id: 34, owner_name: '网关测试', stage_status: 'WAITING' },
    ]);
    expect(stages.map((stage) => stage.stage_status)).toEqual(['READY', 'WAITING']);
  });

  it('大小写 / 前后空白容忍，四态都认得', () => {
    const cases: Array<[string, string]> = [
      ['READY', 'READY'],
      ['ready', 'READY'],
      ['  Ready  ', 'READY'],
      ['WAITING', 'WAITING'],
      ['ACTIVE', 'ACTIVE'],
      ['approved', 'APPROVED'],
    ];
    for (const [raw, want] of cases) {
      expect(
        normalizeTaskStages([{ stage_index: 0, stage_status: raw }])[0].stage_status,
        `raw=${raw}`,
      ).toBe(want);
    }
  });

  it('未知 / 缺失取值仍回退 WAITING（脏值不透传到展示层）', () => {
    for (const raw of [undefined, null, '', 'REJECTED', 'RUNNING']) {
      expect(
        normalizeTaskStages([{ stage_index: 0, stage_status: raw }])[0].stage_status,
        `raw=${String(raw)}`,
      ).toBe('WAITING');
    }
  });

  it('任务详情整链也走同一口径：READY 不丢（normalizeAgentTask）', () => {
    const task = normalizeAgentTask({
      id: 696,
      team_id: 2,
      title: 't',
      status: 'TODO',
      // 后端 `claim` 之前：游标节点 READY（轮到未认领），后续节点 WAITING
      stages: [
        { stage_index: 0, node_type: 'EXECUTION', name: '', owner_id: 7, owner_name: '阿张', stage_status: 'READY' },
        { stage_index: 1, node_type: 'REVIEW', name: '', owner_id: 34, owner_name: '网关测试', stage_status: 'WAITING' },
      ],
    });
    expect(task.stages?.map((stage) => stage.stage_status)).toEqual(['READY', 'WAITING']);
  });
});
