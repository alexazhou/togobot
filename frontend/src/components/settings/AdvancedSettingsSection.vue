<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  autoCheckUpdate,
  hasUpdate,
  latestVersion,
  releaseUrl,
  appVersion,
  showGlobalSuccessToast,
  showGlobalRequestError,
} from '../../appUiState';
import { useUpdateSettings } from '../../composables/settings/useUpdateSettings';
import { useAuthSettings } from '../../composables/settings/useAuthSettings';
import ToggleSwitch from '../ui/ToggleSwitch.vue';
import SettingsBreadcrumb from './SettingsBreadcrumb.vue';
import { openExternal } from '../../utils/platform';
import type { SettingsBreadcrumbItem } from './types';

defineProps<{
  breadcrumbItems: SettingsBreadcrumbItem[];
}>();

const emit = defineEmits<{
  navigateBreadcrumb: [key: string];
}>();

const { t } = useI18n();
const {
  checking,
  lastCheckResult,
  toggling,
  setAutoCheckUpdate,
  manualCheckUpdate,
} = useUpdateSettings();

async function handleToggleAutoCheck(): Promise<void> {
  await setAutoCheckUpdate(!autoCheckUpdate.value);
}

async function handleManualCheck(): Promise<void> {
  await manualCheckUpdate();
}

/*
 * 访问认证（#636，Operator 2026-12-19）：开关 + 口令 + 生成随机口令 + 保存。
 * 逻辑全在 `useAuthSettings`（与手机 `AdvancedPanel` 同一份）：保存成功后它会写
 * `authStore` / 会话状态并重连 WS，这里只负责界面与提示。
 */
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

onMounted(() => {
  void loadAuth();
});

async function handleCopyToken(): Promise<void> {
  const value = authToken.value.trim();
  if (!value) {
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    showGlobalSuccessToast(t('settings.advanced.auth.copied'));
  } catch (error) {
    console.error('[AdvancedSettingsSection] copy auth token failed', error);
    showGlobalRequestError({ title: t('settings.advanced.auth.copyFailed'), path: '' });
  }
}

async function handleSaveAuth(): Promise<void> {
  const result = await saveAuthConfig();
  if (result.ok) {
    showGlobalSuccessToast(t('settings.advanced.auth.saved'));
  }
  // 失败：请求层（api/client）已弹既有错误提示；校验不过（开启但口令为空）在按钮上先拦。
}
</script>

<template>
  <section id="advanced" class="config-section advanced-section">
    <SettingsBreadcrumb :items="breadcrumbItems" @navigate="emit('navigateBreadcrumb', $event)" />

    <section class="advanced-panel panel">

      <div class="advanced-body">
        <!-- Combined Check Update row -->
        <div class="advanced-row">
          <div class="advanced-row-info">
            <span class="advanced-row-label">{{ t('settings.advanced.autoCheckUpdate') }}</span>
            <span class="advanced-row-note">
              {{ t('settings.advanced.currentVersion') }}: v{{ appVersion }}
              <template v-if="hasUpdate">
                · {{ t('settings.advanced.updateAvailable', { version: latestVersion }) }}
                <a
                  v-if="releaseUrl"
                  :href="releaseUrl"
                  target="_blank"
                  rel="noopener"
                  class="update-link"
                  @click.prevent="openExternal(releaseUrl)"
                >{{ t('settings.advanced.goToDownload') }}</a>
              </template>
              <template v-else-if="lastCheckResult">
                · {{ t('settings.advanced.upToDate') }}
              </template>
            </span>
          </div>
          <div class="advanced-row-actions">
            <button
              type="button"
              class="secondary-button btn-sm"
              :disabled="checking"
              @click="handleManualCheck"
            >
              {{ checking ? t('settings.advanced.checking') : t('settings.advanced.checkNow') }}
            </button>
            <ToggleSwitch
              variant="inline"
              :checked="autoCheckUpdate"
              :disabled="toggling"
              @toggle="handleToggleAutoCheck"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- #636 访问认证：开关 + 口令（可生成 / 可复制）+ 保存 -->
    <section class="advanced-panel panel advanced-auth-panel">
      <h3 class="advanced-auth-title">{{ t('settings.advanced.auth.title') }}</h3>
      <div class="advanced-body">
        <div class="advanced-row">
          <div class="advanced-row-info">
            <span class="advanced-row-label">{{ t('settings.advanced.auth.enable') }}</span>
            <span class="advanced-row-note">{{ t('settings.advanced.auth.enableNote') }}</span>
          </div>
          <div class="advanced-row-actions">
            <ToggleSwitch
              variant="inline"
              :checked="authEnabledModel"
              :disabled="authSaving || !authLoaded"
              :aria-label="t('settings.advanced.auth.enable')"
              @toggle="(next) => (authEnabledModel = next)"
            />
          </div>
        </div>

        <div class="advanced-auth-field">
          <label class="advanced-row-label" for="settings-auth-token">
            {{ t('settings.advanced.auth.token') }}
          </label>
          <div class="advanced-auth-token-row">
            <input
              id="settings-auth-token"
              v-model="authToken"
              type="text"
              class="gu-input gu-input--flex"
              data-test="auth-token-input"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              :placeholder="t('settings.advanced.auth.tokenPlaceholder')"
              :disabled="authSaving || !authLoaded"
            />
            <button
              type="button"
              class="secondary-button btn-sm"
              data-test="auth-copy"
              :disabled="!authToken.trim()"
              @click="handleCopyToken"
            >{{ t('settings.advanced.auth.copy') }}</button>
            <button
              type="button"
              class="secondary-button btn-sm"
              data-test="auth-generate"
              :disabled="authGenerating || authSaving || !authLoaded"
              @click="generateAuthTokenValue"
            >{{ authGenerating ? t('settings.advanced.auth.generating') : t('settings.advanced.auth.generate') }}</button>
          </div>
          <span v-if="authTokenMissing" class="advanced-auth-warn" data-test="auth-token-required">
            {{ t('settings.advanced.auth.tokenRequired') }}
          </span>
          <span v-else class="advanced-row-note">{{ t('settings.advanced.auth.tokenNote') }}</span>
        </div>

        <div class="advanced-auth-actions">
          <span v-if="authLoadFailed" class="advanced-auth-warn" data-test="auth-load-failed">
            {{ t('settings.advanced.auth.loadFailed') }}
          </span>
          <button
            v-else-if="!authLoaded"
            type="button"
            class="secondary-button btn-sm"
            :disabled="authLoading"
            @click="loadAuth"
          >{{ authLoading ? t('common.loading') : t('settings.feedback.retry') }}</button>
          <span v-else class="advanced-auth-spacer" />
          <button
            type="button"
            class="primary-button btn-sm"
            data-test="auth-save"
            :disabled="!authCanSave"
            @click="handleSaveAuth"
          >{{ authSaving ? t('settings.advanced.auth.saving') : t('settings.advanced.auth.save') }}</button>
        </div>
      </div>
    </section>
  </section>
</template>

<style scoped>
.advanced-section {
  padding: 12px 0 0;
}

.advanced-panel {
  border: 1px solid var(--panel-border);
  border-radius: 14px;
  background: var(--surface-soft);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.advanced-auth-panel {
  margin-top: 12px;
}


.advanced-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.advanced-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.advanced-row-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.advanced-row-label {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text-strong);
}

.advanced-row-note {
  font-size: 0.72rem;
  color: var(--text-secondary);
  line-height: 1.4;
}

.advanced-row-actions {
  display: flex;
  align-items: center;
  gap: 16px;
}

.btn-sm {
  height: 26px;
  min-width: 60px;
  padding: 0 10px;
  font-size: 0.72rem;
}

.update-link {
  color: var(--accent);
  text-decoration: none;
  font-weight: 600;
}

.update-link:hover {
  text-decoration: underline;
}

/* ---- #636 访问认证 ---- */
.advanced-auth-title {
  margin: 0;
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text-strong);
}

.advanced-auth-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.advanced-auth-token-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.advanced-auth-token-row .gu-input {
  height: 30px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.78rem;
}

.advanced-auth-warn {
  font-size: 0.72rem;
  line-height: 1.4;
  color: var(--state-danger);
}

.advanced-auth-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 26px;
}

.advanced-auth-spacer {
  flex: 1;
}
</style>
