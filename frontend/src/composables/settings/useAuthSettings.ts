import { computed, ref } from 'vue';
import {
  generateAuthToken,
  getAuthConfig,
  updateAuthConfig,
  type AuthConfig,
} from '../../api';
import { authEnabled } from '../../appUiState';
import { applyAuthConfigState } from '../useAuthSession';
import { startRealtimeClient, stopRealtimeClient } from '../../realtime/wsClient';

/**
 * 访问认证（#636）：跨端共享的「读取 / 生成口令 / 保存」状态与接口。
 *
 * PC `AdvancedSettingsSection.vue` 与手机 `AdvancedPanel.vue` 共用这一份逻辑，
 * 接口按后端 #635 的契约：
 * - `GET /system/auth.json` → `{enabled, token}`（当前落库值，进页面时拉一次）；
 * - `POST /system/auth.json` `{enabled, token}` → 保存并**立即生效**；
 * - `POST /system/auth/generate_token.json` → `{token}`（**只返回不落库**，填进输入框，
 *   用户点保存才生效——不能"点了生成就算改完密码"）。
 *
 * 保存成功后的三件必做事（缺一件就会出现「保存完自己反而 401」）：
 * 1. `authEnabled`（WS 握手依据）跟上；
 * 2. `applyAuthConfigState`：本地 token 写进 `authStore`（关闭时清掉）、
 *    `authRequired/authenticated` 对齐（`useAuthSession` 的同一份状态）；
 * 3. 重启实时连接：旧连接是拿旧 token 建立的，必须用新 token 重新握手。
 */
export type AuthSettingsLoadResult = { ok: true } | { ok: false; error: unknown };

export type AuthSettingsSaveResult =
  | { ok: true; config: AuthConfig }
  | { ok: false; error: unknown }
  | { ok: false; validation: 'token_required' };

export type AuthTokenGenerateResult = { ok: true; token: string } | { ok: false; error: unknown };

export function useAuthSettings() {
  /** `GET /system/auth.json` 进行中 */
  const loading = ref(false);
  /** 已成功读到后端当前配置（读不到时不允许保存，避免凭猜测覆盖） */
  const loaded = ref(false);
  const saving = ref(false);
  const generating = ref(false);
  /** 表单：是否开启访问控制 */
  const enabled = ref(false);
  /** 表单：口令（默认掩码，可切换可见/可复制；仅点保存才落库） */
  const token = ref('');
  const savedEnabled = ref(false);
  const savedToken = ref('');

  /** 开启但口令为空：前端先拦（禁用保存 + 行内提示），不把后端 400 丢给用户看。 */
  const tokenMissing = computed(() => enabled.value && token.value.trim().length === 0);
  const isDirty = computed(() => enabled.value !== savedEnabled.value || token.value.trim() !== savedToken.value);
  const canSave = computed(() => loaded.value && !loading.value && !saving.value && !tokenMissing.value && isDirty.value);

  async function load(): Promise<AuthSettingsLoadResult> {
    if (loading.value) {
      return { ok: false, error: new Error('Auth config load already in progress') };
    }
    loading.value = true;
    try {
      const config = await getAuthConfig();
      const nextEnabled = config.enabled === true;
      const nextToken = typeof config.token === 'string' ? config.token : '';
      enabled.value = nextEnabled;
      token.value = nextToken;
      savedEnabled.value = nextEnabled;
      savedToken.value = nextToken.trim();
      loaded.value = true;
      return { ok: true };
    } catch (error) {
      console.error('[useAuthSettings] load auth config failed', error);
      return { ok: false, error };
    } finally {
      loading.value = false;
    }
  }

  /** 生成随机口令：**只填进输入框**，不落库、不改开关。 */
  async function generate(): Promise<AuthTokenGenerateResult> {
    if (generating.value) {
      return { ok: false, error: new Error('Auth token generation already in progress') };
    }
    generating.value = true;
    try {
      const result = await generateAuthToken();
      const next = typeof result.token === 'string' ? result.token : '';
      token.value = next;
      return { ok: true, token: next };
    } catch (error) {
      console.error('[useAuthSettings] generate auth token failed', error);
      return { ok: false, error };
    } finally {
      generating.value = false;
    }
  }

  async function save(): Promise<AuthSettingsSaveResult> {
    if (saving.value) {
      return { ok: false, error: new Error('Auth config save already in progress') };
    }
    const normalized = token.value.trim();
    if (enabled.value && !normalized) {
      return { ok: false, validation: 'token_required' };
    }

    saving.value = true;
    try {
      const config = await updateAuthConfig({ enabled: enabled.value, token: normalized });
      const nextEnabled = config.enabled === true;
      const nextToken = typeof config.token === 'string' ? config.token : normalized;
      enabled.value = nextEnabled;
      token.value = nextToken;
      savedEnabled.value = nextEnabled;
      savedToken.value = nextToken.trim();

      // 后端保存即生效：本地必须立刻跟上（否则下一笔请求自己就 401、WS 还拿旧 token）。
      authEnabled.value = nextEnabled;
      applyAuthConfigState(nextEnabled, nextToken);
      stopRealtimeClient();
      startRealtimeClient();

      return { ok: true, config: { enabled: nextEnabled, token: nextToken } };
    } catch (error) {
      console.error('[useAuthSettings] save auth config failed', error);
      return { ok: false, error };
    } finally {
      saving.value = false;
    }
  }

  return {
    loading,
    loaded,
    saving,
    generating,
    enabled,
    token,
    tokenMissing,
    canSave,
    load,
    generate,
    save,
  };
}
