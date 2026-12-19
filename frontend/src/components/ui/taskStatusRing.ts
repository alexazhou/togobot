import type { AgentTaskStatus } from '../../types';

/**
 * 任务状态指示环的**纯数据派生**（#581 起，本单 #624 从 `MobileTaskRow.vue` 抽出来共用）。
 *
 * 手机端与 PC 看板卡片现在画的是**同一个环**，所以「状态 → 视觉档」「阶段数 → 分段 /
 * 弧长」这两套判定只能有一份定义：放在这里，两端都从这里取，避免出现
 * 「手机 3 段、PC 4 段」这种同一任务两种读数。
 *
 * 这里不出现任何文案，也不碰 DOM —— 文案由组件层用既有 i18n key 渲染。
 */

/**
 * 状态指示的语义档（#508）。
 *
 * 图形与颜色**都由状态决定**，与 `agent.taskStatus.*` 一一对应，没有「装饰性颜色」。
 * 8 个状态 → 6 个 tone：`WAIT_REVIEW`/`REVIEWING` 共用「验收」图形、`TODO`/`PENDING` 共用
 * 「待开始」图形，但两者的读屏文案仍取各自真实状态（`aria-label` 不做合并），
 * 所以「同一图形」不等于「状态被抹平」。
 */
export type TaskStatusTone = 'running' | 'review' | 'todo' | 'paused' | 'done' | 'cancelled';

export function taskStatusTone(status: AgentTaskStatus): TaskStatusTone {
  switch (status) {
    case 'DONE':
      return 'done';
    case 'CANCELLED':
      return 'cancelled';
    case 'IN_PROGRESS':
      return 'running';
    case 'WAIT_REVIEW':
    case 'REVIEWING':
      return 'review';
    case 'ON_HOLD':
      return 'paused';
    default:
      // TODO / PENDING：都还没开始，共用「待开始」虚线圆（两者文案不同，见图示 aria-label）
      return 'todo';
  }
}

/* ------------------------------------------------------------------------- *
 * #581：指示器圆环的「分段数 = 节点数」「百分比 = 已完成阶段占比」
 *
 * 数据来自列表接口补的只读派生字段 `stage_total` / `stage_done`。
 * **#643 起口径含「创建」节点**（Operator 2026-12-19 16:46）：`stage_total` = 节点链条数 + 1，
 * `stage_done` = 其中 `APPROVED` 的条数 + 1 —— 创建节点在 `AgentTaskWorkflowGraph` 里是合成的
 * `kind: 'creator'` 节点，不在 `agent_task_stages` 里，但段数/分子都要把它算进去。
 * 前端不再自己 +1：两个字段的口径由后端一处给，两端（手机 / PC）读同一个数。
 *
 * 拿不到（老后端 / 该任务缺链 ⇒ `stage_total` 缺省或 0）时**回退旧样式**：
 * 未开始仍是「3.4 3.2」的虚线圆、进行中仍是 70% 弧。不能把「不知道节点数」
 * 当成「0 段」——那会画出一个空环，比旧样式更糟。
 * ------------------------------------------------------------------------- */
export const RING_RADIUS = 9.6;
export const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** 分段之间沿圆周留的缝（长度，无圆角线帽，直接等于可视缝宽）。 */
export const SEGMENT_GAP = 1.4;
/** 20px 图标上最多画到 8 段：再多就分不出段数，宁可回退旧虚线圆。 */
export const MAX_SEGMENTS = 8;

/** 拿不到节点数时的旧虚线圆（#581 之前的样式，回退用）。 */
export const LEGACY_TODO_DASH = '3.4 3.2';
/** 拿不到节点数时的旧 70% 进度弧（#581 之前的样式，回退用）。 */
export const LEGACY_RUNNING_DASH = '42.2 18.1';

export interface TaskStatusRingModel {
  tone: TaskStatusTone;
  /** 节点总数；缺省 / 非正数 ⇒ null（= 不知道，走旧样式）。 */
  stageTotal: number | null;
  /** 已完成阶段数，已夹在 [0, 总数] 里。 */
  stageDone: number;
  /**
   * 未开始（tone=todo）的分段圆环 `stroke-dasharray`。
   * - `null` ⇒ 用旧虚线圆（不知道节点数 / 段数超过上限 / 段长不够画）；
   * - 1 段 ⇒ 整环（没有缝，一段就是完整一圈）；
   * - N 段 ⇒ 等分圆周，每段前后留 `SEGMENT_GAP`，`dasharray` 两个数会自动重复 N 次。
   */
  /** 分段环的 stroke-dashoffset：将第一道缝隙居中对齐 12 点钟方向，避免圆环看起来歪斜。 */
  segmentDashOffset: number;
  todoDash: string | null;
  /**
   * 未开始（tone=todo）里**已完成段**（`stage_done`，含创建节点）的 `stroke-dasharray`。
   * - `null` ⇒ 0 段完成或无分段（不叠画）；
   * - 1 ≤ `stageDone` < `stageTotal` ⇒ 前 `stageDone` 段实色绿（保留段间 `SEGMENT_GAP`）；
   * - `stageDone` ≥ `stageTotal` ⇒ 等于 `todoDash`（全部段绿）。
   */
  todoDoneDash: string | null;
  /**
   * 进行中（tone=running）的进度分段：
   * - `runningTrackDash`：全部步骤段（null 表示拿不到阶段数或超上限，回退旧 70% 弧）；
   * - `runningActiveDash`：前 `min(stageDone + 1, stageTotal)` 段（蓝色，第 `stageDone` 段露出来）；
   * - `runningDoneDash`：前 `stageDone` 段（绿色，盖在上面）。
   */
  runningTrackDash: string | null;
  runningActiveDash: string | null;
  runningDoneDash: string | null;
  /** 兼容旧字段：回退态为 `'legacy'`，分段态为 `runningDoneDash`。 */
  runningDash: string | null;
  /**
   * #643：验收（tone=review：待验收 / 验收中）的分段圆环 `stroke-dasharray`（全部段）。
   * 段数口径与 `todoDash` 同一份几何（段数 = 节点总数，含创建节点）。
   * - `null` ⇒ 拿不到节点数 / 段数超上限 / 段长不够画 ⇒ 回退原来的橙色整环；
   * - 非 null ⇒ 画成「未完成段淡色」的底环，已完成段由 `reviewDoneDash` 叠在上面。
   */
  reviewDash: string | null;
  /**
   * #643：验收圆环里**已完成段**（`stage_done`，含创建节点）的 `stroke-dasharray`。
   * 0 段完成 / 无分段时 `null`（不叠画）。
   */
  reviewDoneDash: string | null;
}

/**
 * 一个任务的指示环模型。
 *
 * 三个入参都是原始字段（`task.status` / `task.stage_total` / `task.stage_done`）：
 * 脏数据（`done > total` / 负数 / NaN / 非数字）在这里收口，调用方不用各自再判一遍。
 */
export function taskStatusRingModel(
  status: AgentTaskStatus,
  rawStageTotal: unknown,
  rawStageDone: unknown,
): TaskStatusRingModel {
  const tone = taskStatusTone(status);

  const stageTotal = typeof rawStageTotal === 'number'
    && Number.isFinite(rawStageTotal)
    && rawStageTotal > 0
    ? Math.floor(rawStageTotal)
    : null;

  const stageDone = stageTotal === null
    || typeof rawStageDone !== 'number'
    || !Number.isFinite(rawStageDone)
    ? 0
    : Math.min(Math.max(Math.floor(rawStageDone), 0), stageTotal);

  const todoDash = todoRingDash(stageTotal);
  const todoDoneDash = todoDoneRingDash(stageTotal, stageDone, todoDash);
  const runningTrackDash = continuousTrackDash(stageTotal);
  const runningDoneDash = leadingArcDash(stageTotal, stageDone);
  const runningActiveDash = runningTrackDash !== null && stageTotal !== null && stageDone < stageTotal
    ? leadingArcDash(stageTotal, stageDone + 1)
    : null;

  return {
    tone,
    stageTotal,
    stageDone,
    segmentDashOffset: stageTotal !== null && stageTotal > 1 ? -(SEGMENT_GAP / 2) : 0,
    todoDash,
    todoDoneDash,
    runningTrackDash,
    runningActiveDash,
    runningDoneDash,
    runningDash: runningTrackDash === null ? 'legacy' : runningDoneDash,
    reviewDash: continuousTrackDash(stageTotal),
    reviewDoneDash: leadingArcDash(stageTotal, stageDone),
  };
}

function todoRingDash(stageTotal: number | null): string | null {
  if (stageTotal === null || stageTotal > MAX_SEGMENTS) {
    return null;
  }
  if (stageTotal === 1) {
    return `${RING_CIRCUMFERENCE.toFixed(2)} 0`;
  }
  const segment = (RING_CIRCUMFERENCE - SEGMENT_GAP * stageTotal) / stageTotal;
  if (segment <= 0.6) {
    return null;
  }
  return `${segment.toFixed(2)} ${SEGMENT_GAP}`;
}

function todoDoneRingDash(
  stageTotal: number | null,
  stageDone: number,
  todoDash: string | null,
): string | null {
  if (todoDash === null || stageTotal === null || stageDone <= 0) {
    return null;
  }
  if (stageDone >= stageTotal) {
    return todoDash;
  }
  const segment = (RING_CIRCUMFERENCE - SEGMENT_GAP * stageTotal) / stageTotal;
  const segStr = segment.toFixed(2);
  const parts: string[] = [];
  for (let i = 0; i < stageDone; i += 1) {
    parts.push(segStr);
    parts.push(i < stageDone - 1 ? String(SEGMENT_GAP) : RING_CIRCUMFERENCE.toFixed(2));
  }
  return parts.join(' ');
}

function continuousTrackDash(stageTotal: number | null): string | null {
  if (stageTotal === null || stageTotal > MAX_SEGMENTS) {
    return null;
  }
  return `${RING_CIRCUMFERENCE.toFixed(2)} 0`;
}

/**
 * 前 `count` 段的连续弧长 `stroke-dasharray`（各段无缝连接，用于验收态与进行中态）。
 */
function leadingArcDash(stageTotal: number | null, count: number): string | null {
  if (stageTotal === null || stageTotal > MAX_SEGMENTS || count <= 0) {
    return null;
  }
  if (count >= stageTotal) {
    return `${RING_CIRCUMFERENCE.toFixed(2)} 0`;
  }
  const arc = RING_CIRCUMFERENCE * (count / stageTotal);
  return `${arc.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`;
}
