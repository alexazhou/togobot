import { computed, onMounted, ref } from 'vue';
import { getSkills } from '../../api';
import type { SkillInfo } from '../../types';

export function truncateSkillDescription(
  desc: string,
  maxLength: number,
  emptyFallback: string,
  ellipsis = '...',
): string {
  if (!desc) {
    return emptyFallback;
  }
  return desc.length > maxLength ? `${desc.slice(0, maxLength)}${ellipsis}` : desc;
}

/**
 * 跨端共享技能目录列表加载状态（PC `SkillsSettingsSection` 与手机 `SkillsPanel` 共用）。
 */
export function useSkillsCatalog() {
  const skills = ref<SkillInfo[]>([]);
  const isLoading = ref(false);
  const loadError = ref('');

  const hasSkills = computed(() => skills.value.length > 0);

  async function loadSkills(): Promise<boolean> {
    isLoading.value = true;
    loadError.value = '';
    try {
      skills.value = await getSkills();
      return true;
    } catch (error) {
      console.error('[useSkillsCatalog] load skills failed', error);
      loadError.value = error instanceof Error && error.message ? error.message : String(error);
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  onMounted(() => {
    void loadSkills();
  });

  return {
    skills,
    isLoading,
    loadError,
    hasSkills,
    loadSkills,
  };
}
