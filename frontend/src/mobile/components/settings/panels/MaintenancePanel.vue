<script setup lang="ts">
/**
 * 设置面板 ·「数据维护」（#512，对齐 PC `SystemMaintenanceSection.vue`）。
 *
 * PC 这一屏两件事：**备份数据库**、**导出团队结构 JSON**。能力和 API 完全复用
 * （`api.backupDatabase` / `api.getTeamPresetExport` / `utils/platform.saveTextFile`），
 * 所以与 PC 是同一份数据、同一份导出格式。
 *
 * 手机端的两处形态差异：
 * 1. **确认不用模态**：PC 用 `ConfirmDialog`；手机端做成按钮下方的**内联二次确认**
 *    （点「备份数据库」→ 原地出现「取消 / 开始备份」）。少一层浮层，也避免在 393px 宽里
 *    挤一个带标题正文的对话框。
 * 2. **导出用浏览器的下载**：PC 走 Tauri 的 `save_text_file`（弹系统另存为），
 *    手机浏览器没有这能力。`saveTextFile()` 本身已有非 Tauri 分支（Blob + `<a download>`），
 *    所以这里直接调它，不另写下载逻辑 —— iOS Safari 会提示「下载」或「在新标签打开」。
 */
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSystemMaintenance } from '../../../../composables/settings/useSystemMaintenance';
import { teams } from '../../../../teamStore';
import type { TeamSummary } from '../../../../types';
import { displayName } from '../../../../utils';
import MobileInlineConfirm from '../MobileInlineConfirm.vue';
import SettingsCheckPicker from '../SettingsCheckPicker.vue';
import SettingsSection from '../SettingsSection.vue';

const { t } = useI18n();

const emit = defineEmits<{
  notify: [message: string, tone?: 'info' | 'success' | 'error'];
}>();

const {
  isBackingUp: backingUp,
  isExporting: exporting,
  selectedExportTeamId: selectedTeamId,
  canExport,
  runBackupDatabase,
  runExportTeamPreset,
} = useSystemMaintenance();

// ── 备份 ──
const backupConfirming = ref(false);

function askBackup(): void {
  backupConfirming.value = true;
}

async function confirmBackup(): Promise<void> {
  if (backingUp.value) {
    return;
  }
  const result = await runBackupDatabase();
  if (result.ok) {
    backupConfirming.value = false;
    emit('notify', t('settings.maintenance.backupSuccess', { file: result.fileName }));
  } else {
    const reason = result.error instanceof Error && result.error.message ? result.error.message : String(result.error);
    emit('notify', t('settings.feedback.actionFailed', { reason }), 'error');
  }
}

function teamLabel(team: TeamSummary): string {
  return displayName(team) || String(team.id);
}

const teamPickerOpen = ref(false);

const selectedTeamLabel = computed(() => {
  const found = teams.value.find((team) => team.id === selectedTeamId.value);
  return found ? teamLabel(found) : t('settings.maintenance.exportTeamPlaceholder');
});

async function exportTeam(): Promise<void> {
  const result = await runExportTeamPreset();
  if (result.ok) {
    emit('notify', t('settings.maintenance.exportSuccess', { file: result.fileName }));
    return;
  }
  if (result.cancelled) {
    if (result.fileName) {
      emit('notify', t('settings.feedback.actionFailed', { reason: result.fileName }), 'error');
    }
    return;
  }
  const reason = result.error instanceof Error && result.error.message ? result.error.message : String(result.error);
  emit('notify', t('settings.feedback.actionFailed', { reason }), 'error');
}

function handleBack(): boolean {
  if (teamPickerOpen.value) {
    teamPickerOpen.value = false;
    return true;
  }
  if (backupConfirming.value) {
    backupConfirming.value = false;
    return true;
  }
  return false;
}

defineExpose({ handleBack });
</script>

<template>
  <div class="mx-stack">
    <!-- 备份数据库 -->
    <SettingsSection :title="t('settings.maintenance.title')">
      <div class="mx-panel-block">
        <div class="mx-panel-line mx-panel-line--stack">
          <p class="mx-panel-line__note">{{ t('settings.maintenance.description') }}</p>
          <p class="mx-panel-line__note">{{ t('settings.maintenance.backupLocation') }}</p>
        </div>

        <template v-if="!backupConfirming">
          <button type="button" class="mx-cell-action mx-cell-action--primary" :disabled="backingUp" @click="askBackup">
            {{ backingUp ? t('settings.maintenance.backingUp') : t('settings.maintenance.backupButton') }}
          </button>
        </template>
        <MobileInlineConfirm
          v-else
          :message="t('settings.maintenance.backupConfirmMsg')"
          :confirm-label="backingUp ? t('settings.maintenance.backingUp') : t('settings.maintenance.backupConfirmBtn')"
          :busy="backingUp"
          @confirm="confirmBackup"
          @cancel="backupConfirming = false"
        />
      </div>
    </SettingsSection>

    <!-- 导出团队结构 -->
    <SettingsSection :title="t('settings.maintenance.exportTitle')">
      <div class="mx-panel-block">
        <div class="mx-panel-line mx-panel-line--stack">
          <p class="mx-panel-line__note">{{ t('settings.maintenance.exportDescription') }}</p>
          <p class="mx-panel-line__note">{{ t('settings.maintenance.exportNote') }}</p>
        </div>

        <button
          type="button"
          class="mx-kv-row mx-kv-row--link"
          :disabled="!teams.length || exporting"
          @click="teamPickerOpen = !teamPickerOpen"
        >
          <span class="mx-kv-row__label">{{ t('settings.maintenance.exportTeamLabel') }}</span>
          <span class="mx-kv-row__right">
            <span class="mx-kv-row__value">{{ selectedTeamLabel }}</span>
            <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>

        <SettingsCheckPicker
          v-if="teamPickerOpen && teams.length"
          :options="teams.map((team) => ({ value: String(team.id), label: teamLabel(team) }))"
          :model-value="selectedTeamId !== null ? String(selectedTeamId) : ''"
          :show-cancel="false"
          row-class="mx-maint-pick-row"
          @select="selectedTeamId = Number($event); teamPickerOpen = false"
        />

        <button type="button" class="mx-cell-action mx-cell-action--primary" :disabled="!canExport" @click="exportTeam">
          {{ exporting ? t('settings.maintenance.exporting') : t('settings.maintenance.exportButton') }}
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

.mx-maint-pick-row {
  padding-right: 14px;
}
</style>
