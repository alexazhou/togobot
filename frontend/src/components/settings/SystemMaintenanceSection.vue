<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { showGlobalSuccessToast } from '../../appUiState';
import { useSystemMaintenance } from '../../composables/settings/useSystemMaintenance';
import { teams } from '../../teamStore';
import ConfirmDialog from '../ui/ConfirmDialog.vue';
import SettingsBreadcrumb from './SettingsBreadcrumb.vue';
import TeamPresetExportDialog from './TeamPresetExportDialog.vue';
import type { SettingsBreadcrumbItem } from './types';

/**
 * 系统维护段（#399 阶段三-A 第 2 笔）：备份与导出团队预设的确认弹窗、API 调用、文件名生成
 * 全部自持，页面不再持有 `backupDatabase` / `getTeamPresetExport` / `saveTextFile`。
 */
defineProps<{
  breadcrumbItems: SettingsBreadcrumbItem[];
}>();

const emit = defineEmits<{
  navigateBreadcrumb: [key: string];
}>();

const { t } = useI18n();

const {
  isBackingUp,
  isExporting: isExportingTeamPreset,
  selectedExportTeamId,
  runBackupDatabase,
  runExportTeamPreset,
} = useSystemMaintenance();

const backupConfirmOpen = ref(false);
const teamPresetExportDialogOpen = ref(false);

function requestBackupDatabase(): void {
  backupConfirmOpen.value = true;
}

function closeBackupConfirm(): void {
  backupConfirmOpen.value = false;
}

async function handleBackupDatabase(): Promise<void> {
  if (isBackingUp.value) {
    return;
  }

  backupConfirmOpen.value = false;
  const result = await runBackupDatabase();
  if (result.ok) {
    showGlobalSuccessToast(t('settings.maintenance.backupSuccess', { file: result.fileName }));
  }
}

function requestExportTeamPreset(): void {
  if (!teams.value.length) {
    return;
  }
  teamPresetExportDialogOpen.value = true;
}

function closeTeamPresetExportDialog(): void {
  teamPresetExportDialogOpen.value = false;
}

async function handleExportTeamPreset(): Promise<void> {
  teamPresetExportDialogOpen.value = false;
  const result = await runExportTeamPreset();
  if (result.ok) {
    showGlobalSuccessToast(t('settings.maintenance.exportSuccess', { file: result.fileName }));
  }
}
</script>

<template>
  <section id="maintenance" class="config-section maintenance-section">
    <SettingsBreadcrumb :items="breadcrumbItems" @navigate="emit('navigateBreadcrumb', $event)" />

    <section class="maintenance-card-grid">
      <section class="maintenance-panel panel">
        <div class="maintenance-head">
          <div class="maintenance-title-group">
            <h3>{{ t('settings.maintenance.title') }}</h3>
          </div>
          <button
            type="button"
            class="secondary-button"
            :disabled="isBackingUp"
            @click="requestBackupDatabase"
          >
            {{ isBackingUp ? t('settings.maintenance.backingUp') : t('settings.maintenance.backupButton') }}
          </button>
        </div>

        <div class="maintenance-body">
          <p class="maintenance-description">{{ t('settings.maintenance.description') }}</p>
          <p class="maintenance-note">{{ t('settings.maintenance.backupLocation') }}</p>
        </div>
      </section>

      <section class="maintenance-panel panel">
        <div class="maintenance-head">
          <div class="maintenance-title-group">
            <h3>{{ t('settings.maintenance.exportTitle') }}</h3>
          </div>
          <button
            type="button"
            class="secondary-button"
            :disabled="!teams.length"
            @click="requestExportTeamPreset"
          >
            {{ t('settings.maintenance.exportButton') }}
          </button>
        </div>

        <div class="maintenance-body">
          <p class="maintenance-description">{{ t('settings.maintenance.exportDescription') }}</p>
          <p class="maintenance-note">{{ t('settings.maintenance.exportNote') }}</p>
        </div>
      </section>
    </section>

    <ConfirmDialog
      :open="backupConfirmOpen"
      :title="t('settings.maintenance.backupConfirmTitle')"
      :message="t('settings.maintenance.backupConfirmMsg')"
      :confirm-label="t('settings.maintenance.backupConfirmBtn')"
      @close="closeBackupConfirm"
      @confirm="handleBackupDatabase"
    />

    <TeamPresetExportDialog
      :open="teamPresetExportDialogOpen"
      :teams="teams"
      :selected-team-id="selectedExportTeamId"
      :is-exporting="isExportingTeamPreset"
      @close="closeTeamPresetExportDialog"
      @confirm="handleExportTeamPreset"
      @update-selected-team-id="selectedExportTeamId = $event"
    />
  </section>
</template>

<style scoped>
.maintenance-section {
  display: grid;
  gap: 10px;
}

.maintenance-card-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  align-items: start;
}

.maintenance-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border-radius: 16px;
}

.maintenance-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.maintenance-title-group {
  display: grid;
  gap: 2px;
}

.maintenance-title-group h3 {
  margin: 0;
  color: var(--text-primary);
  font-size: 1rem;
}

.maintenance-description,
.maintenance-note {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.84rem;
  line-height: 1.45;
}

.maintenance-note {
  color: var(--text-tertiary);
}

.maintenance-body {
  display: grid;
  gap: 6px;
}
</style>
