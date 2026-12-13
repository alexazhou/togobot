import { ref } from 'vue';
import { getRoleTemplates } from '../../api';
import type { RoleTemplateSummary } from '../../types';

export function isSystemRoleTemplateType(type: string | null | undefined): boolean {
  return String(type ?? '').trim().toLowerCase() === 'system';
}

/**
 * 跨端共享角色模板列表拉取状态。
 */
export function useRoleTemplatesAdmin(onLoadFailedMessage: () => string) {
  const templates = ref<RoleTemplateSummary[]>([]);
  const isLoading = ref(false);
  const errorMessage = ref('');

  async function loadTemplates(): Promise<boolean> {
    isLoading.value = true;
    errorMessage.value = '';
    try {
      templates.value = await getRoleTemplates();
      return true;
    } catch (error) {
      console.error('[useRoleTemplatesAdmin] load role templates failed', error);
      errorMessage.value = onLoadFailedMessage();
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  return {
    templates,
    isLoading,
    errorMessage,
    loadTemplates,
  };
}
