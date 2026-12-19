<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentsByTeamId, getTaskDetail, getTaskEventsPage } from '../../api';
import { getTeamTaskFolders as fetchTeamTaskFolders, moveTaskToFolder } from '../../api/taskFolders';
import {
  appendTaskEvent,
  findCachedTask,
  getTaskEvents,
  getTaskEventsTotal,
  getTeamAgents,
  getTeamTaskFolders,
  getTeamTasks,
  prependTaskEvents,
  seedTeamAgents,
  setTaskEvents,
  setTeamTaskFolders,
  setTeamTasks,
} from '../../realtime/runtimeStore';
import { subscribeRealtimeEvents } from '../../realtime/wsClient';
import { connectionState } from '../../appUiState';
import type { AgentTask, AgentTaskDependencySummary, AgentTaskStatus, TaskFolder } from '../../types';
import { displayName, formatBackendDateTime } from '../../utils';
import AgentTaskEventTimeline from './AgentTaskEventTimeline.vue';
import AgentTaskWorkflowGraph from './AgentTaskWorkflowGraph.vue';
import TaskFolderPickerModal from '../console/tasks/TaskFolderPickerModal.vue';
import ConfirmDialog from '../ui/ConfirmDialog.vue';
import MarkdownContent from '../ui/MarkdownContent.vue';
import ModalDialog from '../ui/ModalDialog.vue';

/**
 * 任务详情弹窗（#570 起**对外只收 taskId**）。
 *
 * Operator 02:55 的设计约束：它是一个独立控件，外面只传一个 id，其余自己取 ——
 * 详情（`getTaskDetail`）、目录（`getTeamTaskFolders` + store）、成员名（`getTeamAgents`）、
 * 改目录（`moveTaskToFolder` + 回写 store）都在这里做，调用方只留 `:task-id` + `@close`。
 *
 * 「详情没回来前用列表快照垫屏」的体验保留：快照不再由父级当 prop 传，
 * 而是自己从 store 的任务缓存里按 id 找（`findCachedTask`）。
 */
const props = defineProps<{
  /** 选中任务 id；null 表示关闭。 */
  taskId: number | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

const { t } = useI18n();

const TIMELINE_PAGE_SIZE = 20;

const detail = ref<AgentTask | null>(null);
const detailLoading = ref(false);
const detailError = ref('');
const eventsLoading = ref(false);
const eventsLoadingMore = ref(false);
const eventsError = ref('');
let requestToken = 0;
let foldersRequestToken = 0;
let agentsRequestToken = 0;

/** 详情接口回来前的垫屏快照：自己从 store 的任务缓存里找（不再从父级传进来）。 */
const snapshot = computed<AgentTask | null>(() => findCachedTask(props.taskId));

/** 详情优先，回落到缓存快照。 */
const view = computed<AgentTask | null>(() => detail.value ?? snapshot.value);
const teamId = computed<number | null>(() => view.value?.team_id ?? null);
const events = computed(() => getTaskEvents(props.taskId));
const eventsTotal = computed(() => getTaskEventsTotal(props.taskId));
const hasMoreEvents = computed(() => events.value.length < eventsTotal.value);

/** 目录（平铺）与团队成员：都从 store 读，store 里没有就自己拉一次落进去。 */
const folders = computed<TaskFolder[]>(() => getTeamTaskFolders(teamId.value));
const agents = computed(() => getTeamAgents(teamId.value));

/** 角色标签/时间线 actor 名在这里自己解析（原来由调用方拼好再传 `*Label`）。 */
function actorLabel(id: number | null | undefined): string {
  if (typeof id !== 'number' || id <= 0) {
    return t('common.none');
  }
  const matched = agents.value.find((item) => item.id === id);
  return matched ? displayName(matched) : `#${id}`;
}

const creatorLabel = computed(() => actorLabel(view.value?.creator_id));
const assigneeLabel = computed(() => actorLabel(view.value?.assignee_id));
const reviewerLabel = computed(() => actorLabel(view.value?.reviewer_id));

const priorityLabel = computed(() => (view.value ? t(`agent.taskPriority.${view.value.priority}`) : ''));
const statusLabel = computed(() => (view.value ? t(`agent.taskStatus.${view.value.status}`) : ''));
const createdAtLabel = computed(() => formatBackendDateTime(view.value?.created_at) || t('common.notSet'));
const roomDetailLabel = computed(() => {
  const roomId = view.value?.room_id;
  return typeof roomId === 'number' && roomId > 0 ? `#${roomId}` : t('common.none');
});
const folderPickerOpen = ref(false);
const folderSaving = ref(false);
const folderError = ref('');

/** 当前任务所属目录 id；未归类或目录已不存在时为 null（根目录）。 */
const currentFolderId = computed<number | null>(() => {
  const folderId = view.value?.folder_id ?? null;
  if (folderId === null) {
    return null;
  }
  return folders.value.some((folder) => folder.id === folderId) ? folderId : null;
});

/** 当前任务所属目录名；未归类或目录已不存在时显示「根级」。 */
const currentFolderLabel = computed(() => {
  const folderId = currentFolderId.value;
  if (folderId === null) {
    return t('taskFolder.moveToRoot');
  }
  const hit = folders.value.find((folder) => folder.id === folderId);
  return hit ? hit.name : t('taskFolder.moveToRoot');
});

/** 后端错误码 → 场景化文案（与任务看板同一张表，认不出退回通用文案）。 */
const FOLDER_ERROR_KEYS: Record<string, string> = {
  folder_name_conflict: 'taskFolder.errors.nameConflict',
  folder_name_empty: 'taskFolder.errors.nameEmpty',
  folder_depth_exceeded: 'taskFolder.errors.depthExceeded',
  folder_cycle: 'taskFolder.errors.cycle',
  folder_not_found: 'taskFolder.errors.folderNotFound',
  folder_parent_not_found: 'taskFolder.errors.folderNotFound',
  folder_team_mismatch: 'taskFolder.errors.forbidden',
  team_not_found: 'taskFolder.errors.forbidden',
  task_not_found: 'taskFolder.errors.taskNotFound',
};

function describeFolderError(error: unknown, fallbackKey: string): string {
  const message = error instanceof Error ? error.message : '';
  const code = /Request failed: \d+ ([A-Za-z0-9_]+)/.exec(message)?.[1];
  if (code && FOLDER_ERROR_KEYS[code]) {
    return t(FOLDER_ERROR_KEYS[code]);
  }
  return t(fallbackKey);
}

function openFolderPicker(): void {
  folderPickerOpen.value = true;
}

function closeFolderPicker(): void {
  folderPickerOpen.value = false;
}

/**
 * 改目录：弹窗自己发请求并回写（原来是 emit `change-folder` 让容器做）。
 *
 * 回写两处：本地 `detail`（当前正在看的详情）+ store 的任务缓存（列表/看板随之更新，
 * 也保证「详情回来前」的 snapshot 与新目录一致）。
 */
const pendingFolderMove = ref<{ id: number | null; label: string } | null>(null);

function handleFolderConfirm(folderId: number | null): void {
  folderPickerOpen.value = false;
  const task = view.value;
  if (!task || folderSaving.value) {
    return;
  }
  const currentFolder = task.folder_id ?? null;
  if (currentFolder === folderId) {
    return;
  }
  const label = folderId === null
    ? t('taskFolder.moveToRoot')
    : (folders.value.find((f) => f.id === folderId)?.name ?? `#${folderId}`);
  pendingFolderMove.value = { id: folderId, label };
}

async function confirmFolderMove(): Promise<void> {
  const pending = pendingFolderMove.value;
  pendingFolderMove.value = null;
  const task = view.value;
  if (!pending || !task || folderSaving.value) {
    return;
  }
  const folderId = pending.id;

  folderSaving.value = true;
  folderError.value = '';
  try {
    const updated = await moveTaskToFolder(task.id, folderId);
    const next: AgentTask = { ...task, ...(updated ?? {}), folder_id: updated?.folder_id ?? folderId };
    if (detail.value && detail.value.id === next.id) {
      detail.value = { ...detail.value, ...next };
    }
    const cached = getTeamTasks(task.team_id);
    if (cached.some((item) => item.id === next.id)) {
      setTeamTasks(
        task.team_id,
        cached.map((item) => (item.id === next.id ? { ...item, ...next } : item)),
      );
    }
  } catch (error) {
    folderError.value = describeFolderError(error, 'taskFolder.errors.moveTaskFailed');
    console.error(error);
  } finally {
    folderSaving.value = false;
  }
}

/** 目录/成员：store 里没有才拉一次（避免每次开弹窗都打这两个接口）。 */
async function ensureFoldersAndAgents(targetTeamId: number): Promise<void> {
  if (getTeamTaskFolders(targetTeamId).length === 0) {
    const token = ++foldersRequestToken;
    try {
      const data = await fetchTeamTaskFolders(targetTeamId);
      if (token === foldersRequestToken) {
        setTeamTaskFolders(targetTeamId, data);
      }
    } catch (error) {
      // 目录取不到不阻塞详情：此时不渲染目录行（与「该团队没有目录」同一表现）。
      console.error(error);
    }
  }
  if (getTeamAgents(targetTeamId).length === 0) {
    const token = ++agentsRequestToken;
    try {
      const list = await getAgentsByTeamId(targetTeamId);
      if (token === agentsRequestToken) {
        seedTeamAgents(targetTeamId, list);
      }
    } catch (error) {
      // 成员名取不到只影响角色标签文案（回落到 `#id`），不影响详情本身。
      console.error(error);
    }
  }
}

const dependencies = computed<AgentTaskDependencySummary[]>(() => view.value?.depends_on_details ?? []);
/** 依赖列表的展示行：编号 + 标题 + 状态压成一行，供模板逐行渲染。 */
const dependencyRows = computed(() =>
  dependencies.value.map((dep) => ({ id: dep.task_id, label: dependencyLabel(dep) })),
);

function dependencyLabel(dep: AgentTaskDependencySummary): string {
  const title = dep.title || t('common.unknown');
  if (dep.status === 'UNKNOWN') {
    return t('agent.taskDependencyDeleted', { title });
  }
  return t('agent.taskDependencyItem', {
    title,
    status: t(`agent.taskStatus.${dep.status}`),
  });
}

/** 依赖行 hover 的完整文本（编号单独渲染，这里补回前缀）。 */
function dependencyRowTitle(row: { id: number; label: string }): string {
  return `#${row.id} ${row.label}`;
}

async function loadAll(id: number): Promise<void> {
  const token = ++requestToken;
  detailError.value = '';
  eventsError.value = '';
  detail.value = null;
  // 命中缓存则先渲染，避免每次打开都空白一下
  if (getTaskEvents(id).length > 0) {
    detailLoading.value = false;
    eventsLoading.value = false;
  } else {
    detailLoading.value = true;
    eventsLoading.value = true;
  }

  const [detailResult, eventsResult] = await Promise.allSettled([
    getTaskDetail(id),
    getTaskEventsPage(id, { limit: TIMELINE_PAGE_SIZE }),
  ]);
  if (token !== requestToken) {
    return;
  }

  if (detailResult.status === 'fulfilled') {
    detail.value = detailResult.value;
    // 详情接口自带时间线首屏，直接落缓存（比单独请求少一次往返的场景）
    if (Array.isArray(detailResult.value.events) && detailResult.value.events.length > 0) {
      setTaskEvents(id, detailResult.value.events, detailResult.value.events_total);
    }
    // #570：目录与成员名由弹窗自己取（team_id 只能从任务上拿，所以放在详情回来之后）。
    if (typeof detailResult.value.team_id === 'number') {
      void ensureFoldersAndAgents(detailResult.value.team_id);
    }
  } else {
    detailError.value = t('agent.taskDetailLoadFailed');
    console.error(detailResult.reason);
  }

  if (eventsResult.status === 'fulfilled') {
    const page = eventsResult.value;
    // 首屏整份替换，但保留已由推送提前到达的事件（按 id 合并）
    setTaskEvents(id, page.events, page.total);
  } else {
    eventsError.value = t('agent.taskEventsLoadFailed');
    console.error(eventsResult.reason);
  }

  detailLoading.value = false;
  eventsLoading.value = false;
}

async function loadEarlierEvents(): Promise<void> {
  const id = props.taskId;
  if (id === null || eventsLoadingMore.value || !hasMoreEvents.value) {
    return;
  }
  const earliest = events.value[0];
  if (!earliest) {
    return;
  }

  eventsLoadingMore.value = true;
  try {
    const page = await getTaskEventsPage(id, {
      limit: TIMELINE_PAGE_SIZE,
      beforeId: earliest.id,
    });
    prependTaskEvents(id, page.events, page.total);
  } catch (error) {
    eventsError.value = t('agent.taskEventsLoadFailed');
    console.error(error);
  } finally {
    eventsLoadingMore.value = false;
  }
}

watch(
  () => props.taskId,
  (id) => {
    if (id === null) {
      requestToken += 1;
      detail.value = null;
      detailError.value = '';
      eventsError.value = '';
      folderError.value = '';
      folderPickerOpen.value = false;
      return;
    }
    loadAll(id).catch(console.error);
  },
  { immediate: true },
);

// 方案 B：推送直达，无需再请求接口。
let unsubscribe: (() => void) | null = null;
watch(
  () => props.taskId,
  (id) => {
    unsubscribe?.();
    unsubscribe = null;
    if (id === null) {
      return;
    }
    unsubscribe = subscribeRealtimeEvents((event) => {
      if (event.type !== 'task_event_appended') {
        return;
      }
      if (event.task.id !== id) {
        return;
      }
      appendTaskEvent(id, event.event);
      // 推送带来的最新快照与当前详情不同步时，以推送为准更新状态等字段
      if (detail.value && event.task.updated_at !== detail.value.updated_at) {
        detail.value = { ...detail.value, ...event.task };
      }
    });
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});

// 断线重连补偿：断开期间的推送不会补发，重连后重拉首屏并按 id 合并。
watch(
  () => connectionState.value,
  (state, previous) => {
    if (state !== 'connected' || previous === undefined || props.taskId === null) {
      return;
    }
    const id = props.taskId;
    const loaded = Math.max(events.value.length, TIMELINE_PAGE_SIZE);
    getTaskEventsPage(id, { limit: loaded })
      .then((page) => setTaskEvents(id, page.events, page.total))
      .catch((error) => console.error(error));
  },
);

function requestClose(): void {
  emit('close');
}
</script>

<template>
  <ModalDialog
    :open="taskId !== null && view !== null"
    bare
    overlay-class="task-detail-overlay"
    :z-index="60"
    overlay-padding="28px"
    overlay-background="rgba(112, 133, 160, 0.16)"
    overlay-blur="blur(4px)"
    @close="requestClose"
  >
    <section v-if="view" class="task-detail-modal">
      <div class="task-detail-modal__head">
        <div class="task-detail-modal__title-wrap">
          <p class="task-detail-modal__eyebrow">{{ t('agent.taskDetail') }}</p>
          <h4>{{ view.title || t('common.unknown') }}</h4>
        </div>
        <button
          type="button"
          class="task-detail-modal__close"
          :aria-label="t('common.close')"
          @click="requestClose"
        >
          ×
        </button>
      </div>

      <div class="task-detail-modal__badges">
        <span class="task-detail-modal__badge" :data-priority="view.priority">
          {{ priorityLabel }}
        </span>
        <span class="task-detail-modal__badge" :data-status="view.status">
          {{ statusLabel }}
        </span>
      </div>

      <dl class="task-detail-modal__grid">
        <div>
          <dt>{{ t('agent.taskId') }}</dt>
          <dd>#{{ view.id }}</dd>
        </div>
        <div>
          <dt>{{ t('agent.taskCreatedAtLabel') }}</dt>
          <dd>{{ createdAtLabel }}</dd>
        </div>
        <div>
          <dt>{{ t('agent.taskRoomLabel') }}</dt>
          <dd>{{ roomDetailLabel }}</dd>
        </div>
        <div v-if="folders.length > 0">
          <dt>{{ t('taskBoard.detail.folderLabel') }}</dt>
          <dd class="task-detail-modal__folder-row">
            <span class="task-detail-modal__folder-current" data-testid="task-detail-folder-current">
              {{ currentFolderLabel }}
            </span>
            <button
              type="button"
              class="task-detail-modal__folder-edit"
              :title="t('common.edit')"
              :aria-label="t('taskBoard.detail.folderLabel')"
              :disabled="folderSaving"
              data-testid="task-detail-folder-select"
              @click="openFolderPicker"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M11.3 2.7a1.3 1.3 0 0 1 1.84 1.84L5.6 12.1 2.8 13.2l1.1-2.8 7.4-7.7Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
              </svg>
            </button>
          </dd>
        </div>
      </dl>

      <p v-if="folderError" class="task-detail-modal__hint task-detail-modal__hint--error" data-testid="task-detail-folder-error">
        {{ folderError }}
      </p>

      <div class="task-detail-modal__section">
        <p class="task-detail-modal__section-title">{{ t('agent.taskWorkflowLabel') }}</p>
        <AgentTaskWorkflowGraph
          :task="view"
          :events="events"
          :creator-label="creatorLabel"
          :assignee-label="assigneeLabel"
          :reviewer-label="reviewerLabel"
          :actor-label="actorLabel"
        />
      </div>

      <div v-if="view.current_block_reason" class="task-detail-modal__section task-detail-modal__section--warn">
        <p class="task-detail-modal__section-title">{{ t('agent.taskBlockReasonLabel') }}</p>
        <p class="task-detail-modal__section-body">{{ view.current_block_reason }}</p>
      </div>

      <div class="task-detail-modal__section">
        <p class="task-detail-modal__section-title">{{ t('agent.taskDescriptionLabel') }}</p>
        <div class="task-detail-modal__section-body task-detail-modal__section-body--scroll">
          <MarkdownContent
            v-if="view.description"
            class="task-detail-modal__markdown"
            :content="view.description"
          />
          <template v-else>{{ t('agent.noTaskDescription') }}</template>
        </div>
      </div>

      <div class="task-detail-modal__section">
        <p class="task-detail-modal__section-title">{{ t('agent.taskDependsOnLabel') }}</p>
        <ul
          v-if="dependencyRows.length"
          class="task-detail-modal__section-body task-detail-modal__dep-list"
        >
          <li
            v-for="row in dependencyRows"
            :key="row.id"
            class="task-detail-modal__dep"
            :title="dependencyRowTitle(row)"
          >
            <span class="task-detail-modal__dep-id">#{{ row.id }}</span>
            <span class="task-detail-modal__dep-text">{{ row.label }}</span>
          </li>
        </ul>
        <p v-else class="task-detail-modal__section-body">
          <template v-if="view.depends_on.length">
            {{ view.depends_on.map((id) => `#${id}`).join(', ') }}
          </template>
          <template v-else>
            {{ t('common.none') }}
          </template>
        </p>
      </div>

      <div v-if="detailError" class="task-detail-modal__hint">{{ detailError }}</div>

      <AgentTaskEventTimeline
        :events="events"
        :total="eventsTotal"
        :loading="eventsLoading || detailLoading"
        :loading-more="eventsLoadingMore"
        :has-more="hasMoreEvents"
        :error="eventsError"
        :actor-label="actorLabel"
        @load-more="loadEarlierEvents().catch(console.error)"
        @retry="taskId !== null && loadAll(taskId).catch(console.error)"
      />
    </section>

    <TaskFolderPickerModal
      :open="folderPickerOpen"
      :title="t('taskBoard.detail.folderLabel')"
      :folders="folders"
      :root-label="t('taskFolder.moveToRoot')"
      :initial-folder-id="currentFolderId"
      :z-index="95"
      @confirm="handleFolderConfirm"
      @close="closeFolderPicker"
    />

    <ConfirmDialog
      :open="pendingFolderMove !== null"
      :title="t('taskBoard.detail.folderLabel')"
      :message="pendingFolderMove ? t('taskFolder.moveConfirmMsg', { name: pendingFolderMove.label }) : ''"
      @close="pendingFolderMove = null"
      @confirm="confirmFolderMove"
    />
  </ModalDialog>
</template>

<style scoped>
/* 遮罩参数由 ui/ModalDialog 的 overlay-* 逐项传入（28px / rgba(112,133,160,0.16) / blur(4px) /
   z-index 60）。inline style 优先级高于媒体查询，故窄屏以下是唯一需要 !important 的覆盖。 */

.task-detail-modal {
  width: min(640px, 100%);
  max-height: calc(100vh - 64px);
  overflow: auto;
  border-radius: 20px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 82%, white 18%);
  background: color-mix(in srgb, var(--panel-bg) 96%, var(--surface-soft) 4%);
  box-shadow:
    0 18px 36px rgba(40, 67, 102, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.65);
  padding: 16px 18px 18px;
}

.task-detail-modal::-webkit-scrollbar {
  width: 6px;
}

.task-detail-modal::-webkit-scrollbar-track {
  background: transparent;
}

.task-detail-modal::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border-radius: 999px;
}

.task-detail-modal::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-thumb-hover);
}

.task-detail-modal__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.task-detail-modal__title-wrap h4 {
  margin: 0;
  color: var(--text-strong);
  font-size: 1rem;
  line-height: 1.35;
}

.task-detail-modal__eyebrow {
  margin: 0 0 4px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.12em;
  font-size: 0.66rem;
}

.task-detail-modal__close {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  font-size: 1.1rem;
  line-height: 1;
  cursor: pointer;
}

.task-detail-modal__close:hover {
  background: color-mix(in srgb, var(--surface-soft) 90%, transparent);
  color: var(--text-strong);
}

.task-detail-modal__badges {
  margin-top: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.task-detail-modal__badge {
  display: inline-flex;
  align-items: center;
  min-height: 18px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
  border-radius: 6px;
  background: var(--surface-pill);
  color: var(--text-secondary);
  font-size: 0.68rem;
  font-weight: 500;
  white-space: nowrap;
}

.task-detail-modal__badge[data-priority='HIGH'] {
  border-color: color-mix(in srgb, var(--danger) 26%, var(--panel-border) 74%);
  background: color-mix(in srgb, var(--danger) 10%, var(--surface-pill) 90%);
  color: var(--danger);
}

.task-detail-modal__badge[data-priority='LOW'] {
  border-color: color-mix(in srgb, var(--text-secondary) 18%, var(--panel-border) 82%);
  background: color-mix(in srgb, var(--text-secondary) 7%, var(--surface-pill) 93%);
  color: var(--text-secondary);
}

.task-detail-modal__badge[data-priority='NORMAL'] {
  border-color: color-mix(in srgb, var(--good) 24%, var(--panel-border) 76%);
  background: color-mix(in srgb, var(--good) 10%, var(--surface-pill) 90%);
  color: var(--good);
}

.task-detail-modal__badge[data-status='DONE'] {
  border-color: color-mix(in srgb, var(--good) 26%, var(--panel-border) 74%);
  background: color-mix(in srgb, var(--good) 10%, var(--surface-pill) 90%);
  color: var(--good);
}

.task-detail-modal__badge[data-status='CANCELLED'] {
  border-color: color-mix(in srgb, var(--text-secondary) 18%, var(--panel-border) 82%);
  background: color-mix(in srgb, var(--text-secondary) 7%, var(--surface-pill) 93%);
  color: var(--text-secondary);
}

.task-detail-modal__badge[data-status='IN_PROGRESS'],
.task-detail-modal__badge[data-status='REVIEWING'] {
  border-color: color-mix(in srgb, var(--interactive-selected) 30%, var(--panel-border) 70%);
  background: color-mix(in srgb, var(--interactive-selected) 14%, var(--surface-pill) 86%);
  color: var(--accent);
}

.task-detail-modal__badge[data-status='PENDING'],
.task-detail-modal__badge[data-status='WAIT_REVIEW'],
.task-detail-modal__badge[data-status='ON_HOLD'] {
  border-color: color-mix(in srgb, var(--warn) 24%, var(--panel-border) 76%);
  background: color-mix(in srgb, var(--warn) 10%, var(--surface-pill) 90%);
  color: var(--warn);
}

.task-detail-modal__grid {
  margin: 14px 0 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 14px;
}

.task-detail-modal__grid div {
  min-width: 0;
}

.task-detail-modal__grid dt {
  margin: 0 0 3px;
  color: var(--muted);
  font-size: 0.7rem;
}

.task-detail-modal__grid dd {
  margin: 0;
  color: var(--text-primary);
  font-size: 0.8rem;
  line-height: 1.4;
  word-break: break-word;
}

.task-detail-modal__section {
  margin-top: 14px;
}

.task-detail-modal__section--warn .task-detail-modal__section-body {
  background: color-mix(in srgb, var(--warn) 12%, var(--surface-soft) 88%);
  color: var(--warn);
}

.task-detail-modal__section-title {
  margin: 0 0 6px;
  color: var(--text-strong);
  font-size: 0.78rem;
  font-weight: 700;
}

.task-detail-modal__section-body {
  margin: 0;
  padding: 10px 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-soft) 84%, transparent);
  color: var(--text-primary);
  font-size: 0.8rem;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 任务说明可能很长：限制高度，超出内部滚动，避免把弹窗撑得过高 */
.task-detail-modal__section-body--scroll {
  max-height: 180px;
  overflow-y: auto;
}

.task-detail-modal__section-body--scroll::-webkit-scrollbar {
  width: 6px;
}

.task-detail-modal__section-body--scroll::-webkit-scrollbar-track {
  background: transparent;
}

.task-detail-modal__section-body--scroll::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border-radius: 999px;
}

/* markdown 渲染后由标签自己控制换行，父级的 pre-wrap 会凭空多出空行 */
.task-detail-modal__markdown {
  white-space: normal;
}

/* 任务说明里的 markdown 段间距收紧（默认 0.7em 在弹窗里偏大） */
.task-detail-modal__markdown :deep(* + p),
.task-detail-modal__markdown :deep(* + blockquote),
.task-detail-modal__markdown :deep(* + ul),
.task-detail-modal__markdown :deep(* + ol),
.task-detail-modal__markdown :deep(* + .markdown-code-block),
.task-detail-modal__markdown :deep(* + table) {
  margin-top: 0.35em;
}

.task-detail-modal__markdown :deep(h1),
.task-detail-modal__markdown :deep(h2),
.task-detail-modal__markdown :deep(h3),
.task-detail-modal__markdown :deep(h4),
.task-detail-modal__markdown :deep(h5),
.task-detail-modal__markdown :deep(h6) {
  margin-top: 0.5em;
}

.task-detail-modal__markdown :deep(li + li) {
  margin-top: 0.15em;
}

.task-detail-modal__section-body--scroll::-webkit-scrollbar {
  width: 8px;
}

.task-detail-modal__section-body--scroll::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border: 2px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}

/* 依赖任务：每个依赖一行（长标题省略），多条时自然形成列表 */
.task-detail-modal__dep-list {
  margin: 0;
  padding: 10px 12px;
  list-style: none;
  white-space: normal;
}

.task-detail-modal__dep {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

/* 编号与正文区分：弱化色 + 等宽数字，不抢标题的注意力 */
.task-detail-modal__dep-id {
  flex: none;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.task-detail-modal__dep-text {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.task-detail-modal__dep + .task-detail-modal__dep {
  margin-top: 2px;
}

.task-detail-modal__hint {
  margin-top: 12px;
  color: var(--muted);
  font-size: 0.72rem;
}

/* #570：改目录失败的提示要用可读的「错」色，与普通灰提示区分开。 */
.task-detail-modal__hint--error {
  color: var(--state-danger);
}

@media (max-width: 720px) {
  :global(.task-detail-overlay) {
    padding: 12px !important;
  }

  .task-detail-modal {
    width: min(100vw - 24px, 100%);
    max-height: calc(100vh - 24px);
    padding: 14px;
  }

  .task-detail-modal__grid {
    grid-template-columns: 1fr;
  }
}

/* #558：详情弹窗里的「所属目录」文本 + 编辑按钮（只在容器传了 folders 时出现）。 */
.task-detail-modal__folder-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.task-detail-modal__folder-current {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-detail-modal__folder-edit {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
}

.task-detail-modal__folder-edit svg {
  width: 13px;
  height: 13px;
}

.task-detail-modal__folder-edit:hover {
  border-color: var(--panel-border);
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
  color: var(--text-strong);
}
</style>
