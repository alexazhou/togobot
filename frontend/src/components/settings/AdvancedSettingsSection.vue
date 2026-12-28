<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  autoCheckUpdate,
  bindHost,
  bindPort,
  hasUpdate,
  latestVersion,
  releaseUrl,
  appVersion,
  showGlobalSuccessToast,
  showGlobalRequestError,
} from '../../appUiState';
import { updateSystemConfig } from '../../api';
import { useUpdateSettings } from '../../composables/settings/useUpdateSettings';
import { useAuthSettings } from '../../composables/settings/useAuthSettings';
import PasswordInput from '../ui/PasswordInput.vue';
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

type AdvancedTabKey = 'auth' | 'updates';
const activeTab = ref<AdvancedTabKey>('auth');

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

/** #780：本次检查明确失败（`ok === false`）——不能显示成「已是最新版本」。 */
const updateCheckFailed = computed(() => lastCheckResult.value?.ok === false);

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

async function handleSaveListen(): Promise<void> {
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
    showGlobalSuccessToast(t('settings.advanced.listen.saved'));
  } catch (error) {
    console.error('[AdvancedSettingsSection] save listen config failed', error);
  } finally {
    listenSaving.value = false;
  }
}
</script>

<template>
  <section id="advanced" class="config-section advanced-section">
    <SettingsBreadcrumb :items="breadcrumbItems" @navigate="emit('navigateBreadcrumb', $event)" />

    <div class="advanced-tabs" role="tablist" :aria-label="t('settings.advanced.title')">
      <button
        type="button"
        role="tab"
        class="advanced-tab-btn"
        :class="{ active: activeTab === 'auth' }"
        :aria-selected="activeTab === 'auth'"
        data-test="advanced-tab-auth"
        @click="activeTab = 'auth'"
      >{{ t('settings.advanced.auth.title') }}</button>
      <button
        type="button"
        role="tab"
        class="advanced-tab-btn"
        :class="{ active: activeTab === 'updates' }"
        :aria-selected="activeTab === 'updates'"
        data-test="advanced-tab-updates"
        @click="activeTab = 'updates'"
      >{{ t('settings.advanced.tabs.updates') }}</button>
    </div>

    <!-- 访问控制（第 1 页）：访问认证 + 服务监听 -->
    <div v-show="activeTab === 'auth'" class="advanced-tab-group" role="tabpanel">
      <section class="advanced-panel panel">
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

          <div v-if="authEnabledModel" class="advanced-auth-field" data-test="auth-token-field">
            <label class="advanced-row-label" for="settings-auth-token">
              {{ t('settings.advanced.auth.token') }}
            </label>
            <div class="advanced-auth-token-row">
              <PasswordInput
                id="settings-auth-token"
                v-model="authToken"
                class="advanced-auth-password"
                input-data-test="auth-token-input"
                input-class="gu-input"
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

      <section class="advanced-panel panel" data-test="listen-panel">
        <h3 class="advanced-auth-title">{{ t('settings.advanced.listen.title') }}</h3>
        <div class="advanced-body">
          <div class="advanced-listen-grid">
            <div class="advanced-auth-field">
              <label class="advanced-row-label" for="settings-listen-host">
                {{ t('settings.advanced.listen.host') }}
              </label>
              <input
                id="settings-listen-host"
                v-model="listenHost"
                type="text"
                class="gu-input"
                data-test="listen-host-input"
                autocomplete="off"
                spellcheck="false"
                :placeholder="t('settings.advanced.listen.hostPlaceholder')"
                :disabled="listenSaving"
              />
              <span v-if="listenHostMissing" class="advanced-auth-warn" data-test="listen-host-required">
                {{ t('settings.advanced.listen.hostRequired') }}
              </span>
            </div>

            <div class="advanced-auth-field advanced-listen-port-field">
              <label class="advanced-row-label" for="settings-listen-port">
                {{ t('settings.advanced.listen.port') }}
              </label>
              <input
                id="settings-listen-port"
                v-model="listenPort"
                type="text"
                inputmode="numeric"
                class="gu-input"
                data-test="listen-port-input"
                autocomplete="off"
                :disabled="listenSaving"
              />
              <span v-if="listenPortInvalid" class="advanced-auth-warn" data-test="listen-port-invalid">
                {{ t('settings.advanced.listen.portInvalid') }}
              </span>
            </div>
          </div>

          <div class="advanced-auth-actions">
            <span class="advanced-row-note">{{ t('settings.advanced.listen.note') }}</span>
            <button
              type="button"
              class="primary-button btn-sm"
              data-test="listen-save"
              :disabled="!canSaveListen"
              @click="handleSaveListen"
            >{{ listenSaving ? t('settings.advanced.auth.saving') : t('settings.advanced.auth.save') }}</button>
          </div>
        </div>
      </section>
    </div>

    <section v-show="activeTab === 'updates'" class="advanced-panel panel" role="tabpanel">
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
              <!-- #780：本次检查失败要看得见（即使之前那次查到过新版本，也照样把失败摆出来） -->
              <template v-if="updateCheckFailed">
                · <span
                  class="update-check-failed"
                  data-test="update-check-failed"
                  :title="lastCheckResult?.error || lastCheckResult?.error_code || ''"
                >{{ t('settings.advanced.checkFailed') }}</span>
              </template>
              <template v-else-if="!hasUpdate && lastCheckResult">
                · {{ t('settings.advanced.upToDate') }}
              </template>            </span>
          </div>
          <div class="advanced-row-actions">
            <button
              type="button"
              class="secondary-button btn-sm"
              data-test="update-check-now"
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
  </section>
</template>

<style scoped>
.advanced-section {
  padding: 12px 0 0;
}

.advanced-tabs {
  display: flex;
  align-items: center;
  gap: 24px;
  border-bottom: 1px solid var(--panel-border);
  margin: 4px 0 16px;
}

.advanced-tab-btn {
  position: relative;
  background: none;
  border: none;
  padding: 10px 2px;
  font-size: 0.88rem;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  transition: color 150ms ease;
}

.advanced-tab-btn:hover {
  color: var(--text-strong);
}

.advanced-tab-btn.active {
  color: var(--accent);
  font-weight: 600;
}

.advanced-tab-btn.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  background: var(--accent);
  border-radius: 2px 2px 0 0;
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

/* #780：检查更新失败提示（用告警色，和「已是最新版本」区分开） */
.update-check-failed {
  color: var(--danger);
  font-weight: 600;
  cursor: help;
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

.advanced-auth-password {
  flex: 1;
  min-width: 0;
}

.advanced-auth-token-row :deep(.gu-input) {
  height: 30px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.78rem;
}

.advanced-tab-group {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.advanced-listen-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 160px;
  gap: 12px;
  align-items: start;
}

.advanced-listen-grid .gu-input {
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
