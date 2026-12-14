import { computed, getCurrentInstance, nextTick, onUnmounted, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { escalateMessageToImmediate, getAgentActivitiesPage } from '../api';
import { connectionState } from '../appUiState';
import { useAgentActivities } from '../realtime/selectors';
import type { AgentActivity } from '../types';
import { useAgentPendingMessages } from './useAgentPendingMessages';
import { useStickToBottom } from './useStickToBottom';

/** 距顶多少 px 之内算「到顶」（可以要更早的一页）。 */
const LOAD_OLDER_TOP_PX = 24;

/** 输入方向判定死区：亚像素抖动不算「用户要翻页」。 */
const INPUT_EPSILON_PX = 4;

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

  /**
   * #572：向上翻页的**意图**只能由用户输入证明（`useStickToBottom` 的同一原则：
   * 不拿 scroll 事件猜原因——前者分不清「用户主动往上」与「惯性/程序性改 scrollTop」）。
   * 上一版只比相邻两次 scrollTop（`scrollingUp && scrollTop <= 24`），手机惯性在恢复锚点后
   * 会继续把 scrollTop 打回顶部，于是一次上滑连拉好几页。现在：输入事件置位、触发即消费。
   */
  let userPulledUp = false;
  let touchStartY: number | null = null;
  let removeInputListeners: Array<() => void> = [];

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
      resetPullUpIntent();
      return;
    }

    const token = ++requestToken;
    loading.value = true;
    failed.value = false;
    errorMessage.value = '';
    loadingOlder.value = false;
    loadedActivities.value = [];
    hasMore.value = false;
    resetPullUpIntent();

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

  function resetPullUpIntent(): void {
    userPulledUp = false;
    touchStartY = null;
  }

  /** 用户明确往上拉过一次（触摸下拉 / 滚轮向上 / 键盘上翻键）——只有输入事件能置位。 */
  function armPullUp(): void {
    userPulledUp = true;
  }

  /**
   * 到顶 + 有用户意图 ⇒ 才翻一页，并把意图**消费掉**：
   * 一次上滑最多一页；要继续翻，得是用户新的一次上拉（惯性没有输入事件，不会再次触发）。
   */
  function requestOlderIfAtTop(): void {
    const listEl = options.listRef.value;
    if (!listEl || !userPulledUp) {
      return;
    }
    if (listEl.scrollTop > LOAD_OLDER_TOP_PX) {
      return;
    }
    userPulledUp = false;
    void loadOlder();
  }

  function handleScroll(): void {
    requestOlderIfAtTop();
  }

  function handleTouchStart(event: TouchEvent): void {
    touchStartY = event.touches[0]?.clientY ?? null;
  }

  function handleTouchMove(event: TouchEvent): void {
    const currentY = event.touches[0]?.clientY;
    if (currentY == null || touchStartY == null) {
      return;
    }
    const delta = currentY - touchStartY;
    if (Math.abs(delta) < INPUT_EPSILON_PX) {
      return;
    }
    touchStartY = currentY;
    // 手指下移 = 看更早的内容（与 useStickToBottom 同一口径）。
    if (delta > 0) {
      armPullUp();
      requestOlderIfAtTop();
    }
  }

  function handleWheel(event: WheelEvent): void {
    if (event.deltaY >= -INPUT_EPSILON_PX) {
      return;
    }
    armPullUp();
    requestOlderIfAtTop();
  }

  function handleKeydown(event: KeyboardEvent): void {
    const up = event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home'
      || (event.key === ' ' && event.shiftKey);
    if (!up) {
      return;
    }
    armPullUp();
    requestOlderIfAtTop();
  }

  function bindListInputListeners(listEl: HTMLElement | null): void {
    for (const off of removeInputListeners) {
      off();
    }
    removeInputListeners = [];
    if (!listEl) {
      return;
    }
    const listen = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
    ): void => {
      const listener = handler as EventListener;
      listEl.addEventListener(type, listener, { passive: true });
      removeInputListeners.push(() => listEl.removeEventListener(type, listener));
    };
    listen('touchstart', handleTouchStart);
    listen('touchmove', handleTouchMove);
    listen('wheel', handleWheel);
    listen('keydown', handleKeydown);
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
      bindListInputListeners(listEl ?? null);
    },
    { flush: 'post', immediate: true },
  );

  if (getCurrentInstance()) {
    onUnmounted(() => bindListInputListeners(null));
  }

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
