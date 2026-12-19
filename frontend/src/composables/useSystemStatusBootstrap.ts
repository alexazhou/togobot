import { getSystemStatus, type SystemStatus } from '../api';
import {
  appVersion,
  authEnabled,
  autoCheckUpdate,
  bindHost,
  bindPort,
  darkTheme,
  lightTheme,
  setGlobalRequestErrorAutoDismiss,
  showQuickInit,
  updateScheduleState,
} from '../appUiState';
import { normalizeDarkTheme, normalizeLightTheme } from '../theme/presets';
import { setFrontendLogBridgeEnabled } from '../utils/frontendLogBridge';

export interface SystemStatusBootstrapOptions {
  /** 是否在未初始化时弹出桌面端一键初始化向导（手机端无此模态，传 false）。 */
  enableQuickInit?: boolean;
}

/**
 * 将 `/system/status.json` 的权威状态一次性同步至全局状态与调试桥（PC 与手机端同源）。
 */
export function applySystemStatusSnapshot(
  status: Partial<SystemStatus>,
  options?: SystemStatusBootstrapOptions,
): void {
  if (options?.enableQuickInit) {
    showQuickInit.value = !status.initialized;
  }
  authEnabled.value = status.auth_enabled ?? false;
  updateScheduleState(status.schedule_state ?? '', status.not_running_reason ?? '');
  if (typeof status.development_mode === 'boolean') {
    setGlobalRequestErrorAutoDismiss(status.development_mode ? null : 5000);
  }
  if (typeof status.version === 'string') {
    appVersion.value = status.version;
  }
  if (typeof status.auto_check_update === 'boolean') {
    autoCheckUpdate.value = status.auto_check_update;
  }
  if (typeof status.bind_host === 'string' && status.bind_host.trim()) {
    bindHost.value = status.bind_host.trim();
  }
  if (typeof status.bind_port === 'number' && Number.isFinite(status.bind_port)) {
    bindPort.value = status.bind_port;
  }
  if (status.light_theme !== undefined) {
    lightTheme.value = normalizeLightTheme(status.light_theme);
  }
  if (status.dark_theme !== undefined) {
    darkTheme.value = normalizeDarkTheme(status.dark_theme);
  }
  if (typeof status.frontend_debug === 'boolean') {
    setFrontendLogBridgeEnabled(status.frontend_debug === true);
  }
}

export async function fetchAndApplySystemStatus(
  options?: SystemStatusBootstrapOptions,
): Promise<SystemStatus> {
  const status = await getSystemStatus();
  applySystemStatusSnapshot(status, options);
  return status;
}
