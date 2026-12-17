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
 * 数据来自列表接口补的只读派生字段 `stage_total` / `stage_done`（节点链条数 /
 * 其中 `APPROVED` 的条数，**不含「创建」节点**——创建是工作流图里合成的节点，
 * 不在 `agent_task_stages` 里，Operator 也明说创建节点不算）。
 *
 * 拿不到（老后端 / 该任务缺链 ⇒ `stage_total` 缺省或 0）时**回退旧样式**：
 * 未开始仍是「3.4 3.2」的虚线圆、进行中仍是 70% 弧。不能把「不知道节点数」
 * 当成「0 段」——那会画出一个空环，比旧样式更糟。
 * ------------------------------------------------------------------------- */
export const RING_RADIUS = 9.6;
export const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** 分段之间沿圆周留的缝（长度，含两端 round 线帽消耗 ≈ 1.7）。 */
export const SEGMENT_GAP = 3.4;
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
  todoDash: string | null;
  /**
   * 进行中（tone=running）的进度弧 `stroke-dasharray`。
   * - `null` ⇒ 一个弧都不画：0% 只留底环（不能画 0 长度的 dash，round 线帽会画出一个小点）；
   * - `'legacy'` ⇒ 拿不到节点数，回退旧的 70% 弧；
   * - 100% ⇒ 整环。
   */
  runningDash: string | null;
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

  return {
    tone,
    stageTotal,
    stageDone,
    todoDash: todoRingDash(stageTotal),
    runningDash: runningArcDash(stageTotal, stageDone),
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

function runningArcDash(stageTotal: number | null, stageDone: number): string | null {
  if (stageTotal === null) {
    return 'legacy';
  }
  const ratio = stageDone / stageTotal;
  if (ratio <= 0) {
    return null;
  }
  if (ratio >= 1) {
    return `${RING_CIRCUMFERENCE.toFixed(2)} 0`;
  }
  return `${(RING_CIRCUMFERENCE * ratio).toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`;
}
