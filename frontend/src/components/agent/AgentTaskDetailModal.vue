<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { commentTask, getAgentsByTeamId, getTaskDetail, getTaskEventsPage, performTaskAction, type OperatorTaskAction } from '../../api';
import { getAgentAvatarUrl } from '../../avatar';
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
import TaskAttachmentList from './TaskAttachmentList.vue';
import TaskAttachmentPicker from './TaskAttachmentPicker.vue';
import { useTaskAttachments } from '../../composables/useTaskAttachments';
import AgentTaskWorkflowGraph from './AgentTaskWorkflowGraph.vue';
import TaskFolderPickerModal from '../console/tasks/TaskFolderPickerModal.vue';
import ConfirmDialog from '../ui/ConfirmDialog.vue';
import HoverTooltip from '../ui/HoverTooltip.vue';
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
  'open-agent': [agentId: number];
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
const timelineEvents = computed(() => {
  const task = view.value;
  if (!task) {
    return events.value;
  }
  return events.value.map((event) => {
    if (event.actor_id !== -2 || event.action_type !== 'CLAIM') {
      return event;
    }
    const stageIdx = event.to_stage ?? event.from_stage;
    const stageOwnerId = typeof stageIdx === 'number'
      ? task.stages?.find((s) => s.stage_index === stageIdx)?.owner_id
      : undefined;
    const fallbackOwnerId = event.to_status === 'REVIEWING'
      ? task.reviewer_id
      : task.assignee_id;
    const claimerId = (typeof stageOwnerId === 'number' && stageOwnerId > 0)
      ? stageOwnerId
      : (typeof fallbackOwnerId === 'number' && fallbackOwnerId > 0 ? fallbackOwnerId : null);
    if (claimerId === null) {
      return event;
    }
    return { ...event, actor_id: claimerId };
  });
});
const eventsTotal = computed(() => getTaskEventsTotal(props.taskId));
const hasMoreEvents = computed(() => events.value.length < eventsTotal.value);

/** 目录（平铺）与团队成员：都从 store 读，store 里没有就自己拉一次落进去。 */
const folders = computed<TaskFolder[]>(() => getTeamTaskFolders(teamId.value));
const agents = computed(() => getTeamAgents(teamId.value));

/** 角色标签/时间线 actor 名在这里自己解析（原来由调用方拼好再传 `*Label`）。 */
function actorLabel(id: number | null | undefined): string {
  if (id === -1) {
    return t('agent.taskEventActorOperator');
  }
  if (id === -2) {
    return t('agent.taskEventActorSystem');
  }
  if (typeof id !== 'number' || id <= 0) {
    return t('common.none');
  }
  const matched = agents.value.find((item) => item.id === id);
  return matched ? displayName(matched) : `#${id}`;
}

function actorAvatar(id: number): string | null {
  if (id <= 0) {
    return null;
  }
  const matched = agents.value.find((item) => item.id === id);
  if (!matched?.name) {
    return null;
  }
  return getAgentAvatarUrl(matched.name);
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

const leftScrolling = ref(false);
const rightScrolling = ref(false);
let leftScrollTimer: ReturnType<typeof setTimeout> | null = null;
let rightScrollTimer: ReturnType<typeof setTimeout> | null = null;

function handleLeftScroll(): void {
  leftScrolling.value = true;
  if (leftScrollTimer) clearTimeout(leftScrollTimer);
  leftScrollTimer = setTimeout(() => {
    leftScrolling.value = false;
  }, 900);
}

function handleRightScroll(): void {
  rightScrolling.value = true;
  if (rightScrollTimer) clearTimeout(rightScrollTimer);
  rightScrollTimer = setTimeout(() => {
    rightScrolling.value = false;
  }, 900);
}

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
  if (leftScrollTimer) clearTimeout(leftScrollTimer);
  if (rightScrollTimer) clearTimeout(rightScrollTimer);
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

const commentDraft = ref('');
const commentSubmitting = ref(false);
const commentError = ref('');
/** #788：评论可挂附件（支持纯附件评论：正文为空 + 有附件）。 */
const commentAttachments = reactive(useTaskAttachments());

/** 任务自带附件（创建时挂的那批；后端 `attachments` 归一化后恒为数组）。 */
const taskAttachments = computed(() => view.value?.attachments ?? []);

const isTerminalTask = computed(() => (
  view.value?.status === 'DONE' || view.value?.status === 'CANCELLED'
));

const canSubmitComment = computed(() => (
  props.taskId !== null
  && !commentSubmitting.value
  && commentAttachments.canSubmit(commentDraft.value)
));

const pendingAction = ref<OperatorTaskAction | null>(null);
const actionNote = ref('');
const actionSubmitting = ref(false);
const actionError = ref('');
/** #788：状态操作（恢复 / 暂缓 / 取消）也可附带附件。 */
const actionAttachments = reactive(useTaskAttachments());

const pendingActionTitle = computed(() => {
  const id = view.value?.id;
  if (!pendingAction.value || id === undefined) {
    return '';
  }
  if (pendingAction.value === 'resume') {
    return t('agent.taskActionResumeTitle', { id });
  }
  if (pendingAction.value === 'hold') {
    return t('agent.taskActionHoldTitle', { id });
  }
  return t('agent.taskActionCancelTitle', { id });
});

function openActionModal(action: OperatorTaskAction): void {
  pendingAction.value = action;
  actionNote.value = '';
  actionError.value = '';
  actionAttachments.clear();
}

function closeActionModal(): void {
  if (actionSubmitting.value) {
    return;
  }
  pendingAction.value = null;
  actionNote.value = '';
  actionError.value = '';
}

async function confirmTaskAction(): Promise<void> {
  const id = props.taskId;
  const action = pendingAction.value;
  if (id === null || !action || actionSubmitting.value) {
    return;
  }
  actionSubmitting.value = true;
  actionError.value = '';
  try {
    const updated = await performTaskAction(id, action, actionNote.value.trim(), actionAttachments.resourceIds);
    detail.value = updated;
    if (typeof updated.team_id === 'number') {
      const cached = getTeamTasks(updated.team_id);
      if (cached.some((item) => item.id === updated.id)) {
        setTeamTasks(
          updated.team_id,
          cached.map((item) => (item.id === updated.id ? updated : item)),
        );
      }
    }
    if (Array.isArray(updated.events) && updated.events.length > 0) {
      setTaskEvents(id, updated.events, updated.events_total);
    } else {
      const page = await getTaskEventsPage(id, { limit: Math.max(events.value.length, TIMELINE_PAGE_SIZE) });
      setTaskEvents(id, page.events, page.total);
    }
    pendingAction.value = null;
    actionNote.value = '';
    actionAttachments.clear();
  } catch (error) {
    actionError.value = error instanceof Error && error.message.trim()
      ? error.message
      : t('agent.taskActionFailed');
    console.error(error);
  } finally {
    actionSubmitting.value = false;
  }
}

function handleActionNoteKeydown(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    void confirmTaskAction();
  }
}

watch(
  () => props.taskId,
  () => {
    commentDraft.value = '';
    commentError.value = '';
    commentSubmitting.value = false;
    pendingAction.value = null;
    actionNote.value = '';
    actionError.value = '';
    actionSubmitting.value = false;
    commentAttachments.clear();
    actionAttachments.clear();
  },
);

async function submitComment(): Promise<void> {
  const id = props.taskId;
  const content = commentDraft.value.trim();
  const resourceIds = commentAttachments.resourceIds;
  // #788：纯附件评论合法（正文空但有附件）——两边都空才拦。
  if (id === null || (!content && resourceIds.length === 0) || commentSubmitting.value) {
    return;
  }
  commentSubmitting.value = true;
  commentError.value = '';
  try {
    const event = await commentTask(id, content, resourceIds);
    appendTaskEvent(id, event);
    commentDraft.value = '';
    commentAttachments.clear();
  } catch (error) {
    commentError.value = error instanceof Error && error.message.trim()
      ? error.message
      : t('agent.taskCommentFailed');
    console.error(error);
  } finally {
    commentSubmitting.value = false;
  }
}

function handleCommentKeydown(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    void submitComment();
  }
}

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
    overlay-padding="20px"
    overlay-background="rgba(112, 133, 160, 0.16)"
    overlay-blur="blur(4px)"
    @close="requestClose"
  >
    <section v-if="view" class="task-detail-modal">
      <header class="task-detail-modal__header">
        <div class="task-detail-modal__head">
          <div class="task-detail-modal__title-wrap">
            <h4>{{ view.title || t('common.unknown') }}</h4>
            <div class="task-detail-modal__badges">
              <span class="task-detail-modal__badge" :data-priority="view.priority">
                {{ priorityLabel }}
              </span>
              <span class="task-detail-modal__badge" :data-status="view.status">
                {{ statusLabel }}
              </span>
            </div>
          </div>
          <div class="task-detail-modal__head-actions">
            <template v-if="!isTerminalTask">
              <button
                v-if="view.status === 'ON_HOLD'"
                type="button"
                class="task-detail-modal__action-btn task-detail-modal__action-btn--primary"
                data-testid="task-action-resume"
                @click="openActionModal('resume')"
              >
                {{ t('agent.taskActionResume') }}
              </button>
              <button
                v-else
                type="button"
                class="task-detail-modal__action-btn"
                data-testid="task-action-hold"
                @click="openActionModal('hold')"
              >
                {{ t('agent.taskActionHold') }}
              </button>
              <button
                type="button"
                class="task-detail-modal__action-btn task-detail-modal__action-btn--danger"
                data-testid="task-action-cancel"
                @click="openActionModal('cancel')"
              >
                {{ t('agent.taskActionCancel') }}
              </button>
            </template>
            <button
              type="button"
              class="task-detail-modal__close"
              :aria-label="t('common.close')"
              @click="requestClose"
            >
              ×
            </button>
          </div>
        </div>
      </header>

      <div class="task-detail-modal__body">
        <div
          class="task-detail-modal__left"
          :class="{ 'is-scrolling': leftScrolling }"
          @scroll="handleLeftScroll"
        >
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
            <div
              class="task-detail-modal__deps-cell"
              :class="{ 'is-full': folders.length === 0 }"
            >
              <dt>{{ t('agent.taskDependsOnLabel') }}</dt>
              <dd>
                <div v-if="dependencyRows.length" class="task-detail-modal__dep-tags">
                  <HoverTooltip
                    v-for="row in dependencyRows"
                    :key="row.id"
                    :text="dependencyRowTitle(row)"
                    position="bottom"
                  >
                    <span class="task-detail-modal__dep">
                      <span class="task-detail-modal__dep-id">#{{ row.id }}</span>
                    </span>
                  </HoverTooltip>
                </div>
                <span v-else-if="view.depends_on.length">
                  {{ view.depends_on.map((id) => `#${id}`).join(', ') }}
                </span>
                <span v-else class="task-detail-modal__dep-none">{{ t('common.none') }}</span>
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

          <div v-if="taskAttachments.length > 0" class="task-detail-modal__section" data-testid="task-detail-attachments">
            <TaskAttachmentList :attachments="taskAttachments" :team-id="teamId" />
          </div>

          <div v-if="detailError" class="task-detail-modal__hint">{{ detailError }}</div>
        </div>

        <aside class="task-detail-modal__right">
          <div
            class="task-detail-modal__timeline-wrap"
            :class="{ 'is-scrolling': rightScrolling }"
            @scroll="handleRightScroll"
          >
            <AgentTaskEventTimeline
              :events="timelineEvents"
              :team-id="teamId"
              :total="eventsTotal"
              :loading="eventsLoading || detailLoading"
              :loading-more="eventsLoadingMore"
              :has-more="hasMoreEvents"
              :error="eventsError"
              :actor-label="actorLabel"
              :actor-avatar="actorAvatar"
              @load-more="loadEarlierEvents().catch(console.error)"
              @retry="taskId !== null && loadAll(taskId).catch(console.error)"
              @open-agent="emit('open-agent', $event)"
            />
          </div>

          <form class="task-detail-modal__comment-box" data-testid="task-comment-form" @submit.prevent="submitComment">
            <div class="task-detail-modal__comment-card">
              <textarea
                v-model="commentDraft"
                class="task-detail-modal__comment-input"
                rows="2"
                :placeholder="t('agent.taskCommentPlaceholder')"
                :disabled="commentSubmitting"
                data-testid="task-comment-input"
                @keydown="handleCommentKeydown"
              ></textarea>
              <div class="task-detail-modal__comment-attachments">
                <TaskAttachmentPicker
                  :model="commentAttachments"
                  :team-id="teamId"
                  :disabled="commentSubmitting"
                  test-id="task-comment-attachment"
                />
              </div>
              <div class="task-detail-modal__comment-footer">
                <span class="task-detail-modal__comment-hint">
                  {{ isTerminalTask ? t('agent.taskCommentTerminalHint') : 'Cmd/Ctrl + Enter' }}
                </span>
                <button
                  type="submit"
                  class="task-detail-modal__comment-submit"
                  :disabled="!canSubmitComment"
                  data-testid="task-comment-submit"
                >
                  {{ commentSubmitting ? t('agent.taskCommentSending') : t('agent.taskCommentSend') }}
                </button>
              </div>
            </div>
            <p v-if="commentError" class="task-detail-modal__hint task-detail-modal__hint--error" data-testid="task-comment-error">
              {{ commentError }}
            </p>
          </form>
        </aside>
      </div>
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

    <ModalDialog
      :open="pendingAction !== null"
      bare
      overlay-class="task-action-overlay"
      :z-index="95"
      overlay-padding="20px"
      overlay-background="rgba(112, 133, 160, 0.18)"
      overlay-blur="blur(4px)"
      @close="closeActionModal"
    >
      <section class="task-action-modal" data-testid="task-action-modal">
        <header class="task-action-modal__head">
          <h4>{{ pendingActionTitle }}</h4>
          <button
            type="button"
            class="task-detail-modal__close"
            :aria-label="t('common.close')"
            :disabled="actionSubmitting"
            @click="closeActionModal"
          >
            ×
          </button>
        </header>
        <form class="task-action-modal__form" @submit.prevent="confirmTaskAction">
          <label class="task-action-modal__label">
            <span>{{ t('agent.taskActionNoteLabel') }}</span>
            <textarea
              v-model="actionNote"
              class="task-action-modal__textarea"
              rows="3"
              :placeholder="t('agent.taskActionNotePlaceholder')"
              :disabled="actionSubmitting"
              data-testid="task-action-note-input"
              @keydown="handleActionNoteKeydown"
            ></textarea>
          </label>
          <div class="task-action-modal__attachments">
            <TaskAttachmentPicker
              :model="actionAttachments"
              :team-id="teamId"
              :disabled="actionSubmitting"
              test-id="task-action-attachment"
            />
          </div>
          <p v-if="actionError" class="task-detail-modal__hint task-detail-modal__hint--error" data-testid="task-action-error">
            {{ actionError }}
          </p>
          <footer class="task-action-modal__footer">
            <button
              type="button"
              class="task-action-modal__cancel"
              :disabled="actionSubmitting"
              @click="closeActionModal"
            >
              {{ t('common.cancel') }}
            </button>
            <button
              type="submit"
              class="task-action-modal__confirm"
              :class="{ 'is-danger': pendingAction === 'cancel' }"
              :disabled="actionSubmitting"
              data-testid="task-action-confirm"
            >
              {{ actionSubmitting ? t('agent.taskActionSubmitting') : t('agent.taskActionConfirm') }}
            </button>
          </footer>
        </form>
      </section>
    </ModalDialog>
  </ModalDialog>
</template>

<style scoped>
/* 遮罩参数由 ui/ModalDialog 的 overlay-* 逐项传入（20px / rgba(112,133,160,0.16) / blur(4px) /
   z-index 60）；20px 为 Operator 2026-12-24 01:14 定下的有意取值（#699 同步注释，原 28px）。
   inline style 优先级高于媒体查询，故窄屏以下是唯一需要 !important 的覆盖。 */

.task-detail-modal {
  display: flex;
  flex-direction: column;
  width: min(1180px, calc(100vw - 40px));
  height: min(820px, calc(100vh - 40px));
  max-height: min(820px, calc(100vh - 40px));
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 82%, white 18%);
  background: var(--surface-popup, var(--panel-bg));
  box-shadow:
    0 20px 48px rgba(40, 67, 102, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.65);
}

.task-detail-modal__header {
  flex: 0 0 auto;
  padding: 10px 18px;
  border-bottom: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
}

.task-detail-modal__body {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(340px, 0.85fr);
}

.task-detail-modal__left,
.task-detail-modal__timeline-wrap {
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}

.task-detail-modal__left:hover,
.task-detail-modal__left.is-scrolling,
.task-detail-modal__timeline-wrap:hover,
.task-detail-modal__timeline-wrap.is-scrolling {
  scrollbar-color: color-mix(in srgb, var(--text-secondary) 35%, transparent) transparent;
}

.task-detail-modal__left {
  padding: 12px 20px 18px;
}

.task-detail-modal__right {
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
  background: color-mix(in srgb, var(--surface-popup, var(--panel-bg)) 94%, var(--surface-soft) 6%);
}

.task-detail-modal__timeline-wrap {
  flex: 1 1 auto;
  padding: 14px 18px 16px;
}

.task-detail-modal__timeline-wrap :deep(.task-timeline) {
  margin-top: 0;
}

.task-detail-modal__comment-box {
  flex: 0 0 auto;
  padding: 6px 14px 14px;
}

.task-detail-modal__comment-card {
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 84%, transparent);
  background: var(--surface-popup, var(--panel-bg));
  box-shadow: 0 2px 8px rgba(40, 67, 102, 0.04);
  padding: 10px 12px 8px;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.task-detail-modal__comment-card:focus-within {
  border-color: color-mix(in srgb, var(--accent) 70%, transparent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 12%, transparent);
}

.task-detail-modal__comment-input {
  width: 100%;
  box-sizing: border-box;
  resize: none;
  min-height: 44px;
  max-height: 120px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 0.8rem;
  line-height: 1.45;
  outline: none;
}

.task-detail-modal__comment-attachments {
  padding: 0 2px 6px;
}

.task-action-modal__attachments {
  margin-bottom: 8px;
}

.task-detail-modal__comment-footer {
  margin-top: 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.task-detail-modal__comment-hint {
  color: var(--muted);
  font-size: 0.68rem;
}

.task-detail-modal__comment-submit {
  flex: 0 0 auto;
  padding: 4px 12px;
  border-radius: 8px;
  border: 1px solid var(--state-info);
  background: var(--surface-panel);
  color: var(--state-info);
  font-size: 0.74rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease, opacity 140ms ease;
}

.task-detail-modal__comment-submit:hover:not(:disabled) {
  background: color-mix(in srgb, var(--state-info) 10%, var(--surface-panel) 90%);
}

.task-detail-modal__comment-submit:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}



.task-detail-modal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.task-detail-modal__title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.task-detail-modal__title-wrap h4 {
  margin: 0;
  color: var(--text-strong);
  font-size: 0.95rem;
  line-height: 1.3;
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
  margin: 0;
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
  border: 1px solid var(--panel-border);
  background: var(--surface-input, var(--surface-popup));
  color: var(--text-primary);
  font-size: 0.8rem;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 左栏已有独立纵向滚动，任务说明不再额外限制在 180px 小框内 */
.task-detail-modal__section-body--scroll {
  max-height: none;
  overflow-y: visible;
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

/* 依赖任务标签：置于元信息网格右侧，多条时自动换行。 */
.task-detail-modal__deps-cell {
  grid-column: span 2;
}

.task-detail-modal__deps-cell.is-full {
  grid-column: 1 / -1;
}

.task-detail-modal__dep-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.task-detail-modal__dep {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 1px 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 74%, transparent);
  background: var(--surface-pill);
  font-size: 0.72rem;
  line-height: 1.4;
  cursor: default;
}

/* 编号：等宽数字，完整标题与状态通过 hover title 查看 */
.task-detail-modal__dep-id {
  flex: none;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.task-detail-modal__dep-none {
  color: var(--muted);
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

@media (max-width: 900px) {
  :global(.task-detail-overlay) {
    padding: 12px !important;
  }

  .task-detail-modal {
    width: min(100vw - 24px, 100%);
    height: auto;
    max-height: calc(100vh - 24px);
    overflow-y: auto;
  }

  .task-detail-modal__header {
    padding: 14px;
  }

  .task-detail-modal__body {
    grid-template-columns: 1fr;
  }

  .task-detail-modal__left,
  .task-detail-modal__timeline-wrap {
    overflow: visible;
  }

  .task-detail-modal__left {
    padding: 14px;
  }

  .task-detail-modal__right {
    border-left: 0;
    border-top: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
  }

  .task-detail-modal__timeline-wrap {
    padding: 14px;
  }
}

@media (max-width: 720px) {
  .task-detail-modal__grid {
    grid-template-columns: 1fr;
  }

  .task-detail-modal__deps-cell,
  .task-detail-modal__deps-cell.is-full {
    grid-column: auto;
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

.task-detail-modal__head-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.task-detail-modal__action-btn {
  height: 26px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--panel-border);
  background: var(--surface-input, var(--surface-soft));
  color: var(--text-secondary);
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}

.task-detail-modal__action-btn:hover {
  border-color: var(--focus-border);
  color: var(--state-info);
}

.task-detail-modal__action-btn--primary {
  border-color: var(--state-info);
  background: var(--surface-panel);
  color: var(--state-info);
}

.task-detail-modal__action-btn--primary:hover {
  border-color: var(--state-info);
  background: color-mix(in srgb, var(--state-info) 10%, var(--surface-panel) 90%);
  color: var(--state-info);
}

.task-detail-modal__action-btn--danger:hover {
  border-color: color-mix(in srgb, var(--danger) 45%, transparent);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  color: var(--danger);
}

.task-action-modal {
  width: min(440px, calc(100vw - 32px));
  border-radius: 16px;
  border: 1px solid var(--panel-border);
  background: var(--surface-popup, var(--panel-bg));
  box-shadow: var(--shadow-popup, 0 18px 36px rgba(40, 67, 102, 0.2));
  padding: 16px 18px;
}

.task-action-modal__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.task-action-modal__head h4 {
  margin: 0;
  color: var(--text-strong);
  font-size: 0.94rem;
}

.task-action-modal__form {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.task-action-modal__label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--text-secondary);
  font-size: 0.74rem;
  font-weight: 600;
}

.task-action-modal__textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 72px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--panel-border);
  background: var(--surface-input, var(--surface-quiet));
  color: var(--text-primary);
  font-family: inherit;
  font-size: 0.8rem;
  line-height: 1.45;
  outline: none;
}

.task-action-modal__textarea:focus {
  border-color: var(--accent);
}

.task-action-modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 2px;
}

.task-action-modal__cancel,
.task-action-modal__confirm {
  padding: 6px 14px;
  border-radius: 8px;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.task-action-modal__cancel {
  border: 1px solid var(--panel-border);
  background: transparent;
  color: var(--text-secondary);
  transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
}

.task-action-modal__cancel:hover:not(:disabled) {
  border-color: var(--focus-border);
  color: var(--state-info);
}

.task-action-modal__confirm {
  border: 1px solid var(--state-info);
  background: var(--surface-panel);
  color: var(--state-info);
}

.task-action-modal__confirm:hover:not(:disabled) {
  background: color-mix(in srgb, var(--state-info) 10%, var(--surface-panel) 90%);
}

.task-action-modal__confirm.is-danger {
  border-color: color-mix(in srgb, var(--danger) 45%, transparent);
  background: color-mix(in srgb, var(--danger) 16%, transparent);
  color: var(--danger);
}

.task-detail-modal__folder-edit:hover {
  border-color: var(--panel-border);
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
  color: var(--text-strong);
}
</style>
