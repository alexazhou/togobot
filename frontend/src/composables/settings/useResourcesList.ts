import { computed, onBeforeUnmount, ref } from 'vue';
import { getAgentsByTeamId, listResources, type ResourceItem } from '../../api';
import type { AgentInfo } from '../../types';

export const RESOURCE_PAGE_SIZE = 50;
export const RESOURCE_FILTER_DEBOUNCE_MS = 300;

export const RESOURCE_MIME_FILTER_DEFS = [
  { value: '', labelKey: 'settings.resources.mimeAll' },
  { value: 'image/', labelKey: 'settings.resources.mimeImage' },
  { value: 'text/', labelKey: 'settings.resources.mimeText' },
  { value: 'application/pdf', labelKey: 'settings.resources.mimePdf' },
] as const;

export function resourceFileNameOf(resourcePath: string): string {
  return resourcePath.split('/').pop() || resourcePath;
}

export function formatResourceTimestamp(value: string): string {
  if (!value) {
    return '-';
  }
  return value.replace('T', ' ').slice(0, 19);
}

/**
 * 跨端共享资源列表、成员映射、四维筛选与分页加载状态
 * （PC `ResourcesSettingsSection` 与手机 `ResourcesPanel` 共用）。
 */
export function useResourcesList(options: {
  t: (key: string, params?: Record<string, unknown>) => string;
  debounceMs?: number;
}) {
  const { t } = options;

  const selectedTeamId = ref<number | null>(null);
  const agents = ref<AgentInfo[]>([]);

  const items = ref<ResourceItem[]>([]);
  const total = ref<number | null>(null);
  const hasMore = ref(false);
  const isLoading = ref(false);
  const errorMessage = ref('');

  const prefixFilter = ref('');
  const mimeFilter = ref('');
  const creatorFilter = ref('');
  const keywordFilter = ref('');

  let filterTimer: ReturnType<typeof setTimeout> | null = null;

  const agentNamesById = computed(() => {
    const map = new Map<number, string>();
    for (const agent of agents.value) {
      if (typeof agent.id === 'number') {
        map.set(agent.id, agent.name);
      }
    }
    return map;
  });

  const hasFilters = computed(() =>
    Boolean(prefixFilter.value || mimeFilter.value || creatorFilter.value || keywordFilter.value),
  );

  const totalLabel = computed(() => (
    total.value === null
      ? t('settings.resources.loadedCount', { count: items.value.length })
      : t('settings.resources.totalCount', { count: total.value })
  ));

  function creatorLabel(creatorId: number): string {
    if (creatorId === -1) {
      return t('settings.resources.creatorOperator');
    }
    return agentNamesById.value.get(creatorId) ?? t('settings.resources.creatorUnknown', { id: creatorId });
  }

  function describeError(error: unknown): string {
    if (error instanceof Error && error.message) {
      return error.message;
    }
    return t('settings.resources.loadFailed');
  }

  async function loadAgents(teamId: number): Promise<void> {
    try {
      agents.value = await getAgentsByTeamId(teamId);
    } catch {
      agents.value = [];
    }
  }

  async function loadResources(loadOptions: { append?: boolean } = {}): Promise<void> {
    const teamId = selectedTeamId.value;
    if (teamId === null) {
      items.value = [];
      total.value = null;
      hasMore.value = false;
      return;
    }

    const append = loadOptions.append === true;
    const offset = append ? items.value.length : 0;
    isLoading.value = true;
    errorMessage.value = '';

    try {
      const result = await listResources(teamId, {
        prefix: prefixFilter.value.trim() || undefined,
        mimeType: mimeFilter.value || undefined,
        creatorId: creatorFilter.value === '' ? null : Number(creatorFilter.value),
        keyword: keywordFilter.value.trim() || undefined,
        limit: RESOURCE_PAGE_SIZE,
        offset,
      });
      items.value = append ? [...items.value, ...result.items] : result.items;
      total.value = result.total;
      hasMore.value = result.hasMore;
    } catch (error) {
      console.error('[useResourcesList] load resources failed', error);
      if (!append) {
        items.value = [];
        total.value = null;
        hasMore.value = false;
      }
      errorMessage.value = describeError(error);
    } finally {
      isLoading.value = false;
    }
  }

  function scheduleReload(): void {
    if (filterTimer) {
      clearTimeout(filterTimer);
    }
    filterTimer = setTimeout(() => {
      filterTimer = null;
      void loadResources();
    }, options.debounceMs ?? RESOURCE_FILTER_DEBOUNCE_MS);
  }

  function clearFilters(): void {
    prefixFilter.value = '';
    mimeFilter.value = '';
    creatorFilter.value = '';
    keywordFilter.value = '';
    void loadResources();
  }

  onBeforeUnmount(() => {
    if (filterTimer) {
      clearTimeout(filterTimer);
      filterTimer = null;
    }
  });

  return {
    selectedTeamId,
    agents,
    items,
    total,
    hasMore,
    isLoading,
    errorMessage,
    prefixFilter,
    mimeFilter,
    creatorFilter,
    keywordFilter,
    agentNamesById,
    hasFilters,
    totalLabel,
    creatorLabel,
    describeError,
    loadAgents,
    loadResources,
    scheduleReload,
    clearFilters,
  };
}
