import { computed, nextTick, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { escalateMessageToImmediate, getAgentActivitiesPage } from '../api';
import { connectionState } from '../appUiState';
import { useAgentActivities } from '../realtime/selectors';
import type { AgentActivity } from '../types';
import { useAgentPendingMessages } from './useAgentPendingMessages';
import { useStickToBottom } from './useStickToBottom';

function sortActivitiesAscending(items: AgentActivity[]): AgentActivity[] {
  return [...items].sort((left, right) => left.id - right.id);
}

function mergeActivityCollections(...groups: AgentActivity[][]): AgentActivity[] {
  const merged = new Map<number, AgentActivity>();
  for (const group of groups) {
    for (const activity of group) {
      merged.set(activity.id, activity);
    }
  }
  return sortActivitiesAscending([...merged.values()]);
}

/**
 * 跨端共享 Agent 运行活动流分页加载、WS 实时合并、向上翻页滚动锚点恢复、贴底跟随与待读督导队列控制器。
 */
export function useAgentActivityFeed(options: {
  agentId: MaybeRefOrGetter<number | null>;
  teamId: MaybeRefOrGetter<number | null>;
  open?: MaybeRefOrGetter<boolean>;
  pageSize: number;
  listRef: Ref<HTMLElement | null>;
  contentRef: Ref<HTMLElement | null>;
  onFollowChange?: (following: boolean) => void;
  onError?: () => string;
}) {
  const loadedActivities = ref<AgentActivity[]>([]);
  const loading = ref(false);
  const loadingOlder = ref(false);
  const failed = ref(false);
  const errorMessage = ref('');
  const hasMore = ref(false);
  let requestToken = 0;
  let lastScrollTop = 0;

  const isOpen = computed(() => (options.open === undefined ? true : toValue(options.open)));
  const currentAgentId = computed(() => toValue(options.agentId));

  const stickToBottom = useStickToBottom({
    onFollowChange: options.onFollowChange,
  });

  const realtimeActivities = useAgentActivities(() => currentAgentId.value);

  const pendingState = useAgentPendingMessages({
    agentId: () => currentAgentId.value,
    teamId: () => toValue(options.teamId),
    open: () => isOpen.value,
  });
  const pendingItems = pendingState.pendingItems;
  const escalatingPendingIds = ref<number[]>([]);

  watch(
    () => pendingItems.value.length,
    () => {
      stickToBottom.notifyContentChanged();
    },
    { flush: 'post' },
  );

  const visibleActivities = computed(() =>
    mergeActivityCollections(loadedActivities.value, realtimeActivities.value)
      .filter((activity) => activity.activity_type !== 'agent_state'),
  );

  async function scrollToBottom(): Promise<void> {
    await nextTick();
    stickToBottom.scrollToLatest();
  }

  async function reload(): Promise<void> {
    const agentId = currentAgentId.value;
    if (!isOpen.value || agentId === null) {
      loadedActivities.value = [];
      hasMore.value = false;
      failed.value = false;
      errorMessage.value = '';
      loadingOlder.value = false;
      loading.value = false;
      lastScrollTop = 0;
      return;
    }

    const token = ++requestToken;
    loading.value = true;
    failed.value = false;
    errorMessage.value = '';
    loadingOlder.value = false;
    loadedActivities.value = [];
    hasMore.value = false;
    lastScrollTop = 0;

    try {
      const page = await getAgentActivitiesPage(agentId, { limit: options.pageSize });
      if (token !== requestToken) {
        return;
      }
      loadedActivities.value = sortActivitiesAscending(page.activities);
      hasMore.value = page.hasMore;
      await scrollToBottom();
    } catch (error) {
      if (token !== requestToken) {
        return;
      }
      failed.value = true;
      errorMessage.value = options.onError ? options.onError() : String(error);
      console.error('[useAgentActivityFeed] load failed', error);
    } finally {
      if (token === requestToken) {
        loading.value = false;
      }
    }
  }

  async function loadOlder(): Promise<void> {
    const agentId = currentAgentId.value;
    if (
      !isOpen.value
      || agentId === null
      || loading.value
      || loadingOlder.value
      || !hasMore.value
      || loadedActivities.value.length === 0
    ) {
      return;
    }

    const oldestLoadedId = loadedActivities.value[0]?.id;
    const listEl = options.listRef.value;
    if (!oldestLoadedId) {
      return;
    }

    const token = requestToken;
    const previousScrollHeight = listEl?.scrollHeight ?? 0;
    const previousScrollTop = listEl?.scrollTop ?? 0;
    loadingOlder.value = true;

    try {
      const page = await getAgentActivitiesPage(agentId, {
        limit: options.pageSize,
        beforeId: oldestLoadedId,
      });
      if (token !== requestToken) {
        return;
      }

      if (page.activities.length > 0) {
        loadedActivities.value = mergeActivityCollections(page.activities, loadedActivities.value);
        await nextTick();
        if (listEl && options.listRef.value === listEl) {
          listEl.scrollTop = listEl.scrollHeight - previousScrollHeight + previousScrollTop;
          lastScrollTop = listEl.scrollTop;
        }
      }

      hasMore.value = page.hasMore;
    } catch (error) {
      if (token !== requestToken) {
        return;
      }
      if (loadedActivities.value.length === 0 && realtimeActivities.value.length === 0) {
        failed.value = true;
        errorMessage.value = options.onError ? options.onError() : String(error);
      }
      console.error('[useAgentActivityFeed] load older failed', error);
    } finally {
      if (token === requestToken) {
        loadingOlder.value = false;
      }
    }
  }

  function handleScroll(): void {
    const listEl = options.listRef.value;
    if (!listEl) {
      return;
    }
    const currentScrollTop = listEl.scrollTop;
    const scrollingUp = currentScrollTop < lastScrollTop;
    lastScrollTop = currentScrollTop;
    if (scrollingUp && currentScrollTop <= 24) {
      void loadOlder();
    }
  }

  async function handlePendingEscalate(dbId: number): Promise<void> {
    const roomId = pendingState.controlRoomId.value;
    if (roomId === null || escalatingPendingIds.value.includes(dbId)) {
      return;
    }
    escalatingPendingIds.value = [...escalatingPendingIds.value, dbId];
    try {
      await escalateMessageToImmediate(roomId, dbId);
    } catch (error) {
      console.error(error);
    } finally {
      escalatingPendingIds.value = escalatingPendingIds.value.filter((id) => id !== dbId);
    }
  }

  watch(
    () => [isOpen.value, currentAgentId.value] as const,
    () => {
      stickToBottom.scrollToLatest();
      void reload();
    },
    { immediate: true },
  );

  watch(
    () => connectionState.value,
    (state, previousState) => {
      if (
        !isOpen.value
        || currentAgentId.value === null
        || state !== 'connected'
        || previousState === 'connected'
        || previousState === 'connecting'
      ) {
        return;
      }
      void reload();
    },
  );

  watch(
    () => [options.listRef.value, options.contentRef.value] as const,
    ([listEl, contentEl]) => {
      stickToBottom.bind(listEl ?? null, contentEl ?? null);
    },
    { flush: 'post', immediate: true },
  );

  return {
    loadedActivities,
    visibleActivities,
    loading,
    loadingOlder,
    failed,
    errorMessage,
    hasMore,
    stickToBottom,
    pendingItems,
    escalatingPendingIds,
    notifyControlRoom: (roomId: number) => pendingState.notifyControlRoom(roomId),
    reload,
    loadOlder,
    handleScroll,
    handlePendingEscalate,
    scrollToBottom,
  };
}
