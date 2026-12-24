import type { AgentActivity } from '../../../types';

/**
 * edit 活动的 unified diff 提取与解析。
 *
 * 数据只认 `metadata.tool_result.__extend.diff`（TSP 协议留给宿主/UI 的扩展字段）。
 * 没有这份字段、字段为空、或文本解析不成 unified diff 时一律返回 null，
 * 调用方退回原来的文本结果，不抛错、也不用 old_string / new_string 补算。
 */

export type ActivityEditDiffLineKind = 'add' | 'del' | 'context' | 'meta';

export type ActivityEditDiffLine = {
  kind: ActivityEditDiffLineKind;
  text: string;
  /** 旧文件行号；新增行与 meta 行为 null */
  oldLine: number | null;
  /** 新文件行号；删除行与 meta 行为 null */
  newLine: number | null;
};

export type ActivityEditDiff = {
  lines: ActivityEditDiffLine[];
  added: number;
  removed: number;
};

/** 收起时露出的内容行数。超出才给展开按钮；默认展开。 */
export const EDIT_DIFF_COLLAPSED_LINES = 8;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

const GIT_HEADER_PREFIXES = [
  'diff --git ',
  'index ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
];

function readToolName(activity: AgentActivity): string {
  const metadataToolName = activity.metadata?.tool_name;
  if (typeof metadataToolName === 'string' && metadataToolName.trim()) {
    return metadataToolName.trim();
  }
  return activity.activity_type === 'tool_call' ? activity.detail.trim() : '';
}

function isGitHeader(line: string): boolean {
  return GIT_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix));
}

/**
 * 把 unified diff 文本拆成可渲染的行。
 *
 * 接受 gtsp 实际产出的形态（可带 `---` / `+++` 文件头）以及只有 hunk 的短 diff。
 * 解析失败返回 null：调用方按「没有 diff」处理。
 */
export function parseUnifiedDiff(raw: string): ActivityEditDiff | null {
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) {
    return null;
  }

  const rawLines = text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const lines: ActivityEditDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    if (line.startsWith('@@')) {
      const match = HUNK_HEADER_RE.exec(line);
      if (!match) {
        return null;
      }
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      if (
        line.startsWith('--- ')
        || line.startsWith('+++ ')
        || isGitHeader(line)
        || line.trim() === ''
      ) {
        continue;
      }
      return null;
    }

    if (line.startsWith('\\')) {
      lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line, oldLine: null, newLine });
      newLine += 1;
      added += 1;
      continue;
    }
    if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line, oldLine, newLine: null });
      oldLine += 1;
      removed += 1;
      continue;
    }
    if (line.startsWith(' ') || line === '') {
      lines.push({
        kind: 'context',
        text: line === '' ? ' ' : line,
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
      continue;
    }
    return null;
  }

  if (lines.length === 0 || (added === 0 && removed === 0)) {
    return null;
  }
  return { lines, added, removed };
}

/**
 * 从活动记录取出可展示的 edit diff。任一条件不满足返回 null（fail-closed）。
 *
 * ① 活动类型是 `tool_call` 且已成功；
 * ② 工具名是 `edit`；
 * ③ `metadata.tool_result.__extend.diff` 是非空字符串；
 * ④ 文本能解析成至少含一处增删的 unified diff。
 */
export function getActivityEditDiff(activity: AgentActivity): ActivityEditDiff | null {
  if (activity.activity_type !== 'tool_call' || activity.status !== 'succeeded') {
    return null;
  }
  if (readToolName(activity) !== 'edit') {
    return null;
  }
  const result = activity.metadata?.tool_result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return null;
  }
  const extend = (result as { __extend?: unknown }).__extend;
  if (!extend || typeof extend !== 'object' || Array.isArray(extend)) {
    return null;
  }
  const diff = (extend as { diff?: unknown }).diff;
  if (typeof diff !== 'string') {
    return null;
  }
  return parseUnifiedDiff(diff);
}

/** 通用文本展平前去掉 `__extend`，避免降级路径把整段 diff JSON 摊到卡片上。 */
export function omitReservedExtend(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, '__extend')) {
    return value;
  }
  const { __extend: _reserved, ...rest } = record;
  return rest;
}
