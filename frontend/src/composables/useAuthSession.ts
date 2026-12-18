import { ref, watch } from 'vue';
import { showTokenDialog } from '../appUiState';
import { clearToken, getToken, setToken } from '../authStore';
import { t } from '../i18n';
import { stopRealtimeClient } from '../realtime/wsClient';
import { loadTeams } from '../teamStore';
import { fetchAndApplySystemStatus } from './useSystemStatusBootstrap';

const authRequired = ref(false);
const authenticated = ref(false);
const checking = ref(true);
const busy = ref(false);
const message = ref('');

let restored = false;

/**
 * `api/client.ts` 对 401 固定抛出 `new Error('Auth required')`：
 * 只有这一种才是 token 本身无效/过期；断网、超时、5xx 均不能清理本地 token。
 */
export function isAuthRequiredError(error: unknown): boolean {
  return error instanceof Error && error.message === 'Auth required';
}

function readableAuthError(error: unknown): string {
  return isAuthRequiredError(error) ? t('auth.tokenError') : t('error.cannotConnectTitle');
}

async function verifyToken(token: string): Promise<boolean> {
  setToken(token);
  try {
    await loadTeams();
    authenticated.value = true;
    message.value = '';
    return true;
  } catch (error) {
    authenticated.value = false;
    message.value = readableAuthError(error);
    if (isAuthRequiredError(error)) {
      clearToken();
    }
    return false;
  }
}

/**
 * #636：在「高级设置 → 访问认证」保存成功（后端立即生效）后，把本地会话状态与 token 对齐新配置。
 *
 * 不这样做的后果就是「自己把自己踢下线」：设置页保存 `enabled=true` + 新口令后，本地还留着
 * 旧口令（或没有口令）⇒ 下一笔请求 401、WS 断线重连一直带着失效 token。
 * - 开启：`setToken(新口令)`，并要求鉴权（`authRequired=true`）、视为已认证；
 * - 关闭：不再要求 token（清掉本地口令），会话保持已认证；
 * - 顺手收起 Token 弹窗（旧口令失效后弹的那张已无意义）。
 *
 * WS 重连由调用方（`useAuthSettings`）在写完之后触发；本函数只管状态与本地 token。
 */
export function applyAuthConfigState(enabled: boolean, token: string): void {
  authRequired.value = enabled;
  authenticated.value = true;
  message.value = '';
  showTokenDialog.value = false;
  if (enabled) {
    setToken(token);
  } else {
    clearToken();
  }
}

/**
 * 跨端共享 Token 鉴权会话状态机（同时服务手机端全屏登录页与 PC 端 Token 弹窗）。
 */
export function useAuthSession() {
  async function restore(): Promise<void> {
    if (restored) {
      return;
    }
    restored = true;
    checking.value = true;
    message.value = '';

    let status;
    try {
      status = await fetchAndApplySystemStatus({ enableQuickInit: false });
    } catch {
      checking.value = false;
      message.value = t('error.cannotConnectTitle');
      return;
    }

    authRequired.value = status.auth_enabled ?? false;

    if (!authRequired.value) {
      authenticated.value = true;
      checking.value = false;
      return;
    }

    const stored = getToken();
    if (!stored) {
      checking.value = false;
      return;
    }

    await verifyToken(stored);
    checking.value = false;
  }

  async function retry(): Promise<void> {
    restored = false;
    await restore();
  }

  async function submitToken(raw: string): Promise<boolean> {
    const token = raw.trim();
    if (!token) {
      message.value = t('auth.tokenRequired');
      return false;
    }

    busy.value = true;
    const ok = await verifyToken(token);
    busy.value = false;
    return ok;
  }

  function signOut(): void {
    clearToken();
    authenticated.value = false;
    message.value = '';
    stopRealtimeClient();
  }

  function watchAuthExpiry(): void {
    watch(showTokenDialog, (visible) => {
      if (!visible || busy.value || !authRequired.value) {
        return;
      }
      authenticated.value = false;
      message.value = t('auth.tokenError');
    });
  }

  return {
    authRequired,
    authenticated,
    checking,
    busy,
    message,
    restore,
    retry,
    submitToken,
    signOut,
    watchAuthExpiry,
  };
}
