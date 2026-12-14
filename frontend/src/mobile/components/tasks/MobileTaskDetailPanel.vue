<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import MarkdownContent from '../../../components/ui/MarkdownContent.vue';
import AgentTaskWorkflowGraph from '../../../components/agent/AgentTaskWorkflowGraph.vue';
import TaskFolderPickerModal from '../../../components/console/tasks/TaskFolderPickerModal.vue';
import SettingsSection from '../settings/SettingsSection.vue';
import MobileBackButton from '../MobileBackButton.vue';
import { getTeamTaskFolders as fetchTeamTaskFolders, moveTaskToFolder } from '../../../api/taskFolders';
import { getTeamTaskFolders, setTeamTaskFolders } from '../../../realtime/runtimeStore';
import type { AgentTask, AgentTaskDependencySummary, TaskFolder } from '../../../types';
import { formatBackendDateTime } from '../../../utils';
import { resolveAgentName, taskOwnerName, taskReviewerName } from './taskView';

/**
 * 任务详情面板（#502；#570 加「所属目录」显示与编辑）。
 *
 * 数据来源优先详情接口（`getTaskDetail`），未到达前用列表快照垫着，绝不出现空白屏；
 * 详情失败时保留快照并给一行提示（与 PC `AgentTaskDetailModal` 同一句 `agent.taskDetailLoadFailed`）。
 *
 * 目录（#570）：与桌面任务看板同一套 —— 目录列表来自 `getTeamTaskFolders`（`api/taskFolders`，
 * 缓存进 `runtimeStore`），改目录调 `moveTaskToFolder`，成功后把新任务快照 emit 给页面，
 * 由页面同时更新「详情」与「列表」两份状态（本组件不持有列表）。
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
</style>
