<script setup lang="ts">
/**
 * 设置面板 ·「高级」（#512，对齐 PC `AdvancedSettingsSection.vue`）。
 *
 * PC 上这一屏只有一件事：**自动检查更新**开关 + **立即检查**按钮 + 有更新时给下载链接，
 * 外加当前版本号。这里保持同一套能力，数据源也同一个（`appUiState` 的
 * `autoCheckUpdate` / `appVersion` / `hasUpdate` / `latestVersion` / `releaseUrl`
 * + `api.checkUpdate` / `api.updateSystemConfig`）。
 *
 * 两个手机端的差异（都写在这里，便于验收时对得上）：
 * 1. PC 用 `utils/platform.openExternal()` 调系统浏览器；手机端浏览器里 `window.open(url, '_blank')`
 *    就是「新标签页打开」，不需要也没有桌面壳能力可调。
 * 2. PC 是「一行里左边信息、右边按钮 + 开关」；手机端宽度不够横排，改成
 *    「信息行 + 开关行 + 按钮」，按钮撑满一行（触摸目标够大）。
 */
import { computed, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { getSystemStatus } from '../../../../api';
import { appVersion, autoCheckUpdate, hasUpdate, latestVersion, releaseUrl } from '../../../../appUiState';
import { useUpdateSettings } from '../../../../composables/settings/useUpdateSettings';
import SettingsSection from '../SettingsSection.vue';
import SettingsRow from '../SettingsRow.vue';
import SettingsToggle from '../SettingsToggle.vue';

const { t } = useI18n();

const emit = defineEmits<{
  notify: [message: string, tone?: 'info' | 'success' | 'error'];
}>();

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
  } else {
    const reason = outcome.error instanceof Error && outcome.error.message ? outcome.error.message : String(outcome.error);
    emit('notify', t('settings.feedback.refreshFailed', { reason }), 'error');
  }
}

onMounted(async () => {
  if (appVersion.value) {
    return;
  }
  try {
    const status = await getSystemStatus();
    appVersion.value = status.version ?? '';
    if (typeof status.auto_check_update === 'boolean') {
      autoCheckUpdate.value = status.auto_check_update;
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
  <SettingsSection :hint="t('settings.advanced.hint')">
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
</template>
