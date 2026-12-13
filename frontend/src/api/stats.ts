import { requestJson, withSearch } from './client';

/** Token 用量统计（#480 接口）支持的聚合维度。`day` 是时间序列，其余是排行。 */
export type TokenUsageGroupBy = 'day' | 'team' | 'agent' | 'model';

export const TOKEN_USAGE_GROUP_BY: readonly TokenUsageGroupBy[] = ['day', 'team', 'agent', 'model'];

/** 一个分桶的用量。`legacy_count` = 该桶里「模型归属靠回落得来」的行数（#480 口径）。 */
export interface TokenUsageBucket {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  count: number;
  legacy_count: number;
}

/**
 * 「按模型」格子的归属质量（#548，**仅在 `group_by=model` 时出现**）：
 * - `exact`：该格每一行都带精确模型名；
 * - `inferred`：全部来自历史行按**当前**配置的槽位映射推算（不是当时真实模型）；
 * - `mixed`：精确与推算混在同一格（用 `legacy_count` 说明其中多少次是推算）；
 * - `unresolved`：槽位已删/映射为空/映射到的 provider 不存在，只能标「无法解析」；
 * - `unattributable`：**成员记录已缺失**，无法归属到任何模型。注意 #549 起当前库这一桶已为空
 *   （「`agents.model` 为空」的历史行按默认 primary 归入 `inferred`），前端**不得**为它渲染空壳块。
 *   旧文案「成员已删除」在当前库 0 命中，已废弃。
 */
export type TokenUsageModelStatus = 'exact' | 'inferred' | 'mixed' | 'unresolved' | 'unattributable';

export const TOKEN_USAGE_MODEL_STATUSES: readonly TokenUsageModelStatus[] = [
  'exact',
  'inferred',
  'mixed',
  'unresolved',
  'unattributable',
];

function toModelStatus(value: unknown): TokenUsageModelStatus | undefined {
  return typeof value === 'string' && (TOKEN_USAGE_MODEL_STATUSES as readonly string[]).includes(value)
    ? (value as TokenUsageModelStatus)
    : undefined;
}

/** 排行/趋势里的一行；`key` 是维度取值（day 为 `YYYY-MM-DD`，team/agent 为 id，model 为标识）。 */
export interface TokenUsageItem extends TokenUsageBucket {
  key: string | number | null;
  label: string;
  /** 只有 `group_by=model` 的响应带这个字段；其它维度没有「归属质量」这层语义。 */
  status?: TokenUsageModelStatus;
}

/** 区间内被跳过的行：`usage` 缺失 / 非法 / 没有可解析的 token 字段（三分类由后端给）。 */
export interface TokenUsageSkipped {
  rows: number;
  null_usage: number;
  invalid_usage: number;
  no_token_fields: number;
}

export interface TokenUsageFilters {
  team_id: number | null;
  agent_id: number | null;
}

export interface TokenUsageResponse {
  success: boolean;
  group_by: TokenUsageGroupBy;
  /** `YYYY-MM-DD`，含端点。 */
  from: string;
  to: string;
  filters: TokenUsageFilters;
  total: TokenUsageBucket;
  items: TokenUsageItem[];
  skipped: TokenUsageSkipped;
  /** 只在带 items 的查询里出现（用于对账：`rows_scanned == total.count + skipped.rows`）。 */
  rows_scanned?: number;
  elapsed_ms: number;
}

export interface TokenUsageQuery {
  groupBy: TokenUsageGroupBy;
  /** **两个日期都要传**：后端缺省窗口是「最近 30 天」，只传 to 会让 from 落到缺省值上（#480 实测语义）。 */
  from: string;
  to: string;
  teamId?: number | null;
  agentId?: number | null;
}

function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function getTokenUsage(query: TokenUsageQuery): Promise<TokenUsageResponse> {
  const data = await requestJson<Record<string, unknown>>(
    withSearch('/stats/token-usage.json', {
      group_by: query.groupBy,
      from: query.from,
      to: query.to,
      team_id: query.teamId ?? undefined,
      agent_id: query.agentId ?? undefined,
    }),
  );

  const rawTotal = (data.total ?? {}) as Record<string, unknown>;
  const rawSkipped = (data.skipped ?? {}) as Record<string, unknown>;
  const rawFilters = (data.filters ?? {}) as Record<string, unknown>;
  const rawItems = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];

  return {
    success: data.success !== false,
    group_by: (String(data.group_by ?? query.groupBy) as TokenUsageGroupBy),
    from: String(data.from ?? query.from),
    to: String(data.to ?? query.to),
    filters: {
      team_id: rawFilters.team_id === null || rawFilters.team_id === undefined ? null : toNumber(rawFilters.team_id),
      agent_id: rawFilters.agent_id === null || rawFilters.agent_id === undefined ? null : toNumber(rawFilters.agent_id),
    },
    total: {
      prompt_tokens: toNumber(rawTotal.prompt_tokens),
      completion_tokens: toNumber(rawTotal.completion_tokens),
      total_tokens: toNumber(rawTotal.total_tokens),
      count: toNumber(rawTotal.count),
      legacy_count: toNumber(rawTotal.legacy_count),
    },
    items: rawItems.map((item) => ({
      key: (item.key ?? null) as string | number | null,
      label: String(item.label ?? ''),
      prompt_tokens: toNumber(item.prompt_tokens),
      completion_tokens: toNumber(item.completion_tokens),
      total_tokens: toNumber(item.total_tokens),
      count: toNumber(item.count),
      legacy_count: toNumber(item.legacy_count),
      // 未知取值一律当「没有 status」处理（不猜、不把它误当精确值标记出来）。
      status: toModelStatus(item.status),
    })),
    skipped: {
      rows: toNumber(rawSkipped.rows),
      null_usage: toNumber(rawSkipped.null_usage),
      invalid_usage: toNumber(rawSkipped.invalid_usage),
      no_token_fields: toNumber(rawSkipped.no_token_fields),
    },
    rows_scanned: data.rows_scanned === undefined ? undefined : toNumber(data.rows_scanned),
    elapsed_ms: toNumber(data.elapsed_ms),
  };
}
