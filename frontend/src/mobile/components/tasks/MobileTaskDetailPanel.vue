<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import MarkdownContent from '../../../components/ui/MarkdownContent.vue';
import AgentTaskWorkflowGraph from '../../../components/agent/AgentTaskWorkflowGraph.vue';
import SettingsSection from '../settings/SettingsSection.vue';
import MobileBackButton from '../MobileBackButton.vue';
import { getTeamTaskFolders as fetchTeamTaskFolders, moveTaskToFolder } from '../../../api/taskFolders';
import { commentTask, getTaskEventsPage, performTaskAction, type OperatorTaskAction } from '../../../api';
import MobileTaskAttachmentList from './MobileTaskAttachmentList.vue';
import MobileTaskAttachmentPicker from './MobileTaskAttachmentPicker.vue';
import { useTaskAttachments } from '../../../composables/useTaskAttachments';
import {
  appendTaskEvent,
  getTaskEvents,
  getTaskEventsTotal,
  getTeamTaskFolders,
  prependTaskEvents,
  setTaskEvents,
  setTeamTaskFolders,
} from '../../../realtime/runtimeStore';
import type {
  AgentTask,
  AgentTaskDependencySummary,
  AgentTaskEvent,
  AgentTaskEventKind,
  AgentTaskStatus,
  TaskFolder,
} from '../../../types';
import { MIGRATION_CONTENT_PREFIX } from '../../../types';
import { formatBackendDateTime } from '../../../utils';
import { resolveAgentName, taskCurrentStage, taskReviewerName, withClaimActors } from './taskView';

/**
 * 任务详情面板（#502；#570 加「所属目录」显示与编辑；#613 加「事件时间线」；
 * #762 加「人工评论」与「Operator 三动作（暂停 / 恢复推进 / 取消）」）。
 *
 * 数据来源优先详情接口（`getTaskDetail`），未到达前用列表快照垫着，绝不出现空白屏；
 * 详情失败时保留快照并给一行提示（与 PC `AgentTaskDetailModal` 同一句 `agent.taskDetailLoadFailed`）。
 *
 * 目录（#570）：与桌面任务看板同一套 —— 目录列表来自 `getTeamTaskFolders`（`api/taskFolders`，
 * 缓存进 `runtimeStore`），改目录调 `moveTaskToFolder`，成功后把新任务快照 emit 给页面，
 * 由页面同时更新「详情」与「列表」两份状态（本组件不持有列表）。
 *
 * 事件时间线（#613）：数据与 PC 完全同源（`getTaskEventsPage` + `runtimeStore` 的事件缓存，
 * 实时新事件由 store 里那条全局 `task_event_appended` 订阅写入），展示复用 PC 的
 * `AgentTaskEventTimeline`，本组件只负责取数/翻页与手机端尺寸的样式覆盖。
 */
const props = defineProps<{
  /** 视图数据：详情优先，回退列表快照。 */
  task: AgentTask | null;
  /** 详情请求进行中（有快照时仍渲染快照，只在顶部提示）。 */
  loading: boolean;
  /** 详情请求失败的可读提示（空串表示无错误）。 */
  errorText: string;
  nameById: Map<number, string>;
}>();

const emit = defineEmits<{
  back: [];
  /** #570：目录改动成功后的任务快照（页面据此更新详情与列表）。 */
  'task-updated': [task: AgentTask];
}>();

const { t } = useI18n();

const title = computed(() => props.task?.title ?? '');
const statusLabel = computed(() => (props.task ? t(`agent.taskStatus.${props.task.status}`) : ''));
const priorityLabel = computed(() => (props.task ? t(`agent.taskPriority.${props.task.priority}`) : ''));

const creatorLabel = computed(() => (props.task ? resolveAgentName(props.task.creator_id, props.nameById) : ''));
const assigneeLabel = computed(() => (props.task ? resolveAgentName(props.task.assignee_id, props.nameById) : ''));
const reviewerLabel = computed(() => (props.task ? taskReviewerName(props.task, props.nameById) : ''));
/**
 * #691：「当前步骤」—— 取步骤名（自定义 `name` 优先，否则用节点类型文案），不再是持棒人名。
 * 取值与回退口径见 `taskCurrentStage`（stages 缺失 / current_stage 越界都兜得住）。
 */
const currentStageLabel = computed(() => {
  if (!props.task) {
    return '';
  }
  const stage = taskCurrentStage(props.task);
  if (stage.name) {
    return stage.name;
  }
  return stage.role === 'REVIEW' ? t('agent.taskStageTypeReview') : t('agent.taskStageTypeExecution');
});

function actorLabel(id: number): string {
  return resolveAgentName(id, props.nameById);
}

const createdAtLabel = computed(() => formatBackendDateTime(props.task?.created_at) || t('common.notSet'));
const updatedAtLabel = computed(() => (
  formatBackendDateTime(props.task?.updated_at) || t('common.notSet')
));

const description = computed(() => (props.task?.description ?? '').trim());
const blockReason = computed(() => (props.task?.current_block_reason ?? '').trim());

const dependencies = computed<AgentTaskDependencySummary[]>(() => props.task?.depends_on_details ?? []);

function dependencyLabel(dep: AgentTaskDependencySummary): string {
  const dependencyTitle = dep.title || t('common.unknown');
  if (dep.status === 'UNKNOWN') {
    return t('agent.taskDependencyDeleted', { title: dependencyTitle });
  }
  return t('agent.taskDependencyItem', {
    title: dependencyTitle,
    status: t(`agent.taskStatus.${dep.status}`),
  });
}

// ─── 所属目录（#570） ─────────────────────────────────────────

const folderPickerOpen = ref(false);
const folderSaving = ref(false);
const folderError = ref('');
const pendingFolderMove = ref<{ id: number | null; label: string } | null>(null);

type FolderOption = { id: number; name: string; depth: number };

const folderTreeOptions = computed<FolderOption[]>(() => {
  const byParent = new Map<number | null, TaskFolder[]>();
  for (const folder of folders.value) {
    const pid = folder.parent_id ?? null;
    const list = byParent.get(pid);
    if (list) {
      list.push(folder);
    } else {
      byParent.set(pid, [folder]);
    }
  }
  const out: FolderOption[] = [];
  const seen = new Set<number>();
  function visit(parentId: number | null, depth: number): void {
    const children = byParent.get(parentId) ?? [];
    for (const child of children) {
      if (seen.has(child.id)) {
        continue;
      }
      seen.add(child.id);
      out.push({ id: child.id, name: child.name, depth });
      visit(child.id, depth + 1);
    }
  }
  visit(null, 0);
  return out;
});

const teamId = computed<number | null>(() => props.task?.team_id ?? null);
const folders = computed<TaskFolder[]>(() => getTeamTaskFolders(teamId.value));

/** 当前目录 id；未归类（或目录已被删）时为 null（根级）。 */
const currentFolderId = computed<number | null>(() => {
  const folderId = props.task?.folder_id ?? null;
  if (folderId === null) {
    return null;
  }
  return folders.value.some((folder) => folder.id === folderId) ? folderId : null;
});

/** 当前目录名；未归类显示根标签（与桌面同一句 `taskFolder.moveToRoot`）。 */
const currentFolderLabel = computed(() => {
  const folderId = currentFolderId.value;
  if (folderId === null) {
    return t('taskFolder.moveToRoot');
  }
  return folders.value.find((folder) => folder.id === folderId)?.name ?? t('taskFolder.moveToRoot');
});

/** 与桌面看板同一张错误码表；认不出的错误退回通用文案（不把裸错误码贴到界面）。 */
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

let foldersRequestToken = 0;

/** 目录列表：store 里没有就拉一次落缓存（与桌面看板同一份数据源）。 */
async function ensureFolders(id: number): Promise<void> {
  if (getTeamTaskFolders(id).length > 0) {
    return;
  }
  const token = ++foldersRequestToken;
  try {
    const data = await fetchTeamTaskFolders(id);
    if (token === foldersRequestToken) {
      setTeamTaskFolders(id, data);
    }
  } catch (error) {
    // 取不到目录不阻塞详情：此时不渲染目录行（与「该团队没有目录」同一表现）。
    console.error(error);
  }
}

watch(
  teamId,
  (id) => {
    folderError.value = '';
    if (id === null) {
      return;
    }
    void ensureFolders(id);
  },
  { immediate: true },
);

function requestFolderMove(folderId: number | null, label: string): void {
  const task = props.task;
  if (!task || folderSaving.value) {
    return;
  }
  if ((task.folder_id ?? null) === folderId) {
    folderPickerOpen.value = false;
    return;
  }
  pendingFolderMove.value = { id: folderId, label };
}

async function confirmFolderMove(): Promise<void> {
  const pending = pendingFolderMove.value;
  pendingFolderMove.value = null;
  if (!pending) {
    return;
  }
  await handleFolderConfirm(pending.id);
}

async function handleFolderConfirm(folderId: number | null): Promise<void> {
  folderPickerOpen.value = false;
  const task = props.task;
  if (!task || folderSaving.value) {
    return;
  }
  if ((task.folder_id ?? null) === folderId) {
    return;
  }
  folderSaving.value = true;
  folderError.value = '';
  try {
    const updated = await moveTaskToFolder(task.id, folderId);
    const next: AgentTask = { ...task, ...(updated ?? {}), folder_id: updated?.folder_id ?? folderId };
    emit('task-updated', next);
  } catch (error) {
    folderError.value = describeFolderError(error, 'taskFolder.errors.moveTaskFailed');
    console.error(error);
  } finally {
    folderSaving.value = false;
  }
}

// ─── 事件时间线（#613） ────────────────────────────────────────
//
// 与 PC `AgentTaskDetailModal` 同一套数据与口径（不新造接口）：
// - 首屏走 `getTaskEventsPage(id, { limit })`（`GET /tasks/{id}/events.json`），落 `runtimeStore` 的事件缓存；
// - 详情接口自带的首屏（`task.events` / `task.events_total`）也落同一份缓存（PC 同一条路）；
// - 「加载更早」用 `before_id = 当前最早事件 id` 往前翻，`prependTaskEvents` 合并；
// - 新事件不另起实时通道：`runtimeStore` 已全局订阅 WS，`task_event_appended` 会直接 `appendTaskEvent`，
//   本组件的 `events` 是 store 的 computed，推送到达即刷新（PC 里多出来的那段订阅只为顺带更新详情字段）。

/** 与 PC `AgentTaskDetailModal.TIMELINE_PAGE_SIZE` 同值：一次取 20 条。 */
const TIMELINE_PAGE_SIZE = 20;

const taskId = computed<number | null>(() => props.task?.id ?? null);
const events = computed<AgentTaskEvent[]>(() => getTaskEvents(taskId.value));
/**
 * #703：时间线展示用的事件列表 —— 系统自动认领（`actor_id=-2` 且 CLAIM）的事件换成实际认领人，
 * 与 PC `AgentTaskDetailModal.timelineEvents` 同一口径；列表与「事件明细」共用这一份，避免两处不一致。
 */
const timelineEvents = computed<AgentTaskEvent[]>(() => withClaimActors(events.value, props.task));
const eventsTotal = computed(() => getTaskEventsTotal(taskId.value));
const hasMoreEvents = computed(() => events.value.length < eventsTotal.value);

const eventsLoading = ref(false);
const eventsLoadingMore = ref(false);
const eventsError = ref('');
const selectedEvent = ref<AgentTaskEvent | null>(null);

const SYSTEM_ACTOR_ID = -2;
const OPERATOR_ACTOR_ID = -1;

/** 时间线里的操作者名：与 PC 同一口径（系统/操作者由组件自己拦，其余按成员表解析，查不到回退 #id）。 */
function eventActorLabel(id: number): string {
  if (id <= 0) {
    return t('common.none');
  }
  return actorLabel(id) || `#${id}`;
}

function eventKind(event: AgentTaskEvent): AgentTaskEventKind {
  if (event.from_status !== null && event.to_status !== null) {
    return 'transition';
  }
  if (event.from_status === null && event.to_status === null) {
    return 'comment';
  }
  return event.content.startsWith(MIGRATION_CONTENT_PREFIX) ? 'snapshot' : 'create';
}

function eventActorName(event: AgentTaskEvent): string {
  if (event.actor_id === SYSTEM_ACTOR_ID) {
    return t('agent.taskEventActorSystem');
  }
  if (event.actor_id === OPERATOR_ACTOR_ID) {
    return t('agent.taskEventActorOperator');
  }
  return eventActorLabel(event.actor_id);
}

function taskStatusText(status: AgentTaskStatus): string {
  return t(`agent.taskStatus.${status}`);
}

function eventContent(event: AgentTaskEvent, kind: AgentTaskEventKind = eventKind(event)): string {
  const content = event.content ?? '';
  if (kind === 'snapshot' && content.startsWith(MIGRATION_CONTENT_PREFIX)) {
    return content.slice(MIGRATION_CONTENT_PREFIX.length).trim();
  }
  return content;
}

function stripMarkdown(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/^\s{0,3}\d+\.\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1');
}

function eventExcerpt(event: AgentTaskEvent, kind: AgentTaskEventKind = eventKind(event)): string {
  return stripMarkdown(eventContent(event, kind)).replace(/\s+/g, ' ').trim();
}

let eventsRequestToken = 0;

async function loadEvents(id: number): Promise<void> {
  const token = ++eventsRequestToken;
  eventsError.value = '';
  // 命中缓存（含详情接口自带的首屏 / 之前打开过）就先渲染，不闪一下 loading
  eventsLoading.value = getTaskEvents(id).length === 0;
  try {
    const page = await getTaskEventsPage(id, { limit: TIMELINE_PAGE_SIZE });
    if (token !== eventsRequestToken) {
      return;
    }
    setTaskEvents(id, page.events, page.total);
  } catch (error) {
    if (token !== eventsRequestToken) {
      return;
    }
    eventsError.value = t('agent.taskEventsLoadFailed');
    console.error(error);
  } finally {
    if (token === eventsRequestToken) {
      eventsLoading.value = false;
    }
  }
}

/** 往前翻一页更早的事件（游标 = 当前最早那条的 id；没有更多 / 正在翻时短路）。 */
async function loadEarlierEvents(): Promise<void> {
  const id = taskId.value;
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

/** 详情接口自带的事件首屏先落缓存（与 PC `loadAll` 里那条路一致，少一次等待）。 */
watch(
  () => props.task,
  (task) => {
    if (task && Array.isArray(task.events) && task.events.length > 0) {
      setTaskEvents(task.id, task.events, task.events_total);
    }
  },
  { immediate: true },
);

// ─── 人工评论 + Operator 操作（#762） ──────────────────────────
//
// 与 PC `AgentTaskDetailModal` 同一套接口与文案口径（不新增后端接口）：
// - 评论：`commentTask` 成功后 `appendTaskEvent` 落 store → 时间线（events computed）即时刷新；
// - 三动作：`performTaskAction`（hold / resume / cancel），成功后把最新任务快照 emit 给页面
//   （`task-updated`，页面同时更新详情与列表），并按 PC 同一条路刷新时间线
//   （详情带回 events 就直接落缓存，否则补拉一页）；
// - 终态（DONE / CANCELLED）不再给三动作入口（与 PC `!isTerminalTask` 同口径），评论入口保留，
//   并给「任务已结束，评论仅作记录」提示（`agent.taskCommentTerminalHint`）。

const commentDraft = ref('');
const commentSubmitting = ref(false);
const commentError = ref('');
/** #788：评论可挂附件（支持纯附件评论：正文为空 + 有附件）。 */
const commentAttachments = reactive(useTaskAttachments());

/** 任务自带附件（创建时挂的那批；归一化后恒为数组）。 */
const taskAttachments = computed(() => props.task?.attachments ?? []);

const isTerminalTask = computed(() => {
  const status = props.task?.status;
  return status === 'DONE' || status === 'CANCELLED';
});

const canSubmitComment = computed(() => (
  taskId.value !== null
  && !commentSubmitting.value
  && commentAttachments.canSubmit(commentDraft.value)
));

const pendingAction = ref<OperatorTaskAction | null>(null);
const actionNote = ref('');
const actionSubmitting = ref(false);
const actionError = ref('');
/** #788：状态操作（恢复 / 暂缓 / 取消）也可附带附件。 */
const actionAttachments = reactive(useTaskAttachments());

/** 操作确认弹窗标题：与 PC 同一批 key（`agent.taskAction*Title`），带任务 id。 */
const actionDialogTitle = computed(() => {
  const id = props.task?.id;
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

/** 失败提示：优先用后端可读文案，取不到才回落通用文案（与 PC 同口径）。 */
function requestFailureText(error: unknown, fallbackKey: string): string {
  return error instanceof Error && error.message.trim()
    ? error.message.trim()
    : t(fallbackKey);
}

/** 切任务时把输入与弹窗状态清干净（与 PC 监听 `props.taskId` 的重置同口径）。 */
function resetTaskActionAndCommentState(): void {
  commentDraft.value = '';
  commentError.value = '';
  commentSubmitting.value = false;
  pendingAction.value = null;
  actionNote.value = '';
  actionError.value = '';
  actionSubmitting.value = false;
  commentAttachments.clear();
  actionAttachments.clear();
}

function openActionDialog(action: OperatorTaskAction): void {
  pendingAction.value = action;
  actionNote.value = '';
  actionError.value = '';
  actionAttachments.clear();
}

function closeActionDialog(): void {
  if (actionSubmitting.value) {
    return;
  }
  pendingAction.value = null;
  actionNote.value = '';
  actionError.value = '';
}

/**
 * 动作成功后刷新时间线（PC 同一条路）：详情接口带回的事件直接落缓存，否则补拉一页。
 * 单独兜错——动作已经成功，刷新失败只报时间线加载失败，不能反过来显示成「操作失败」。
 */
async function refreshEventsAfterAction(id: number, updated: AgentTask): Promise<void> {
  try {
    if (Array.isArray(updated.events) && updated.events.length > 0) {
      setTaskEvents(id, updated.events, updated.events_total);
      return;
    }
    const page = await getTaskEventsPage(id, { limit: Math.max(events.value.length, TIMELINE_PAGE_SIZE) });
    setTaskEvents(id, page.events, page.total);
  } catch (error) {
    eventsError.value = t('agent.taskEventsLoadFailed');
    console.error(error);
  }
}

async function confirmTaskAction(): Promise<void> {
  const id = taskId.value;
  const action = pendingAction.value;
  if (id === null || !action || actionSubmitting.value) {
    return;
  }
  actionSubmitting.value = true;
  actionError.value = '';
  try {
    const updated = await performTaskAction(id, action, actionNote.value.trim(), actionAttachments.resourceIds);
    pendingAction.value = null;
    actionNote.value = '';
    actionAttachments.clear();
    // 页面据这份快照同时更新「详情」与「列表」（状态徽标、列表行一起刷新）。
    emit('task-updated', updated);
    await refreshEventsAfterAction(id, updated);
  } catch (error) {
    actionError.value = requestFailureText(error, 'agent.taskActionFailed');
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

async function submitComment(): Promise<void> {
  const id = taskId.value;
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
    commentError.value = requestFailureText(error, 'agent.taskCommentFailed');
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

watch(
  taskId,
  (id) => {
    selectedEvent.value = null;
    folderPickerOpen.value = false;
    pendingFolderMove.value = null;
    resetTaskActionAndCommentState();
    if (id === null) {
      eventsRequestToken += 1;
      eventsError.value = '';
      eventsLoading.value = false;
      eventsLoadingMore.value = false;
      return;
    }
    void loadEvents(id);
  },
  { immediate: true },
);
</script>

<template>
  <section class="mx-page mx-page--detail">
    <header class="mx-page__header mx-page__header--detail">
      <MobileBackButton
        @click="folderPickerOpen ? (folderPickerOpen = false) : selectedEvent ? (selectedEvent = null) : emit('back')"
      />

      <div class="mx-page__title-block">
        <h1 class="mx-page__title mx-page__title--detail">
          {{
            folderPickerOpen
              ? t('taskBoard.detail.folderLabel')
              : selectedEvent
                ? t('agent.taskEventDetail')
                : t('agent.taskDetail')
          }}
        </h1>
        <p v-if="!selectedEvent && !folderPickerOpen" class="mx-page__subtitle">
          <span v-if="task">#{{ task.id }}</span>
          <span v-if="task"> · {{ statusLabel }}</span>
        </p>
      </div>
    </header>

    <div class="mx-page__body mx-task-detail__body">
      <p v-if="loading && !task" class="mx-hint">{{ t('common.loading') }}</p>
      <p v-else-if="!task" class="mx-hint mx-hint--error">{{ errorText || t('agent.taskDetailLoadFailed') }}</p>

      <template v-else-if="folderPickerOpen">
        <div data-testid="mx-task-folder-picker">
          <SettingsSection :title="t('taskBoard.detail.folderLabel')">
            <div class="mx-panel-block">
              <button
                type="button"
                class="mx-picker-row"
                :class="{ 'is-selected': currentFolderId === null }"
                data-testid="move-target-root"
                :disabled="folderSaving"
                @click="requestFolderMove(null, t('taskFolder.moveToRoot'))"
              >
                <span class="mx-picker-row__text">
                  <span class="mx-picker-row__label">{{ t('taskFolder.moveToRoot') }}</span>
                </span>
                <span class="mx-picker-row__check" aria-hidden="true">{{ currentFolderId === null ? '✓' : '' }}</span>
              </button>
              <button
                v-for="item in folderTreeOptions"
                :key="item.id"
                type="button"
                class="mx-picker-row"
                :class="{ 'is-selected': currentFolderId === item.id }"
                :style="{ paddingLeft: `${14 + (item.depth + 1) * 18}px` }"
                :data-testid="`move-target-${item.id}`"
                :disabled="folderSaving"
                @click="requestFolderMove(item.id, item.name)"
              >
                <span class="mx-picker-row__text">
                  <span class="mx-picker-row__label">{{ item.name }}</span>
                </span>
                <span class="mx-picker-row__check" aria-hidden="true">{{ currentFolderId === item.id ? '✓' : '' }}</span>
              </button>
            </div>
          </SettingsSection>
        </div>
      </template>

      <template v-else-if="selectedEvent">
        <div data-testid="mx-task-event-detail">
          <SettingsSection :title="t('agent.taskEventBasicInfo')">
            <div class="mx-kv-row">
              <span class="mx-kv-row__label">{{ eventActorName(selectedEvent) }}</span>
              <span class="mx-kv-row__value">{{ formatBackendDateTime(selectedEvent.created_at) }}</span>
            </div>
            <div class="mx-kv-row">
              <span class="mx-kv-row__label">{{ t('agent.activityStatusLabel') }}</span>
              <span class="mx-kv-row__value">
                <template v-if="eventKind(selectedEvent) === 'transition'">
                  {{ taskStatusText(selectedEvent.from_status!) }} → {{ taskStatusText(selectedEvent.to_status!) }}
                </template>
                <template v-else>
                  {{ t(`agent.taskEventKind.${eventKind(selectedEvent)}`) }}
                </template>
              </span>
            </div>
          </SettingsSection>

          <SettingsSection v-if="eventContent(selectedEvent)" :title="t('agent.taskEventContentLabel')">
            <div class="mx-task-detail__markdown-wrap">
              <MarkdownContent :content="eventContent(selectedEvent)" class="mx-task-detail__markdown" />
            </div>
          </SettingsSection>

          <!-- #788：事件附件（纯附件评论时上面那段没有正文，这里仍要能看见挂的东西） -->
          <SettingsSection
            v-if="(selectedEvent.attachments ?? []).length > 0"
            :title="t('agent.taskAttachmentsLabel')"
          >
            <MobileTaskAttachmentList
              :attachments="selectedEvent.attachments ?? []"
              :team-id="task.team_id ?? null"
              compact
            />
          </SettingsSection>
        </div>
      </template>

      <template v-else>
        <p v-if="errorText" class="mx-task-detail__notice">{{ errorText }}</p>

        <SettingsSection :title="t('agent.taskDetail')">
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskTitleLabel') }}</span>
            <span class="mx-kv-row__value mx-task-detail__title-value">{{ title }}</span>
          </div>
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.activityStatusLabel') }}</span>
            <span class="mx-kv-row__value mx-task-detail__status" :data-status="task.status">{{ statusLabel }}</span>
          </div>
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskPriorityLabel') }}</span>
            <span class="mx-kv-row__value">{{ priorityLabel }}</span>
          </div>
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskAssigneeLabel') }}</span>
            <span class="mx-kv-row__value">{{ assigneeLabel || t('common.unknown') }}</span>
          </div>
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskCurrentStageLabel') }}</span>
            <span class="mx-kv-row__value" data-testid="mx-task-current-stage">{{ currentStageLabel }}</span>
          </div>
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskCreatedAtLabel') }}</span>
            <span class="mx-kv-row__value">{{ createdAtLabel }}</span>
          </div>
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.memoryUpdatedLabel') }}</span>
            <span class="mx-kv-row__value">{{ updatedAtLabel }}</span>
          </div>
          <div v-if="task.room_id" class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskRoomLabel') }}</span>
            <span class="mx-kv-row__value">#{{ task.room_id }}</span>
          </div>
          <!-- #570：所属目录（iOS 导航行，点入二级子页选择目录） -->
          <button
            v-if="folders.length > 0"
            type="button"
            class="mx-kv-row mx-kv-row--link"
            :disabled="folderSaving"
            :aria-label="t('taskBoard.detail.folderLabel')"
            data-testid="mx-task-folder-select"
            @click="folderPickerOpen = true"
          >
            <span class="mx-kv-row__label">{{ t('taskBoard.detail.folderLabel') }}</span>
            <span class="mx-kv-row__right">
              <span class="mx-kv-row__value" data-testid="mx-task-folder-current">{{ currentFolderLabel }}</span>
              <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
            </span>
          </button>

          <!-- #762：Operator 三动作（暂停 / 恢复推进 / 取消）——终态任务不给入口，与 PC 同口径 -->
          <div v-if="!isTerminalTask" class="mx-panel-actions" data-testid="mx-task-actions">
            <button
              v-if="task.status === 'ON_HOLD'"
              type="button"
              class="mx-btn mx-btn--primary"
              data-testid="mx-task-action-resume"
              @click="openActionDialog('resume')"
            >
              {{ t('agent.taskActionResume') }}
            </button>
            <button
              v-else
              type="button"
              class="mx-btn"
              data-testid="mx-task-action-hold"
              @click="openActionDialog('hold')"
            >
              {{ t('agent.taskActionHold') }}
            </button>
            <button
              type="button"
              class="mx-btn mx-btn--danger"
              data-testid="mx-task-action-cancel"
              @click="openActionDialog('cancel')"
            >
              {{ t('agent.taskActionCancel') }}
            </button>
          </div>
        </SettingsSection>

        <p v-if="folderError" class="mx-task-detail__notice" data-testid="mx-task-folder-error">{{ folderError }}</p>

        <SettingsSection :title="t('agent.taskWorkflowLabel')">
          <div class="mx-task-detail__graph-wrap">
            <AgentTaskWorkflowGraph
              :task="task"
              :events="events"
              :creator-label="creatorLabel"
              :assignee-label="assigneeLabel"
              :reviewer-label="reviewerLabel"
              :actor-label="actorLabel"
            />
          </div>
        </SettingsSection>

        <SettingsSection :title="t('agent.taskDescriptionLabel')">
          <div v-if="description" class="mx-task-detail__markdown-wrap">
            <MarkdownContent :content="description" class="mx-task-detail__markdown" />
          </div>
          <p v-else class="mx-empty">{{ t('agent.noTaskDescription') }}</p>
        </SettingsSection>

        <SettingsSection v-if="taskAttachments.length > 0" :title="t('agent.taskAttachmentsLabel')">
          <MobileTaskAttachmentList :attachments="taskAttachments" :team-id="task.team_id ?? null" />
        </SettingsSection>

        <SettingsSection v-if="blockReason" :title="t('agent.taskBlockReasonLabel')">
          <div class="mx-task-detail__markdown-wrap">
            <MarkdownContent :content="blockReason" class="mx-task-detail__markdown mx-task-detail__markdown--warn" />
          </div>
        </SettingsSection>

        <SettingsSection v-if="dependencies.length > 0" :title="t('agent.taskDependsOnLabel')">
          <div v-for="dep in dependencies" :key="dep.task_id" class="mx-kv-row">
            <span class="mx-kv-row__label">#{{ dep.task_id }}</span>
            <span class="mx-kv-row__value">{{ dependencyLabel(dep) }}</span>
          </div>
        </SettingsSection>

        <!-- #613：事件时间线（手机端标准表格 + 点击进子菜单查看详情） -->
        <SettingsSection :title="t('agent.taskEventsLabel')" data-testid="mx-task-events">
          <div class="mx-task-detail__events">
            <div v-if="eventsError" class="task-timeline__error">
              <span>{{ eventsError }}</span>
              <button
                type="button"
                class="task-timeline__retry"
                @click="taskId !== null && loadEvents(taskId).catch(console.error)"
              >
                {{ t('agent.taskEventsRetry') }}
              </button>
            </div>

            <div v-else-if="(eventsLoading || loading) && events.length === 0" class="task-timeline__empty">
              {{ t('common.loading') }}
            </div>

            <div v-else-if="events.length === 0" class="task-timeline__empty">
              {{ t('agent.taskEventsEmpty') }}
            </div>

            <template v-else>
              <button
                v-if="hasMoreEvents"
                type="button"
                class="task-timeline__more"
                :disabled="eventsLoadingMore"
                @click="loadEarlierEvents().catch(console.error)"
              >
                {{ eventsLoadingMore ? t('agent.taskEventsLoadingMore') : t('agent.taskEventsLoadMore') }}
              </button>

              <ol class="task-timeline__list">
                <li
                  v-for="event in timelineEvents"
                  :key="event.id"
                  class="task-timeline__item"
                  :data-kind="eventKind(event)"
                >
                  <button
                    type="button"
                    class="mx-event-row"
                    @click="selectedEvent = event"
                  >
                    <span class="mx-event-row__main">
                      <span class="mx-event-row__meta">
                        <span class="mx-event-row__actor">{{ eventActorName(event) }}</span>
                        <span class="mx-event-row__time">{{ formatBackendDateTime(event.created_at) }}</span>
                        <template v-if="eventKind(event) === 'transition'">
                          <span class="mx-event-row__badge">{{ taskStatusText(event.from_status!) }}</span>
                          <span class="mx-event-row__arrow" aria-hidden="true">→</span>
                          <span class="mx-event-row__badge">{{ taskStatusText(event.to_status!) }}</span>
                        </template>
                        <span v-else class="mx-event-row__badge">
                          {{ t(`agent.taskEventKind.${eventKind(event)}`) }}
                        </span>
                      </span>
                      <span v-if="eventExcerpt(event)" class="mx-event-row__excerpt">
                        {{ eventExcerpt(event) }}
                      </span>
                      <span
                        v-if="(event.attachments ?? []).length > 0"
                        class="mx-event-row__attachments"
                        data-testid="mx-task-event-attachment-count"
                      >
                        {{ t('agent.taskAttachmentsLabel') }} · {{ (event.attachments ?? []).length }}
                      </span>
                    </span>
                    <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
                  </button>
                </li>
              </ol>
            </template>
          </div>

          <!-- #762：人工评论（提交后直接进同一条事件时间线；终态任务仍可评论但标明仅作记录） -->
          <form
            class="mx-task-detail__comment"
            data-testid="mx-task-comment-form"
            @submit.prevent="submitComment"
          >
            <textarea
              v-model="commentDraft"
              class="mx-textarea mx-task-detail__comment-input"
              rows="3"
              :placeholder="t('agent.taskCommentPlaceholder')"
              :aria-label="t('agent.taskCommentPlaceholder')"
              :disabled="commentSubmitting"
              data-testid="mx-task-comment-input"
              @keydown="handleCommentKeydown"
            ></textarea>
            <p
              v-if="isTerminalTask"
              class="mx-task-detail__comment-hint"
              data-testid="mx-task-comment-terminal-hint"
            >
              {{ t('agent.taskCommentTerminalHint') }}
            </p>
            <MobileTaskAttachmentPicker
              :model="commentAttachments"
              :team-id="task.team_id ?? null"
              :disabled="commentSubmitting"
              test-id="mx-task-comment-attachment"
            />
            <p
              v-if="commentError"
              class="mx-task-detail__comment-error"
              data-testid="mx-task-comment-error"
            >
              {{ commentError }}
            </p>
            <button
              type="submit"
              class="mx-btn mx-btn--primary"
              :disabled="!canSubmitComment"
              data-testid="mx-task-comment-submit"
            >
              {{ commentSubmitting ? t('agent.taskCommentSending') : t('agent.taskCommentSend') }}
            </button>
          </form>
        </SettingsSection>
      </template>
    </div>

    <div
      v-if="pendingFolderMove"
      class="mx-alert-backdrop"
      role="alertdialog"
      aria-modal="true"
      :aria-label="t('taskBoard.detail.folderLabel')"
      data-testid="mx-task-folder-confirm"
      @click.self="pendingFolderMove = null"
    >
      <div class="mx-alert-card">
        <h3 class="mx-alert-title">{{ t('taskBoard.detail.folderLabel') }}</h3>
        <p class="mx-alert-message">{{ t('taskFolder.moveConfirmMsg', { name: pendingFolderMove.label }) }}</p>
        <div class="mx-alert-actions">
          <button
            type="button"
            class="mx-alert-btn"
            data-testid="move-confirm-cancel"
            @click="pendingFolderMove = null"
          >
            {{ t('common.cancel') }}
          </button>
          <button
            type="button"
            class="mx-alert-btn mx-alert-btn--primary"
            data-testid="move-confirm-ok"
            @click="confirmFolderMove"
          >
            {{ t('common.confirm') }}
          </button>
        </div>
      </div>
    </div>

    <!-- #762：Operator 操作确认弹窗（备注选填，可留空）——沿用现成的 .mx-alert-* 卡片语言 -->
    <div
      v-if="pendingAction"
      class="mx-alert-backdrop"
      role="alertdialog"
      aria-modal="true"
      :aria-label="actionDialogTitle"
      data-testid="mx-task-action-dialog"
      @click.self="closeActionDialog"
    >
      <form class="mx-alert-card mx-task-action-card" @submit.prevent="confirmTaskAction">
        <h3 class="mx-alert-title">{{ actionDialogTitle }}</h3>
        <label class="mx-task-action__field">
          <span class="mx-task-action__label">{{ t('agent.taskActionNoteLabel') }}</span>
          <textarea
            v-model="actionNote"
            class="mx-textarea mx-task-action__textarea"
            rows="3"
            :placeholder="t('agent.taskActionNotePlaceholder')"
            :disabled="actionSubmitting"
            data-testid="mx-task-action-note-input"
            @keydown="handleActionNoteKeydown"
          ></textarea>
        </label>
        <MobileTaskAttachmentPicker
          :model="actionAttachments"
          :team-id="task?.team_id ?? null"
          :disabled="actionSubmitting"
          test-id="mx-task-action-attachment"
        />
        <p v-if="actionError" class="mx-task-action__error" data-testid="mx-task-action-error">
          {{ actionError }}
        </p>
        <div class="mx-alert-actions">
          <button
            type="button"
            class="mx-alert-btn"
            :disabled="actionSubmitting"
            data-testid="mx-task-action-dismiss"
            @click="closeActionDialog"
          >
            {{ t('common.cancel') }}
          </button>
          <button
            type="submit"
            class="mx-alert-btn mx-alert-btn--primary"
            :class="{ 'mx-alert-btn--danger': pendingAction === 'cancel' }"
            :disabled="actionSubmitting"
            data-testid="mx-task-action-confirm"
          >
            {{ actionSubmitting ? t('agent.taskActionSubmitting') : t('agent.taskActionConfirm') }}
          </button>
        </div>
      </form>
    </div>
  </section>
</template>

<style scoped>
.mx-task-detail__body {
  padding: 12px 14px 28px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  background: var(--mx-settings-bg, var(--bg-app));
}

.mx-task-detail__notice {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--state-danger) 12%, transparent);
  color: var(--state-danger);
  font-size: 0.84rem;
}

.mx-task-detail__title-value {
  max-width: 65%;
  white-space: normal;
  text-align: right;
  line-height: 1.4;
}

.mx-task-detail__status {
  font-weight: 500;
}

/* #570：所属目录行 —— 值在左、「编辑」在右（触达区 ≥ 44px 的移动端点击目标）。 */
.mx-task-detail__folder {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
}

.mx-task-detail__folder-edit {
  flex: 0 0 auto;
  min-height: 32px;
  padding: 4px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 0.78rem;
  line-height: 1.4;
  cursor: pointer;
}

.mx-task-detail__folder-edit:disabled {
  opacity: 0.6;
  cursor: default;
}

.mx-task-detail__status[data-status='IN_PROGRESS'],
.mx-task-detail__status[data-status='REVIEWING'],
.mx-task-detail__status[data-status='WAIT_REVIEW'] {
  color: var(--state-info);
}

.mx-task-detail__status[data-status='DONE'] {
  color: var(--state-success);
}

.mx-task-detail__status[data-status='CANCELLED'],
.mx-task-detail__status[data-status='ON_HOLD'] {
  color: var(--state-danger);
}

.mx-task-detail__markdown-wrap {
  padding: 12px 14px;
}

.mx-task-detail__markdown {
  font-size: 0.9rem;
  line-height: 1.6;
  color: var(--text-primary);
}

.mx-task-detail__markdown--warn {
  color: var(--state-danger);
}

.mx-task-detail__graph-wrap :deep(.task-workflow-graph) {
  background: transparent;
  border-radius: 0;
  padding: 14px;
}

/* #613：事件时间线按手机端标准表格展示，点击行进入事件详情子页。 */
.mx-task-detail__events {
  padding: 0;
}

.mx-event-row__attachments {
  display: block;
  margin-top: 2px;
  color: var(--state-info);
  font-size: 0.72rem;
}

.task-timeline__error {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  color: var(--state-danger);
  font-size: 0.84rem;
}

.task-timeline__retry {
  margin-left: auto;
  min-height: 36px;
  padding: 4px 12px;
  border-radius: 8px;
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.78rem;
  cursor: pointer;
}

.task-timeline__empty {
  padding: 14px;
  color: var(--text-tertiary);
  font-size: 0.86rem;
}

.task-timeline__more {
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--state-info);
  font: inherit;
  font-size: 0.85rem;
  text-align: center;
  cursor: pointer;
}

.task-timeline__more:disabled {
  opacity: 0.5;
  cursor: default;
}

.task-timeline__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.task-timeline__item {
  border-bottom: 1px solid var(--border-subtle);
}

.task-timeline__item:last-child {
  border-bottom: 0;
}

.mx-event-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 48px;
  padding: 11px 14px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-event-row:active {
  background: var(--surface-panel-muted);
}

.mx-event-row__main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mx-event-row__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  font-size: 0.84rem;
}

.mx-event-row__actor {
  font-weight: 600;
  color: var(--text-primary);
}

.mx-event-row__time {
  color: var(--text-tertiary);
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
}

.mx-event-row__badge {
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--border-subtle);
  background: var(--surface-panel-muted);
  color: var(--text-secondary);
  font-size: 0.74rem;
}

.mx-event-row__arrow {
  color: var(--text-tertiary);
  font-size: 0.74rem;
}

.mx-event-row__excerpt {
  color: var(--text-secondary);
  font-size: 0.82rem;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mx-picker-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 48px;
  padding: 12px 14px;
  border: 0;
  border-top: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 0.94rem;
  text-align: left;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-picker-row:first-child {
  border-top: 0;
}

.mx-picker-row:active {
  background: var(--surface-panel-muted);
}

.mx-picker-row.is-selected {
  background: color-mix(in srgb, var(--state-info) 6%, transparent);
}

.mx-picker-row__text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mx-picker-row__label {
  color: var(--text-primary);
  font-size: 0.94rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mx-picker-row__check {
  flex: 0 0 auto;
  width: 20px;
  text-align: center;
  color: var(--state-info);
  font-size: 1rem;
  font-weight: 600;
}

.mx-alert-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(6, 10, 16, 0.45);
  backdrop-filter: blur(6px);
}

.mx-alert-card {
  width: min(300px, 100%);
  border-radius: 16px;
  background: var(--surface-panel);
  border: 1px solid var(--border-subtle);
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
  overflow: hidden;
  text-align: center;
}

.mx-alert-title {
  margin: 18px 16px 6px;
  font-size: 1.05rem;
  font-weight: 600;
  color: var(--text-primary);
}

.mx-alert-message {
  margin: 0 16px 18px;
  font-size: 0.88rem;
  line-height: 1.45;
  color: var(--text-secondary);
}

.mx-alert-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  border-top: 1px solid var(--border-subtle);
}

.mx-alert-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 48px;
  padding: 0 12px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 0.96rem;
  font-weight: 500;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-alert-btn + .mx-alert-btn {
  border-left: 1px solid var(--border-subtle);
}

.mx-alert-btn:active {
  background: var(--surface-panel-muted);
}

.mx-alert-btn--primary {
  color: var(--state-info);
  font-weight: 600;
}

/* #762：人工评论区 —— 挂在事件时间线卡片底部（与 PC 同一相对位置：时间线 → 评论）。
   输入框字号走 `.mx-textarea` 的 1rem（≥16px，iOS 聚焦不放大），按钮 44px 触达区。 */
.mx-task-detail__comment {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px 14px;
  border-top: 1px solid var(--border-subtle);
}

.mx-task-detail__comment-input {
  min-height: 84px;
}

.mx-task-detail__comment-hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: 0.78rem;
  line-height: 1.45;
}

.mx-task-detail__comment-error {
  margin: 0;
  color: var(--state-danger);
  font-size: 0.84rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

/* #762：Operator 操作确认弹窗（备注输入 + 取消 / 确认）。 */
.mx-task-action-card {
  width: min(340px, 100%);
  text-align: left;
}

.mx-task-action__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 16px;
}

.mx-task-action__label {
  color: var(--text-tertiary);
  font-size: 0.78rem;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.mx-task-action__textarea {
  min-height: 84px;
}

.mx-task-action__error {
  margin: 8px 16px 0;
  color: var(--state-danger);
  font-size: 0.84rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.mx-task-action-card .mx-alert-actions {
  margin-top: 16px;
}

.mx-alert-btn--danger {
  color: var(--state-danger);
  font-weight: 600;
}

/* 浅色系下 `--state-danger`(#d94d46) 压在 16% 染底上只有 4.12:1（< WCAG AA 4.5），
   浅色分支换成本仓既有的危险文字 token `--text-danger-strong`(#b02a37)；
   深色系 `--state-danger` 已经是 5.77:1，不动。 */
:root[data-theme='light'] .mx-btn--danger,
:root[data-theme='light'] .mx-alert-btn--danger {
  color: var(--text-danger-strong);
}
</style>
