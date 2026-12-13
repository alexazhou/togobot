import { computed, onBeforeUnmount, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { getAgentTasks } from '../api';
import { subscribeRealtimeEvents } from '../realtime/wsClient';
import type { AgentTask } from '../types';
import { sortTasksByLatestUpdate } from '../utils/taskOrder';

const CLOSED_TASK_STATUSES = new Set(['DONE', 'CANCELLED']);

export function isClosedAgentTask(task: Pick<AgentTask, 'status'>): boolean {
  return CLOSED_TASK_STATUSES.has(task.status);
}

/**
 * 跨端共享单个 Agent 的任务列表拉取、未完成/已结束分组排序与 WS 实时增量更新。
 */
export function useAgentTaskList(options: {
  open?: MaybeRefOrGetter<boolean>;
  agentId: MaybeRefOrGetter<number | null>;
  includeClosed: MaybeRefOrGetter<boolean>;
  onLoadFailedMessage: () => string;
  onTargetChange?: () => void;
}) {
  const tasks = ref<AgentTask[]>([]);
  const loading = ref(false);
  const errorMessage = ref('');
  let requestToken = 0;

  const isOpen = computed(() => (options.open === undefined ? true : toValue(options.open)));
  const failed = computed(() => Boolean(errorMessage.value));
  const openTasks = computed(() =>
    sortTasksByLatestUpdate(tasks.value.filter((task) => !isClosedAgentTask(task))),
  );
  const closedTasks = computed(() =>
    sortTasksByLatestUpdate(tasks.value.filter((task) => isClosedAgentTask(task))),
  );

  async function loadTasks(): Promise<void> {
    const currentAgentId = toValue(options.agentId);
    if (!isOpen.value || currentAgentId === null) {
      tasks.value = [];
      errorMessage.value = '';
      loading.value = false;
      return;
    }

    const token = ++requestToken;
    loading.value = true;
    errorMessage.value = '';

    try {
      const nextTasks = await getAgentTasks(currentAgentId, toValue(options.includeClosed));
      if (token !== requestToken) {
        return;
      }
      tasks.value = nextTasks;
    } catch (error) {
      if (token !== requestToken) {
        return;
      }
      errorMessage.value = options.onLoadFailedMessage();
      console.error('[useAgentTaskList] load failed', error);
    } finally {
      if (token === requestToken) {
        loading.value = false;
      }
    }
  }

  watch(
    () => [isOpen.value, toValue(options.agentId)] as const,
    () => {
      options.onTargetChange?.();
      loadTasks().catch(console.error);
    },
    { immediate: true },
  );

  let unsubscribe: (() => void) | null = null;
  watch(
    () => [isOpen.value, toValue(options.agentId)] as const,
    ([open, agentId]) => {
      unsubscribe?.();
      unsubscribe = null;
      if (!open || agentId === null) {
        return;
      }
      unsubscribe = subscribeRealtimeEvents((event) => {
        if (event.type !== 'task_event_appended') {
          return;
        }
        const nextTask = event.task;
        const idx = tasks.value.findIndex((task) => task.id === nextTask.id);
        if (idx < 0) {
          if (nextTask.current_owner_id === agentId) {
            loadTasks().catch(console.error);
          }
          return;
        }
        const updated = [...tasks.value];
        updated[idx] = { ...updated[idx], ...nextTask };
        tasks.value = updated;
      });
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    unsubscribe?.();
    unsubscribe = null;
  });

  return {
    tasks,
    loading,
    errorMessage,
    failed,
    openTasks,
    closedTasks,
    loadTasks,
  };
}
