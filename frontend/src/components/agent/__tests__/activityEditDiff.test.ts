import { describe, expect, it } from 'vitest';
import {
  getActivityEditDiff,
  omitReservedExtend,
  parseUnifiedDiff,
} from '../activity/activityEditDiff';
import type { AgentActivity } from '../../../types';

const SAMPLE_DIFF = [
  '--- a//tmp/go_mock.py',
  '+++ b//tmp/go_mock.py',
  '@@ -1,4 +1,4 @@',
  ' """Go mock"""',
  ' ',
  '-old line',
  '+new line',
  ' keep',
  '',
].join('\n');

function act(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: 1,
    agent_id: 39,
    team_id: 2,
    activity_type: 'tool_call',
    status: 'succeeded',
    title: '调用工具',
    detail: 'edit',
    started_at: '2026-12-24 22:00:00.000000',
    duration_ms: 40,
    metadata: {},
    ...overrides,
  } as AgentActivity;
}

describe('parseUnifiedDiff', () => {
  it('解析带文件头的 unified diff，统计增删行', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    expect(parsed).not.toBeNull();
    expect(parsed?.added).toBe(1);
    expect(parsed?.removed).toBe(1);
    expect(parsed?.lines.map((line) => line.kind)).toEqual([
      'context',
      'context',
      'del',
      'add',
      'context',
    ]);
    expect(parsed?.lines.map((line) => [line.oldLine, line.newLine])).toEqual([
      [1, 1],
      [2, 2],
      [3, null],
      [null, 3],
      [4, 4],
    ]);
  });

  it('接受只有 hunk、没有 ---/+++ 的短 diff', () => {
    const parsed = parseUnifiedDiff('@@ -1 +1 @@\n-x\n+y\n');
    expect(parsed?.added).toBe(1);
    expect(parsed?.removed).toBe(1);
    expect(parsed?.lines).toHaveLength(2);
    expect(parsed?.lines[0]).toMatchObject({ kind: 'del', oldLine: 1, newLine: null });
    expect(parsed?.lines[1]).toMatchObject({ kind: 'add', oldLine: null, newLine: 1 });
  });

  it('空串、非 diff 文本、只有上下文时返回 null', () => {
    expect(parseUnifiedDiff('')).toBeNull();
    expect(parseUnifiedDiff('Successfully replaced 1 occurrence(s)')).toBeNull();
    expect(parseUnifiedDiff('@@ -1,1 +1,1 @@\n same\n')).toBeNull();
  });
});

describe('getActivityEditDiff', () => {
  it('成功 edit 且带可解析 __extend.diff 时返回结构化 diff', () => {
    const diff = getActivityEditDiff(act({
      metadata: {
        tool_name: 'edit',
        tool_result: {
          file_path: '/tmp/go_mock.py',
          message: 'Successfully replaced 1 occurrence(s)',
          status: 'success',
          __extend: { diff: SAMPLE_DIFF },
        },
      },
    }));
    expect(diff?.added).toBe(1);
    expect(diff?.removed).toBe(1);
  });

  it('没有 __extend、diff 为空、或解析失败时返回 null', () => {
    expect(getActivityEditDiff(act({
      metadata: {
        tool_name: 'edit',
        tool_result: { message: 'Successfully replaced 1 occurrence(s)', status: 'success' },
      },
    }))).toBeNull();

    expect(getActivityEditDiff(act({
      metadata: {
        tool_name: 'edit',
        tool_result: { __extend: { diff: '' } },
      },
    }))).toBeNull();

    expect(getActivityEditDiff(act({
      metadata: {
        tool_name: 'edit',
        tool_result: { __extend: { diff: 'not a diff' } },
      },
    }))).toBeNull();
  });

  it('失败的 edit、非 edit 工具不取 diff', () => {
    const payload = {
      tool_name: 'edit',
      tool_result: { __extend: { diff: SAMPLE_DIFF } },
    };
    expect(getActivityEditDiff(act({ status: 'failed', metadata: payload }))).toBeNull();
    expect(getActivityEditDiff(act({
      detail: 'write_file',
      metadata: { ...payload, tool_name: 'write_file' },
    }))).toBeNull();
  });
});

describe('omitReservedExtend', () => {
  it('去掉顶层 __extend，其余字段保持原样', () => {
    expect(omitReservedExtend({
      message: 'ok',
      file_path: '/tmp/a.py',
      __extend: { diff: SAMPLE_DIFF },
    })).toEqual({
      message: 'ok',
      file_path: '/tmp/a.py',
    });
  });
});
