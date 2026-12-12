import { computed, onBeforeUnmount, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { getAgentMemories } from '../api';
import { subscribeRealtimeEvents } from '../realtime/wsClient';
import type { AgentMemory } from '../types';
import { formatBackendDateTime } from '../utils';

export const MEMORY_STAR_TOTAL_LIMIT = 12;
export const MEMORY_STAR_SUMMARY_LIMIT = 6;

export function formatMemoryUpdatedTime(memory: AgentMemory): string {
  return formatBackendDateTime(memory.updated_at) || formatBackendDateTime(memory.created_at);
}

/**
 * 跨端共享 Agent 长期记忆状态与 WS `agent_memory_changed` 实时刷新订阅。
 */
export function useAgentMemories(options: {
  agentId: MaybeRefOrGetter<number | null>;
  enabled?: MaybeRefOrGetter<boolean>;
  onError?: () => string;
  onReset?: () => void;
}) {
  const memories = ref<AgentMemory[]>([]);
  const loading = ref(false);
  const failed = ref(false);
  const errorMessage = ref('');
  let requestToken = 0;

  const isEnabled = computed(() => (options.enabled === undefined ? true : toValue(options.enabled)));
  const currentAgentId = computed(() => toValue(options.agentId));

  const starredStats = computed(() => {
    const active = memories.value.filter((memory) => memory.status === 'active');
    const summary = active.filter((memory) => memory.star_level === 'summary').length;
    const title = active.filter((memory) => memory.star_level === 'title').length;
    return { total: summary + title, summary };
  });

  const activeCount = computed(() => memories.value.filter((memory) => memory.status === 'active').length);
  const archivedCount = computed(() => memories.value.filter((memory) => memory.status === 'archived').length);

  async function reload(): Promise<void> {
    const agentId = currentAgentId.value;
    if (!isEnabled.value || agentId === null || agentId <= 0) {
      memories.value = [];
      failed.value = false;
      errorMessage.value = '';
      loading.value = false;
      options.onReset?.();
      return;
    }

    const token = ++requestToken;
    loading.value = true;
    failed.value = false;
    errorMessage.value = '';

    try {
      const next = await getAgentMemories(agentId, true);
      if (token !== requestToken) {
        return;
      }
      memories.value = next;
    } catch (error) {
      if (token !== requestToken) {
        return;
      }
      failed.value = true;
      errorMessage.value = options.onError ? options.onError() : String(error);
      console.error('[useAgentMemories] load failed', error);
    } finally {
      if (token === requestToken) {
        loading.value = false;
      }
    }
  }

  watch(
    () => [isEnabled.value, currentAgentId.value] as const,
    () => {
      options.onReset?.();
      void reload();
    },
    { immediate: true },
  );

  let unsubscribeMemoryEvents: (() => void) | null = null;
  watch(
    () => [isEnabled.value, currentAgentId.value] as const,
    ([enabled, agentId]) => {
      unsubscribeMemoryEvents?.();
      unsubscribeMemoryEvents = null;
      if (!enabled || agentId === null || agentId <= 0) {
        return;
      }
      unsubscribeMemoryEvents = subscribeRealtimeEvents((event) => {
        if (event.type !== 'agent_memory_changed' || event.agentId !== agentId) {
          return;
        }
        void reload();
      });
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    unsubscribeMemoryEvents?.();
    unsubscribeMemoryEvents = null;
  });

  return {
    memories,
    loading,
    failed,
    errorMessage,
    starredStats,
    activeCount,
    archivedCount,
    reload,
  };
}
