import { ref } from 'vue';
import { checkUpdate, updateSystemConfig, type UpdateCheckResult } from '../../api';
import { autoCheckUpdate, hasUpdate, latestVersion, releaseUrl } from '../../appUiState';

/**
 * 跨端共享自动检查更新开关与手动检查更新逻辑（PC `AdvancedSettingsSection` 与手机 `AdvancedPanel` 共用）。
 */
export function useUpdateSettings() {
  const toggling = ref(false);
  const checking = ref(false);
  const lastCheckResult = ref<UpdateCheckResult | null>(null);

  async function setAutoCheckUpdate(next: boolean): Promise<{ ok: true } | { ok: false; error: unknown }> {
    if (toggling.value) {
      return { ok: false, error: new Error('Toggle already in progress') };
    }
    toggling.value = true;
    try {
      const result = await updateSystemConfig({ auto_check_update: next });
      autoCheckUpdate.value = result.auto_check_update;
      return { ok: true };
    } catch (error) {
      console.error('[useUpdateSettings] update auto_check_update failed', error);
      return { ok: false, error };
    } finally {
      toggling.value = false;
    }
  }

  async function manualCheckUpdate(): Promise<
    | { ok: true; result: UpdateCheckResult }
    | { ok: false; error: unknown; result?: UpdateCheckResult }
  > {
    if (checking.value) {
      return { ok: false, error: new Error('Check already in progress') };
    }
    checking.value = true;
    try {
      const result = await checkUpdate(true);
      lastCheckResult.value = result;
      if (result.ok === false) {
        // 后端说这次没查成：不是「已是最新」，也不拿它去覆盖上一次成功拿到的版本信息（#780）
        const reason = result.error || result.error_code || 'update check failed';
        console.warn('[useUpdateSettings] update check failed', reason);
        return { ok: false, error: new Error(reason), result };
      }
      hasUpdate.value = result.has_update;
      latestVersion.value = result.latest_version;
      releaseUrl.value = result.release_url;
      return { ok: true, result };
    } catch (error) {
      console.error('[useUpdateSettings] check update failed', error);
      return { ok: false, error };
    } finally {
      checking.value = false;
    }
  }

  return {
    toggling,
    checking,
    lastCheckResult,
    setAutoCheckUpdate,
    manualCheckUpdate,
  };
}
