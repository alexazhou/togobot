import { requestJson } from './client';

export interface SystemStatus {
  initialized: boolean;
  auth_enabled?: boolean;
  default_llm_server?: string;
  message?: string;
  schedule_state?: 'STOPPED' | 'BLOCKED' | 'RUNNING' | 'stopped' | 'blocked' | 'running';
  not_running_reason?: string;
  language?: string;
  development_mode?: boolean;
  version?: string;
  auto_check_update?: boolean;
  light_theme?: string;
  dark_theme?: string;
  bind_host?: string;
  bind_port?: number;
  /** 后端是否打开了前端日志开关（TOGOSPACE_FRONTEND_DEBUG），决定是否经 ws 转发日志。 */
  frontend_debug?: boolean;
}

export async function checkSystemStatus(): Promise<{ initialized: boolean }> {
  return await requestJson<{ initialized: boolean }>('/system/status.json');
}

export async function getSystemStatus(): Promise<SystemStatus> {
  return requestJson<SystemStatus>('/system/status.json');
}

export async function resumeSchedule(): Promise<{
  status: string;
  schedule_state: 'STOPPED' | 'BLOCKED' | 'RUNNING' | 'stopped' | 'blocked' | 'running';
  not_running_reason?: string;
}> {
  return requestJson('/system/schedule/resume.json', {
    method: 'POST',
  });
}

export async function backupDatabase(): Promise<{
  status: string;
  backup_path: string;
  backup_file_name: string;
}> {
  return requestJson('/system/database/backup.json', {
    method: 'POST',
  });
}

export interface UpdateCheckResult {
  /**
   * 后端判定「这次检查是否真的查成了」。`false` = 没查成（网络 / 证书 / 限流 / 解析失败），
   * 此时 `has_update` 不是「已是最新」的意思，界面必须给失败提示（#780）。
   * 缺省（旧后端 / 测试替身）按成功处理。
   */
  ok?: boolean;
  has_update: boolean;
  current_version: string;
  latest_version: string;
  release_url: string;
  release_notes: string;
  /** `ok === false` 时的机器可读原因：network_error / rate_limited / http_error / parse_error。 */
  error_code?: string;
  /** `ok === false` 时的原始错误文本（给日志/排查用，不直接展示给用户）。 */
  error?: string;
}

export async function checkUpdate(force = false): Promise<UpdateCheckResult> {
  const qs = force ? '?force=true' : '';
  return requestJson<UpdateCheckResult>(`/system/check_update.json${qs}`);
}

export interface SystemConfigUpdatePayload {
  auto_check_update?: boolean;
  light_theme?: string;
  dark_theme?: string;
  bind_host?: string;
  bind_port?: number;
}

export interface SystemConfigUpdateResult {
  auto_check_update: boolean;
  light_theme: string;
  dark_theme: string;
  bind_host?: string;
  bind_port?: number;
}

export async function updateSystemConfig(payload: SystemConfigUpdatePayload): Promise<SystemConfigUpdateResult> {
  return requestJson('/system/update_config.json', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 访问认证配置：
 * - `GET /system/auth.json` → `{enabled, token}`（当前落库值）
 * - `POST /system/auth.json` `{enabled, token}` → 保存并立即生效；`enabled=true` 时 token 必须非空
 * - `POST /system/auth/generate_token.json` → `{token}`（**只返回，不落库**，由用户点保存才生效）
 */
export interface AuthConfig {
  enabled: boolean;
  token: string;
}

export async function getAuthConfig(): Promise<AuthConfig> {
  return requestJson<AuthConfig>('/system/auth.json');
}

export async function updateAuthConfig(payload: AuthConfig): Promise<AuthConfig> {
  return requestJson<AuthConfig>('/system/auth.json', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function generateAuthToken(): Promise<{ token: string }> {
  return requestJson<{ token: string }>('/system/auth/generate_token.json', {
    method: 'POST',
  });
}
