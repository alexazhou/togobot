import { computed, ref, watch } from 'vue';
import { backupDatabase, getTeamPresetExport } from '../../api';
import { teams } from '../../teamStore';
import { saveTextFile } from '../../utils/platform';

export function buildTeamPresetFileName(teamName: string): string {
  const baseName = teamName.trim().replace(/[\\/:*?"<>|]/g, '_') || 'team_preset';
  return `${baseName}.json`;
}

/**
 * 跨端共享系统维护状态（数据库备份与团队预设 JSON 导出）。
 */
export function useSystemMaintenance() {
  const isBackingUp = ref(false);
  const isExporting = ref(false);
  const selectedExportTeamId = ref<number | null>(null);

  const canExport = computed(() => selectedExportTeamId.value !== null && !isExporting.value);

  watch(
    () => teams.value.map((team) => team.id),
    (teamIds) => {
      if (!teamIds.length) {
        selectedExportTeamId.value = null;
        return;
      }
      if (selectedExportTeamId.value === null || !teamIds.includes(selectedExportTeamId.value)) {
        selectedExportTeamId.value = teamIds[0] ?? null;
      }
    },
    { immediate: true },
  );

  async function runBackupDatabase(): Promise<
    { ok: true; fileName: string } | { ok: false; error: unknown }
  > {
    if (isBackingUp.value) {
      return { ok: false, error: new Error('Backup already in progress') };
    }
    isBackingUp.value = true;
    try {
      const result = await backupDatabase();
      return { ok: true, fileName: result.backup_file_name };
    } catch (error) {
      console.error('[useSystemMaintenance] backup database failed', error);
      return { ok: false, error };
    } finally {
      isBackingUp.value = false;
    }
  }

  async function runExportTeamPreset(): Promise<
    | { ok: true; fileName: string }
    | { ok: false; cancelled: true; fileName: string }
    | { ok: false; cancelled: false; error: unknown }
  > {
    const targetTeamId = selectedExportTeamId.value;
    if (isExporting.value || targetTeamId === null) {
      return { ok: false, cancelled: true, fileName: '' };
    }
    const targetTeam = teams.value.find((team) => team.id === targetTeamId) ?? null;
    if (!targetTeam) {
      return { ok: false, cancelled: true, fileName: '' };
    }

    isExporting.value = true;
    try {
      const teamPreset = await getTeamPresetExport(targetTeamId);
      const fileName = buildTeamPresetFileName(teamPreset.name || targetTeam.name || '');
      const saved = await saveTextFile(fileName, `${JSON.stringify(teamPreset, null, 2)}\n`);
      if (saved === null) {
        return { ok: false, cancelled: true, fileName };
      }
      return { ok: true, fileName };
    } catch (error) {
      console.error('[useSystemMaintenance] export team preset failed', error);
      return { ok: false, cancelled: false, error };
    } finally {
      isExporting.value = false;
    }
  }

  return {
    isBackingUp,
    isExporting,
    selectedExportTeamId,
    canExport,
    runBackupDatabase,
    runExportTeamPreset,
  };
}
