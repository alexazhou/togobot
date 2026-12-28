<script setup lang="ts">
/**
 * 设置面板 ·「高级」（#512，对齐 PC `AdvancedSettingsSection.vue`）。
 *
 * PC 上这一屏是：**自动检查更新**开关 + **立即检查**按钮 + 有更新时给下载链接，
 * 外加当前版本号。这里保持同一套能力，数据源也同一个（`appUiState` 的
 * `autoCheckUpdate` / `appVersion` / `hasUpdate` / `latestVersion` / `releaseUrl`
 * + `api.checkUpdate` / `api.updateSystemConfig`）。
 *
 * #636 新增「访问认证」分区（对齐 PC 同名区块，同一份 `useAuthSettings`）：
 * 开关 + 口令输入 + 「生成随机口令」（只填不落库）+ 复制 + 保存。保存成功后由 composable
 * 写 `authStore` / 会话状态并重连 WS —— 不做的话下一笔请求自己就 401。
 *
 * 两个手机端的差异（都写在这里，便于验收时对得上）：
 * 1. PC 用 `utils/platform.openExternal()` 调系统浏览器；手机端浏览器里 `window.open(url, '_blank')`
 *    就是「新标签页打开」，不需要也没有桌面壳能力可调。
 * 2. PC 是「一行里左边信息、右边按钮 + 开关」；手机端宽度不够横排，改成
 *    「信息行 + 开关行 + 按钮」，按钮撑满一行（触摸目标够大）。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { getSystemStatus, updateSystemConfig } from '../../../../api';
import {
  appVersion,
  autoCheckUpdate,
  bindHost,
  bindPort,
  hasUpdate,
  latestVersion,
  releaseUrl,
} from '../../../../appUiState';
import { useUpdateSettings } from '../../../../composables/settings/useUpdateSettings';
import { useAuthSettings } from '../../../../composables/settings/useAuthSettings';
import PasswordInput from '../../../../components/ui/PasswordInput.vue';
import SettingsSection from '../SettingsSection.vue';
import SettingsRow from '../SettingsRow.vue';
import SettingsToggle from '../SettingsToggle.vue';

const { t } = useI18n();

const emit = defineEmits<{
  notify: [message: string, tone?: 'info' | 'success' | 'error'];
  subpageTitle: [title: string];
}>();

type AdvancedSubpage = 'auth' | 'updates' | null;
const subpage = ref<AdvancedSubpage>(null);

function openSubpage(next: Exclude<AdvancedSubpage, null>): void {
  subpage.value = next;
  emit('subpageTitle', next === 'auth' ? t('settings.advanced.auth.title') : t('settings.advanced.tabs.updates'));
}

function handleBack(): boolean {
  if (subpage.value !== null) {
    subpage.value = null;
    emit('subpageTitle', '');
    return true;
  }
  return false;
}

defineExpose({ handleBack });

const {
  toggling,
  checking,
  lastCheckResult: lastCheck,
  setAutoCheckUpdate,
  manualCheckUpdate,
} = useUpdateSettings();

const versionText = computed(() => (appVersion.value ? `v${appVersion.value}` : t('common.notSet')));

const checkResultText = computed(() => {
  if (hasUpdate.value) {
    return t('settings.advanced.updateAvailable', { version: latestVersion.value });
  }
  // #780：本次检查明确失败 → 不能显示成「已是最新版本」
  if (lastCheck.value?.ok === false) {
    return t('settings.advanced.checkFailed');
  }
  return lastCheck.value ? t('settings.advanced.upToDate') : '';
});

async function toggleAutoCheck(next: boolean): Promise<void> {
  const result = await setAutoCheckUpdate(next);
  if (result.ok) {
    emit('notify', t('settings.feedback.saved'));
  } else {
    const reason = result.error instanceof Error && result.error.message ? result.error.message : String(result.error);
    emit('notify', t('settings.feedback.saveFailed', { reason }), 'error');
  }
}

async function checkNow(): Promise<void> {
  const outcome = await manualCheckUpdate();
  if (outcome.ok) {
    emit('notify', outcome.result.has_update
      ? t('settings.advanced.updateAvailable', { version: outcome.result.latest_version })
      : t('settings.advanced.upToDate'));
  } else if (outcome.result) {
    // 后端明确回了「没查成」（ok:false）→ 给失败提示，不冒充「已是最新」
    emit('notify', t('settings.advanced.checkFailed'), 'error');
  } else {
    const reason = outcome.error instanceof Error && outcome.error.message ? outcome.error.message : String(outcome.error);
    emit('notify', t('settings.feedback.refreshFailed', { reason }), 'error');
  }
}

/* ---- #636 访问认证（与 PC `AdvancedSettingsSection` 同一份 composable） ---- */
const {
  loaded: authLoaded,
  loading: authLoading,
  saving: authSaving,
  generating: authGenerating,
  enabled: authEnabledModel,
  token: authToken,
  tokenMissing: authTokenMissing,
  canSave: authCanSave,
  load: loadAuthConfig,
  generate: generateAuthTokenValue,
  save: saveAuthConfig,
} = useAuthSettings();
const authLoadFailed = ref(false);

async function loadAuth(): Promise<void> {
  const result = await loadAuthConfig();
  authLoadFailed.value = !result.ok;
}

async function copyAuthToken(): Promise<void> {
  const value = authToken.value.trim();
  if (!value) {
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    emit('notify', t('settings.advanced.auth.copied'));
  } catch (error) {
    console.error('[mobile][settings] copy auth token failed', error);
    emit('notify', t('settings.advanced.auth.copyFailed'), 'error');
  }
}

async function generateAuthTokenAction(): Promise<void> {
  const result = await generateAuthTokenValue();
  if (!result.ok) {
    const reason = result.error instanceof Error && result.error.message ? result.error.message : String(result.error);
    emit('notify', t('settings.advanced.auth.generateFailed', { reason }), 'error');
  }
}

async function saveAuth(): Promise<void> {
  const result = await saveAuthConfig();
  if (result.ok) {
    emit('notify', t('settings.advanced.auth.saved'));
  } else if ('validation' in result) {
    emit('notify', t('settings.advanced.auth.tokenRequired'), 'error');
  } else {
    const reason = result.error instanceof Error && result.error.message ? result.error.message : String(result.error);
    emit('notify', t('settings.feedback.saveFailed', { reason }), 'error');
  }
}

/* ---- 服务监听（与 PC `AdvancedSettingsSection` 对齐） ---- */
const listenHost = ref(bindHost.value);
const listenPort = ref(String(bindPort.value));
const listenSaving = ref(false);

watch(bindHost, (val) => {
  listenHost.value = val;
});
watch(bindPort, (val) => {
  listenPort.value = String(val);
});

const normalizedListenHost = computed(() => listenHost.value.trim());
const parsedListenPort = computed(() => {
  const raw = listenPort.value.trim();
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : null;
});
const listenHostMissing = computed(() => normalizedListenHost.value.length === 0);
const listenPortInvalid = computed(() => parsedListenPort.value === null);
const listenDirty = computed(
  () => normalizedListenHost.value !== bindHost.value || parsedListenPort.value !== bindPort.value,
);
const canSaveListen = computed(
  () => !listenSaving.value && !listenHostMissing.value && !listenPortInvalid.value && listenDirty.value,
);

async function saveListen(): Promise<void> {
  if (!canSaveListen.value || parsedListenPort.value === null) return;
  listenSaving.value = true;
  try {
    const updated = await updateSystemConfig({
      bind_host: normalizedListenHost.value,
      bind_port: parsedListenPort.value,
    });
    bindHost.value =
      typeof updated.bind_host === 'string' && updated.bind_host.trim()
        ? updated.bind_host.trim()
        : normalizedListenHost.value;
    bindPort.value =
      typeof updated.bind_port === 'number' && Number.isFinite(updated.bind_port)
        ? updated.bind_port
        : parsedListenPort.value;
    emit('notify', t('settings.advanced.listen.saved'));
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : String(error);
    emit('notify', t('settings.feedback.saveFailed', { reason }), 'error');
  } finally {
    listenSaving.value = false;
  }
}

onMounted(async () => {
  void loadAuth();
  if (appVersion.value) {
    return;
  }
  try {
    const status = await getSystemStatus();
    appVersion.value = status.version ?? '';
    if (typeof status.auto_check_update === 'boolean') {
      autoCheckUpdate.value = status.auto_check_update;
    }
    if (typeof status.bind_host === 'string' && status.bind_host.trim()) {
      bindHost.value = status.bind_host.trim();
    }
    if (typeof status.bind_port === 'number' && Number.isFinite(status.bind_port)) {
      bindPort.value = status.bind_port;
    }
  } catch {
    // ignore
  }
});

/** 手机端浏览器里新标签页打开；`noopener` 防止被打开页拿到 `window.opener`。 */
function openRelease(): void {
  if (!releaseUrl.value || typeof window === 'undefined') {
    return;
  }
  window.open(releaseUrl.value, '_blank', 'noopener,noreferrer');
}
</script>

<template>
  <div class="mx-stack">
    <!-- 一级菜单：访问控制 / 系统更新 -->
    <SettingsSection v-if="subpage === null">
      <div class="mx-panel-block">
        <SettingsRow
          icon="auth"
          :label="t('settings.advanced.auth.title')"
          :value="authLoaded ? (authEnabledModel ? t('settings.advanced.auth.enabled') : t('settings.advanced.auth.disabled')) : ''"
          data-test="mx-advanced-row-auth"
          @select="openSubpage('auth')"
        />
        <SettingsRow
          icon="version"
          :label="t('settings.advanced.tabs.updates')"
          :value="versionText"
          data-test="mx-advanced-row-updates"
          @select="openSubpage('updates')"
        />
      </div>
    </SettingsSection>

    <!-- 二级页：访问控制（访问认证 + 服务监听） -->
    <template v-else-if="subpage === 'auth'">
      <SettingsSection :title="t('settings.advanced.auth.enable')">
      <div class="mx-panel-block">
          <div class="mx-panel-line">
            <div class="mx-panel-line__text">
              <span class="mx-panel-line__label">{{ t('settings.advanced.auth.enable') }}</span>
              <span class="mx-panel-line__note">{{ t('settings.advanced.auth.enableNote') }}</span>
            </div>
            <SettingsToggle
              :model-value="authEnabledModel"
              :label="t('settings.advanced.auth.enable')"
              :disabled="authSaving || !authLoaded"
              data-test="mx-auth-toggle"
              @update:model-value="(next) => (authEnabledModel = next)"
            />
          </div>

          <template v-if="authEnabledModel">
            <div class="mx-kv-row" data-test="mx-auth-token-field">
              <label class="mx-kv-row__label" for="mx-auth-token">{{ t('settings.advanced.auth.token') }}</label>
              <div class="mx-kv-row__right">
                <PasswordInput
                  id="mx-auth-token"
                  v-model="authToken"
                  class="mx-auth-password-kv"
                  input-data-test="mx-auth-token-input"
                  input-class="mx-kv-row__input"
                  :placeholder="t('settings.advanced.auth.tokenPlaceholder')"
                  :disabled="authSaving || !authLoaded"
                />
              </div>
            </div>
            <div v-if="authTokenMissing" class="mx-auth-warn-row" data-test="mx-auth-token-required">
              {{ t('settings.advanced.auth.tokenRequired') }}
            </div>

            <button
              type="button"
              class="mx-cell-action mx-cell-action--primary"
              data-test="mx-auth-copy"
              :disabled="!authToken.trim()"
              @click="copyAuthToken"
            >{{ t('settings.advanced.auth.copy') }}</button>
            <button
              type="button"
              class="mx-cell-action mx-cell-action--primary"
              data-test="mx-auth-generate"
              :disabled="authGenerating || authSaving || !authLoaded"
              @click="generateAuthTokenAction"
            >{{ authGenerating ? t('settings.advanced.auth.generating') : t('settings.advanced.auth.generate') }}</button>
          </template>

          <div v-if="authLoadFailed" class="mx-inline-error" data-test="mx-auth-load-failed">
            {{ t('settings.advanced.auth.loadFailed') }}
          </div>
          <button
            v-else-if="!authLoaded"
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            data-test="mx-auth-retry"
            :disabled="authLoading"
            @click="loadAuth"
          >
            {{ authLoading ? t('common.loading') : t('settings.feedback.retry') }}
          </button>

          <button
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            data-test="mx-auth-save"
            :disabled="!authCanSave"
            @click="saveAuth"
          >{{ authSaving ? t('settings.advanced.auth.saving') : t('settings.advanced.auth.save') }}</button>
        </div>
      </SettingsSection>

      <SettingsSection :title="t('settings.advanced.listen.title')" :hint="t('settings.advanced.listen.note')">
        <div class="mx-panel-block">
          <label class="mx-kv-row" for="mx-listen-host">
            <span class="mx-kv-row__label">{{ t('settings.advanced.listen.host') }}</span>
            <input
              id="mx-listen-host"
              v-model="listenHost"
              class="mx-kv-row__input mx-kv-mono-input"
              data-test="mx-listen-host-input"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              :placeholder="t('settings.advanced.listen.hostPlaceholder')"
              :disabled="listenSaving"
            />
          </label>
          <div v-if="listenHostMissing" class="mx-auth-warn-row" data-test="mx-listen-host-required">
            {{ t('settings.advanced.listen.hostRequired') }}
          </div>

          <label class="mx-kv-row" for="mx-listen-port">
            <span class="mx-kv-row__label">{{ t('settings.advanced.listen.port') }}</span>
            <input
              id="mx-listen-port"
              v-model="listenPort"
              class="mx-kv-row__input mx-kv-mono-input"
              data-test="mx-listen-port-input"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              :disabled="listenSaving"
            />
          </label>
          <div v-if="listenPortInvalid" class="mx-auth-warn-row" data-test="mx-listen-port-invalid">
            {{ t('settings.advanced.listen.portInvalid') }}
          </div>

          <button
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            data-test="mx-listen-save"
            :disabled="!canSaveListen"
            @click="saveListen"
          >{{ listenSaving ? t('settings.advanced.auth.saving') : t('settings.advanced.auth.save') }}</button>
        </div>
      </SettingsSection>
    </template>

    <!-- 二级页：系统更新 -->
    <SettingsSection v-else-if="subpage === 'updates'" :hint="t('settings.advanced.hint')">
      <div class="mx-panel-block">
        <SettingsRow
          icon="version"
          :label="t('settings.advanced.currentVersion')"
          :value="versionText"
          :interactive="false"
        />

        <div class="mx-panel-line">
          <div class="mx-panel-line__text">
            <span class="mx-panel-line__label">{{ t('settings.advanced.autoCheckUpdate') }}</span>
            <span v-if="checkResultText" class="mx-panel-line__note">{{ checkResultText }}</span>
          </div>
          <SettingsToggle
            :model-value="autoCheckUpdate"
            :label="t('settings.advanced.autoCheckUpdate')"
            :disabled="toggling"
            @update:model-value="toggleAutoCheck"
          />
        </div>

        <button type="button" class="mx-cell-action mx-cell-action--primary" :disabled="checking" @click="checkNow">
          {{ checking ? t('settings.advanced.checking') : t('settings.advanced.checkNow') }}
        </button>
        <button
          v-if="hasUpdate && releaseUrl"
          type="button"
          class="mx-cell-action mx-cell-action--primary"
          @click="openRelease"
        >
          {{ t('settings.advanced.goToDownload') }}
        </button>
      </div>
    </SettingsSection>
  </div>
</template>

<style scoped>
.mx-stack {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mx-kv-mono-input {
  /* 字号走 `.mx-kv-row__input` 的 1rem（16px，iOS 聚焦不放大，见 #522 守卫），这里只换等宽字形。 */
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.mx-auth-password-kv :deep(.ui-password-input__field) {
  padding-right: 32px !important;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.mx-auth-password-kv :deep(.ui-password-input__toggle) {
  right: 0;
}

.mx-auth-warn-row {
  padding: 6px 14px 10px;
  font-size: 0.78rem;
  line-height: 1.4;
  color: var(--state-danger);
}

.mx-auth-hint {
  color: var(--text-tertiary);
  font-size: 0.78rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.mx-auth-warn {
  color: var(--state-danger);
  font-size: 0.78rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
</style>
