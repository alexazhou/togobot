<script setup lang="ts">
/**
 * #558 T8：任务视图容器（目录侧边栏 + 看板 + 详情弹窗）。
 *
 * 分工（step2 §3）：
 * - 纯逻辑全在 `utils/taskBoard.ts`（冻结面，本文件不另算一份口径）；
 * - 展示组件（`TaskFolderSidebar` / `TaskKanbanToolbar` / `TaskKanbanBoard` / 详情弹窗）只 emit；
 * - **所有请求、store 写入、错误提示、选中态回退都收在这里**，这样「失败后谁负责回滚」只有一个答案。
 *
 * 两处数字不同源（冻结清单 §4.2，验收按各自口径核，不要互相对数）：
 * - 看板列头 / 顶栏汇总 = **已加载且筛选后**的卡片数（受 `tasks.json` limit 影响）；
 * - 目录徽标 / 删除确认框 = `counts.json` 的**服务端全量**子树口径。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { getTeamTasks } from '../../../api';
import {
  createTeamTaskFolder,
  deleteTeamTaskFolder,
  getTeamTaskFolderCountsBundle,
  getTeamTaskFolders as fetchTeamTaskFolders,
  modifyTeamTaskFolder,
  moveTaskToFolder,
} from '../../../api/taskFolders';
import {
  getTeamTaskFolders,
  getTeamTasks as getCachedTeamTasks,
  removeTeamTaskFolder,
  setTeamTaskFolders,
  setTeamTasks,
  upsertTeamTaskFolder,
} from '../../../realtime/runtimeStore';
import type { AgentInfo, AgentTask, TaskFolder, TaskFolderTaskCounts } from '../../../types';
import {
  buildChildProgressMap,
  buildTaskBoardView,
  countActiveTasksByFolder,
  folderPath,
  type TaskBoardFilters,
  type TaskScope,
} from '../../../utils/taskBoard';
import { displayName } from '../../../utils';
import { getAgentAvatarUrl } from '../../../avatar';
import { VIEWPORT_QUERIES } from '../../../responsive/breakpoints';
import AgentTaskDetailModal from '../../agent/AgentTaskDetailModal.vue';
import ErrorBanner from '../../ui/ErrorBanner.vue';
import TaskFolderSidebar from './TaskFolderSidebar.vue';
import TaskKanbanBoard from './TaskKanbanBoard.vue';
import TaskKanbanToolbar from './TaskKanbanToolbar.vue';

const props = defineProps<{
  teamId: number;
  /** 只有任务视图可见时才拉数据（切回对话不浪费请求）。 */
  active: boolean;
  agents: AgentInfo[];
  /** 父级要求强刷的令牌（WS 重连等）。 */
  refreshToken: number;
}>();

const emit = defineEmits<{
  /** 点卡片上的处理人头像：交给页面打开 Agent 活动弹窗。 */
  'open-agent': [agentId: number];
}>();

const { t } = useI18n();

const DROPDOWN_BREAKPOINT = VIEWPORT_QUERIES.layoutNarrow;
/** counts 刷新去抖：WS 连推多条 task_changed 时不要把 counts 接口打成连发。 */
const COUNTS_DEBOUNCE_MS = 300;

const tasks = computed<AgentTask[]>(() => getCachedTeamTasks(props.teamId));
const folders = computed<TaskFolder[]>(() => getTeamTaskFolders(props.teamId));

const scope = ref<TaskScope>('all');
const filters = ref<TaskBoardFilters>({});
const showCancelled = ref(false);
const selectedTaskId = ref<number | null>(null);

const counts = ref<TaskFolderTaskCounts[]>([]);
/** counts 接口返回的「未归类」活跃数（后端未提供则为 null）。 */
const serverUnfiledActive = ref<number | null>(null);

const loading = ref(false);
const foldersLoading = ref(false);
const hasLoaded = ref(false);
const errorMessage = ref('');
const folderErrorMessage = ref('');

const isNarrow = ref(false);
const drawerOpen = ref(false);
let narrowMediaQuery: MediaQueryList | null = null;
let countsTimer: ReturnType<typeof setTimeout> | null = null;

const boardView = computed(() => buildTaskBoardView({
  tasks: tasks.value,
  folders: folders.value,
  scope: scope.value,
  filters: filters.value,
  showCancelled: showCancelled.value,
}));

const childProgress = computed(() => buildChildProgressMap(tasks.value));

const agentLabels = computed<Record<number, string>>(() => {
  const labels: Record<number, string> = {};
  for (const agent of props.agents) {
    if (typeof agent.id === 'number' && Number.isFinite(agent.id)) {
      labels[agent.id] = displayName(agent);
    }
  }
  return labels;
});

const agentAvatars = computed<Record<number, string>>(() => {
  const avatars: Record<number, string> = {};
  for (const agent of props.agents) {
    if (typeof agent.id === 'number' && Number.isFinite(agent.id)) {
      avatars[agent.id] = getAgentAvatarUrl(agent.name);
    }
  }
  return avatars;
});

const breadcrumb = computed<TaskFolder[]>(() => (
  typeof scope.value === 'number' ? folderPath(folders.value, scope.value) : []
));

/**
 * 系统视图（「全部任务」「未归类」）的徽标数。
 *
 * 口径优先级：服务端 counts 顶层字段 → 客户端 `countActiveTasksByFolder` 估算
 * （仅当任务已加载完，否则给 null 显示「—」，绝不拿「还没加载」冒充 0）。
 */
/** 系统视图的两个徽标数 + 这个数是不是客户端估算（同一次计算里给出，避免「值和标注」两处口径漂移）。 */
const systemViewCounts = computed<{
  all: number | null;
  unfiled: number | null;
  degraded: boolean;
}>(() => {
  const fromServer = serverUnfiledActive.value === null ? null : serverSystemViewCounts();
  if (fromServer) {
    return { ...fromServer, degraded: false };
  }
  if (!hasLoaded.value) {
    return { all: null, unfiled: null, degraded: false };
  }
  const fallback = countActiveTasksByFolder(tasks.value, folders.value);
  return { all: fallback.all, unfiled: fallback.unfiled, degraded: true };
});

const systemCounts = computed<{ all: number | null; unfiled: number | null }>(() => ({
  all: systemViewCounts.value.all,
  unfiled: systemViewCounts.value.unfiled,
}));

/**
 * 服务端口径的系统视图计数；拿不全就返回 null（交给客户端估算 + 降级标注）。
 *
 * 「全部任务」后端没有直接字段，但可以**无损**算出来：`active_count` 是子树聚合，
 * 只把**根目录**（`parent_id` 为 null，或父目录不在列表里的孤儿）的项相加不会重复计数，
 * 再加上 `unfiled_active_count` 就是全量活跃数。任一根目录缺 counts 条目 ⇒ 说明数字不全，
 * 直接返回 null（宁可显示 `—`，也不给一个少算的和）。
 */
function serverSystemViewCounts(): { all: number; unfiled: number } | null {
  const unfiled = serverUnfiledActive.value;
  if (unfiled === null) {
    return null;
  }
  const byFolder = new Map(counts.value.map((entry) => [entry.folder_id, entry.active_count]));
  const known = new Set(folders.value.map((folder) => folder.id));
  let inFolders = 0;
  for (const folder of folders.value) {
    const isRoot = folder.parent_id === null || !known.has(folder.parent_id);
    if (!isRoot) {
      continue;
    }
    const active = byFolder.get(folder.id);
    if (typeof active !== 'number') {
      return null;
    }
    inFolders += active;
  }
  return { all: unfiled + inFolders, unfiled };
}

/**
 * 数字是不是「客户端估算」。
 *
 * 判据是**来源**而不是「值看起来对不对」：只有 counts 服务端数据真的够算出这两个数
 * （未归类活跃数给了 **且** 每个根目录都有 counts 条目）才算服务端口径；其余情况
 * （接口失败、字段缺失、根目录条目不全）都只能拿已加载任务自算，必须标注，
 * 否则就是拿估算冒充全量。
 */
const systemCountsDegraded = computed(() => systemViewCounts.value.degraded);

const selectedTask = computed<AgentTask | null>(() => (
  selectedTaskId.value === null
    ? null
    : tasks.value.find((task) => task.id === selectedTaskId.value) ?? null
));

function actorLabel(id: number | null): string {
  if (typeof id !== 'number' || id <= 0) {
    return t('common.none');
  }
  return agentLabels.value[id] || `#${id}`;
}

/**
 * 后端错误码 → 场景化文案。
 *
 * 错误对象来自 `requestJson`，消息形如 `Request failed: 400 folder_name_conflict`；
 * 只认「状态码 + 错误码」这一种形态，认不出就退回调用方给的通用文案，不猜。
 */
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

function describeError(error: unknown, fallbackKey: string): string {
  const message = error instanceof Error ? error.message : '';
  const code = /Request failed: \d+ ([A-Za-z0-9_]+)/.exec(message)?.[1];
  if (code && FOLDER_ERROR_KEYS[code]) {
    return t(FOLDER_ERROR_KEYS[code]);
  }
  return t(fallbackKey);
}

async function loadTasks(force = false): Promise<void> {
  if (!props.active || loading.value) {
    return;
  }
  if (hasLoaded.value && !force) {
    return;
  }
  loading.value = true;
  errorMessage.value = '';
  try {
    const data = await getTeamTasks(props.teamId, true, 500);
    setTeamTasks(props.teamId, data);
    hasLoaded.value = true;
  } catch (error) {
    errorMessage.value = t('console.tasksLoadFailed');
    console.error(error);
  } finally {
    loading.value = false;
  }
}

async function loadFolders(): Promise<void> {
  foldersLoading.value = true;
  folderErrorMessage.value = '';
  try {
    const data = await fetchTeamTaskFolders(props.teamId);
    setTeamTaskFolders(props.teamId, data);
  } catch (error) {
    folderErrorMessage.value = t('taskBoard.foldersLoadFailed');
    console.error(error);
  } finally {
    foldersLoading.value = false;
  }
}

async function refreshCounts(): Promise<void> {
  try {
    const bundle = await getTeamTaskFolderCountsBundle(props.teamId);
    counts.value = bundle.counts;
    serverUnfiledActive.value = bundle.unfiledActive;
  } catch (error) {
    // counts 只是徽标与删除确认的数字来源：失败时不要把整个看板打成错误态。
    // 「不知道」必须可见 ⇒ 清掉服务端值，让 systemViewCounts 走客户端估算并标注降级、
    // 目录徽标显示「—」；保留上一次的旧数字会让界面拿过期数据冒充最新。
    serverUnfiledActive.value = null;
    counts.value = [];
    console.error(error);
  }
}

function scheduleCountsRefresh(): void {
  if (!props.active) {
    return;
  }
  if (countsTimer !== null) {
    clearTimeout(countsTimer);
  }
  countsTimer = setTimeout(() => {
    countsTimer = null;
    refreshCounts().catch(console.error);
  }, COUNTS_DEBOUNCE_MS);
}

async function loadAll(force = false): Promise<void> {
  if (!props.active) {
    return;
  }
  await Promise.all([loadTasks(force), loadFolders(), refreshCounts()]);
}

watch(
  () => [props.teamId, props.active] as const,
  ([, active], previous) => {
    if (!active) {
      return;
    }
    const previousActive = previous?.[1];
    if (previousActive !== active) {
      loadAll().catch(console.error);
      return;
    }
    hasLoaded.value = false;
    loadAll(true).catch(console.error);
  },
  { immediate: true },
);

watch(
  () => props.refreshToken,
  () => {
    hasLoaded.value = false;
    loadAll(true).catch(console.error);
  },
);

/** WS 推送会改 store 里的任务/目录（T5 已消费事件），这里只负责把它们带来的计数变化刷回来。 */
watch(tasks, () => {
  scheduleCountsRefresh();
});

watch(folders, () => {
  scheduleCountsRefresh();
});

/** 详情弹窗正在看的任务被删掉（WS 或本地删除）时自动关闭，避免弹窗停在一个不存在的 id 上。 */
watch(tasks, (list) => {
  if (!hasLoaded.value || selectedTaskId.value === null) {
    return;
  }
  if (!list.some((task) => task.id === selectedTaskId.value)) {
    selectedTaskId.value = null;
  }
});

function syncNarrow(matches: boolean): void {
  isNarrow.value = matches;
  if (!matches) {
    drawerOpen.value = false;
  }
}

function handleNarrowChange(event: MediaQueryListEvent): void {
  syncNarrow(event.matches);
}

onMounted(() => {
  if (typeof window !== 'undefined' && 'matchMedia' in window) {
    narrowMediaQuery = window.matchMedia(DROPDOWN_BREAKPOINT);
    syncNarrow(narrowMediaQuery.matches);
    narrowMediaQuery.addEventListener('change', handleNarrowChange);
  }
});

onBeforeUnmount(() => {
  if (narrowMediaQuery) {
    narrowMediaQuery.removeEventListener('change', handleNarrowChange);
    narrowMediaQuery = null;
  }
  if (countsTimer !== null) {
    clearTimeout(countsTimer);
    countsTimer = null;
  }
});

function handleScopeChange(next: TaskScope): void {
  scope.value = next;
  if (isNarrow.value) {
    drawerOpen.value = false;
  }
}

async function handleCreateFolder(payload: { name: string; parentId: number | null }): Promise<void> {
  folderErrorMessage.value = '';
  try {
    const folder = await createTeamTaskFolder(props.teamId, { name: payload.name, parentId: payload.parentId });
    if (folder) {
      upsertTeamTaskFolder(props.teamId, folder);
      scheduleCountsRefresh();
    }
  } catch (error) {
    folderErrorMessage.value = describeError(error, 'taskFolder.errors.createFailed');
    console.error(error);
  }
}

async function handleRenameFolder(payload: { folderId: number; name: string }): Promise<void> {
  folderErrorMessage.value = '';
  try {
    const folder = await modifyTeamTaskFolder(props.teamId, payload.folderId, { name: payload.name });
    if (folder) {
      upsertTeamTaskFolder(props.teamId, folder);
    }
  } catch (error) {
    folderErrorMessage.value = describeError(error, 'taskFolder.errors.renameFailed');
    console.error(error);
  }
}

async function handleMoveFolder(payload: { folderId: number; parentId: number | null }): Promise<void> {
  folderErrorMessage.value = '';
  try {
    // parentId 显式传 null 才是「移到根级」；不传 key 后端会当成「不改」（字段缺席语义）。
    const folder = await modifyTeamTaskFolder(props.teamId, payload.folderId, { parentId: payload.parentId });
    if (folder) {
      upsertTeamTaskFolder(props.teamId, folder);
      scheduleCountsRefresh();
    }
  } catch (error) {
    folderErrorMessage.value = describeError(error, 'taskFolder.errors.moveFailed');
    console.error(error);
  }
}

async function handleDeleteFolder(payload: { folderId: number }): Promise<void> {
  folderErrorMessage.value = '';
  const target = folders.value.find((folder) => folder.id === payload.folderId) ?? null;
  // 回退目标必须在删除**之前**算好：目录一旦从缓存里移除就拿不到它的 parent_id 了。
  const fallbackScope: TaskScope = target?.parent_id ?? 'all';
  try {
    const result = await deleteTeamTaskFolder(props.teamId, payload.folderId);
    const folderIds = result.deletedFolderIds.length ? result.deletedFolderIds : [payload.folderId];
    for (const folderId of folderIds) {
      removeTeamTaskFolder(props.teamId, folderId);
    }
    if (result.deletedTaskIds.length) {
      const removed = new Set(result.deletedTaskIds);
      setTeamTasks(props.teamId, getCachedTeamTasks(props.teamId).filter((task) => !removed.has(task.id)));
      if (selectedTaskId.value !== null && removed.has(selectedTaskId.value)) {
        selectedTaskId.value = null;
      }
    }
    if (typeof scope.value === 'number' && folderIds.includes(scope.value)) {
      scope.value = fallbackScope;
    }
    await refreshCounts();
  } catch (error) {
    folderErrorMessage.value = describeError(error, 'taskFolder.errors.deleteFailed');
    console.error(error);
  }
}

/** 卡片拖到目录 / 「未归类」，以及详情弹窗里改「所属目录」，都走这里。 */
async function handleMoveTask(payload: { taskId: number; folderId: number | null }): Promise<void> {
  folderErrorMessage.value = '';
  try {
    const task = await moveTaskToFolder(payload.taskId, payload.folderId);
    // 后端会广播 `task_changed`，但本地先落一次可以让拖拽立即生效（幂等覆盖）。
    if (task) {
      setTeamTasks(
        props.teamId,
        getCachedTeamTasks(props.teamId).map((item) => (item.id === task.id ? task : item)),
      );
    }
    scheduleCountsRefresh();
  } catch (error) {
    folderErrorMessage.value = describeError(error, 'taskFolder.errors.moveTaskFailed');
    console.error(error);
  }
}

/** 详情弹窗里的「所属目录」选择器：目标任务就是当前打开的那条。 */
function handleDetailChangeFolder(folderId: number | null): void {
  const taskId = selectedTaskId.value;
  if (taskId === null) {
    return;
  }
  handleMoveTask({ taskId, folderId }).catch(console.error);
}

function openTaskDetail(task: AgentTask): void {
  selectedTaskId.value = task.id;
}

function closeTaskDetail(): void {
  selectedTaskId.value = null;
}
</script>

<template>
  <section class="task-board-view panel" data-testid="task-board-view">
    <TaskKanbanToolbar
      :breadcrumb="breadcrumb"
      :scope="scope"
      :summary="boardView.summary"
      :filters="filters"
      :agents="agents"
      :show-cancelled="showCancelled"
      @update:filters="filters = $event"
      @update:show-cancelled="showCancelled = $event"
      @select-folder="handleScopeChange($event === null ? 'all' : $event)"
    >
      <template #leading>
        <div class="task-board-view__head">
          <button
            v-if="isNarrow"
            type="button"
            class="task-board-view__drawer-btn"
            data-testid="task-folder-drawer-toggle"
            :aria-expanded="drawerOpen"
            @click="drawerOpen = !drawerOpen"
          >
            {{ t('taskBoard.folderDrawer') }}
          </button>
          <h2 class="task-board-view__title">{{ t('taskBoard.viewTitle') }}</h2>
          <span class="task-board-view__divider" aria-hidden="true"></span>
        </div>
      </template>
    </TaskKanbanToolbar>

    <div class="task-board-view__body" :class="{ 'is-narrow': isNarrow }">
      <button
        v-if="isNarrow && drawerOpen"
        type="button"
        class="task-board-view__backdrop"
        data-testid="task-folder-drawer-backdrop"
        :aria-label="t('common.close')"
        @click="drawerOpen = false"
      ></button>

      <TaskFolderSidebar
        class="task-board-view__sidebar"
        :class="{ 'is-open': drawerOpen }"
        :folders="folders"
        :counts="counts"
        :scope="scope"
        :loading="foldersLoading"
        :system-counts="systemCounts"
        :system-counts-degraded="systemCountsDegraded"
        @update:scope="handleScopeChange"
        @create-folder="handleCreateFolder"
        @rename-folder="handleRenameFolder"
        @move-folder="handleMoveFolder"
        @delete-folder="handleDeleteFolder"
        @drop-task="handleMoveTask"
      />

      <div class="task-board-view__main">
        <ErrorBanner v-if="errorMessage" :message="errorMessage" />
        <ErrorBanner v-else-if="folderErrorMessage" :message="folderErrorMessage" />

        <div v-if="loading && !tasks.length" class="task-board-view__loading" data-testid="task-board-loading">
          {{ t('console.loadingTasks') }}
        </div>
        <TaskKanbanBoard
          v-else
          :columns="boardView.columns"
          :agent-labels="agentLabels"
          :agent-avatars="agentAvatars"
          :child-progress="childProgress"
          @open="openTaskDetail"
          @open-agent="emit('open-agent', $event)"
        />
      </div>
    </div>

    <AgentTaskDetailModal
      :task-id="selectedTaskId"
      :task="selectedTask"
      :creator-label="selectedTask ? actorLabel(selectedTask.creator_id) : ''"
      :assignee-label="selectedTask ? actorLabel(selectedTask.assignee_id) : ''"
      :reviewer-label="selectedTask ? actorLabel(selectedTask.reviewer_id) : ''"
      :room-label="selectedTask && selectedTask.room_id ? `#${selectedTask.room_id}` : ''"
      :actor-label="actorLabel"
      :folders="folders"
      @close="closeTaskDetail"
      @change-folder="handleDetailChangeFolder"
    />
  </section>
</template>

<style scoped>
.task-board-view {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-height: 0;
  min-width: 0;
  height: 100%;
  padding: 10px 12px 0;
  overflow: hidden;
}

.task-board-view__head {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.task-board-view__title {
  margin: 0;
  color: var(--text-primary);
  font-size: 0.92rem;
  font-weight: 600;
  white-space: nowrap;
}

.task-board-view__divider {
  width: 1px;
  height: 14px;
  background: var(--panel-border);
}

.task-board-view__drawer-btn {
  display: inline-flex;
  align-items: center;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid var(--panel-border);
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.76rem;
  cursor: pointer;
}

.task-board-view__drawer-btn:hover {
  color: var(--text-primary);
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
}

.task-board-view__body {
  display: grid;
  grid-template-columns: 204px minmax(0, 1fr);
  gap: 0;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  position: relative;
}

/* 窄屏：目录侧边栏改成抽屉，主区独占宽度。 */
.task-board-view__body.is-narrow {
  grid-template-columns: minmax(0, 1fr);
}

.task-board-view__sidebar {
  min-height: 0;
}

.task-board-view__body.is-narrow .task-board-view__sidebar {
  position: absolute;
  z-index: 20;
  top: 0;
  left: 0;
  bottom: 0;
  width: 248px;
  display: none;
  padding: 10px 8px;
  background: var(--surface-panel, var(--surface-soft));
  box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
}

.task-board-view__body.is-narrow .task-board-view__sidebar.is-open {
  display: flex;
}

.task-board-view__backdrop {
  position: absolute;
  z-index: 10;
  inset: 0;
  border: none;
  background: rgb(0 0 0 / 28%);
  cursor: pointer;
}

.task-board-view__main {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  min-width: 0;
}

.task-board-view__loading {
  display: grid;
  place-items: center;
  flex: 1 1 auto;
  min-height: 200px;
  color: var(--text-secondary);
  font-size: 0.82rem;
}
</style>
