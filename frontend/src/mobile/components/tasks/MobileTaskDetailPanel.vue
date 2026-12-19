<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import MarkdownContent from '../../../components/ui/MarkdownContent.vue';
import AgentTaskWorkflowGraph from '../../../components/agent/AgentTaskWorkflowGraph.vue';
import TaskFolderPickerModal from '../../../components/console/tasks/TaskFolderPickerModal.vue';
import SettingsSection from '../settings/SettingsSection.vue';
import MobileBackButton from '../MobileBackButton.vue';
import { getTeamTaskFolders as fetchTeamTaskFolders, moveTaskToFolder } from '../../../api/taskFolders';
import { getTaskEventsPage } from '../../../api';
import {
  getTaskEvents,
  getTaskEventsTotal,
  getTeamTaskFolders,
  prependTaskEvents,
  setTaskEvents,
  setTeamTaskFolders,
} from '../../../realtime/runtimeStore';
import type { AgentTask, AgentTaskDependencySummary, AgentTaskEvent, TaskFolder } from '../../../types';
import AgentTaskEventTimeline from '../../../components/agent/AgentTaskEventTimeline.vue';
import { formatBackendDateTime } from '../../../utils';
import { resolveAgentName, taskOwnerName, taskReviewerName } from './taskView';

/**
 * 任务详情面板（#502；#570 加「所属目录」显示与编辑；#613 加「事件时间线」）。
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
const ownerLabel = computed(() => (props.task ? taskOwnerName(props.task, props.nameById) : ''));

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
const eventsTotal = computed(() => getTaskEventsTotal(taskId.value));
const hasMoreEvents = computed(() => events.value.length < eventsTotal.value);

const eventsLoading = ref(false);
const eventsLoadingMore = ref(false);
const eventsError = ref('');

/** 时间线里的操作者名：与 PC 同一口径（系统/操作者由组件自己拦，其余按成员表解析，查不到回退 #id）。 */
function eventActorLabel(id: number): string {
  if (id <= 0) {
    return t('common.none');
  }
  return actorLabel(id) || `#${id}`;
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

watch(
  taskId,
  (id) => {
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
      <MobileBackButton @click="emit('back')" />

      <div class="mx-page__title-block">
        <h1 class="mx-page__title mx-page__title--detail">{{ title || t('agent.taskDetail') }}</h1>
        <p class="mx-page__subtitle">
          <span v-if="task">#{{ task.id }}</span>
          <span v-if="task"> · {{ statusLabel }}</span>
        </p>
      </div>
    </header>

    <div class="mx-page__body mx-task-detail__body">
      <p v-if="loading && !task" class="mx-hint">{{ t('common.loading') }}</p>
      <p v-else-if="!task" class="mx-hint mx-hint--error">{{ errorText || t('agent.taskDetailLoadFailed') }}</p>

      <template v-else>
        <p v-if="errorText" class="mx-task-detail__notice">{{ errorText }}</p>

        <SettingsSection :title="t('agent.taskDetail')">
          <div class="mx-task-detail__title-row">
            <p class="mx-task-detail__title">{{ title }}</p>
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
            <span class="mx-kv-row__label">{{ t('agent.taskReviewerLabel') }}</span>
            <span class="mx-kv-row__value">{{ reviewerLabel || t('common.none') }}</span>
          </div>
          <div v-if="ownerLabel && ownerLabel !== assigneeLabel" class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.taskWorkflowLabel') }}</span>
            <span class="mx-kv-row__value">{{ ownerLabel }}</span>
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
          <!-- #570：所属目录（与桌面看板详情同文案 key / 同「根级」标签），带可编辑入口 -->
          <div v-if="folders.length > 0" class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('taskBoard.detail.folderLabel') }}</span>
            <span class="mx-kv-row__value mx-task-detail__folder">
              <span data-testid="mx-task-folder-current">{{ currentFolderLabel }}</span>
              <button
                type="button"
                class="mx-task-detail__folder-edit"
                :disabled="folderSaving"
                :aria-label="t('taskBoard.detail.folderLabel')"
                data-testid="mx-task-folder-select"
                @click="folderPickerOpen = true"
              >{{ t('common.edit') }}</button>
            </span>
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

        <!-- #613：事件时间线 —— 复用 PC 同一个 `AgentTaskEventTimeline`（同一套事件类型/文案/展开口径），
             外层把字号与触控高度提到手机端尺寸（覆盖见 style 里的 :deep 块） -->
        <SettingsSection :title="t('agent.taskEventsLabel')">
          <div class="mx-task-detail__events" data-testid="mx-task-events">
            <AgentTaskEventTimeline
              :events="events"
              :total="eventsTotal"
              :loading="eventsLoading || loading"
              :loading-more="eventsLoadingMore"
              :has-more="hasMoreEvents"
              :error="eventsError"
              :actor-label="eventActorLabel"
              @load-more="loadEarlierEvents().catch(console.error)"
              @retry="taskId !== null && loadEvents(taskId).catch(console.error)"
            />
          </div>
        </SettingsSection>

        <!-- #570：与桌面详情复用同一个目录选择控件（根级 + 树形缩进 + 确认提交） -->
        <TaskFolderPickerModal
          :open="folderPickerOpen"
          :title="t('taskBoard.detail.folderLabel')"
          :folders="folders"
          :root-label="t('taskFolder.moveToRoot')"
          :initial-folder-id="currentFolderId"
          :z-index="95"
          @confirm="handleFolderConfirm"
          @close="folderPickerOpen = false"
        />
      </template>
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

.mx-task-detail__title-row {
  padding: 12px 14px;
}

.mx-task-detail__title {
  margin: 0;
  font-size: 0.98rem;
  font-weight: 600;
  line-height: 1.45;
  color: var(--text-primary);
  word-break: break-word;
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

/* #613：事件时间线（复用 PC `AgentTaskEventTimeline`）。
   外层补内边距；字号与可点高度按手机端尺寸抬高（PC 那套是 0.7rem 的紧凑排版 + 2px 内边距的按钮）。 */
.mx-task-detail__events {
  padding: 12px 14px;
}

.mx-task-detail__events :deep(.task-timeline) {
  margin-top: 0;
}

/* 分组标题已由 `SettingsSection` 给出：组件自带的那行标题不再重复显示（「共 N 条」保留）。 */
.mx-task-detail__events :deep(.task-timeline__title) {
  display: none;
}

.mx-task-detail__events :deep(.task-timeline__head) {
  margin-bottom: 10px;
}

.mx-task-detail__events :deep(.task-timeline__total) {
  font-size: 0.76rem;
}

.mx-task-detail__events :deep(.task-timeline__summary) {
  min-height: 44px;
  margin: 0;
  padding: 6px;
  gap: 4px;
  font-size: 0.8rem;
}

/* PC 那行 meta 是 `nowrap` + `overflow: hidden`（宽弹窗放得下）；393px 下「操作者 + 时间 + 旧状态 → 新状态」
   放不下，会把新状态和右侧箭头裁掉。手机端改成可折行，宁可占两行也不裁字。 */
.mx-task-detail__events :deep(.task-timeline__meta) {
  flex-wrap: wrap;
  white-space: normal;
  row-gap: 2px;
}

.mx-task-detail__events :deep(.task-timeline__excerpt) {
  font-size: 0.78rem;
}

.mx-task-detail__events :deep(.task-timeline__chevron) {
  font-size: 0.8rem;
}

.mx-task-detail__events :deep(.task-timeline__more) {
  min-height: 44px;
  font-size: 0.8rem;
}

.mx-task-detail__events :deep(.task-timeline__retry) {
  min-height: 36px;
  padding: 4px 14px;
  font-size: 0.78rem;
}

.mx-task-detail__events :deep(.task-timeline__detail-text) {
  font-size: 0.84rem;
}
</style>
