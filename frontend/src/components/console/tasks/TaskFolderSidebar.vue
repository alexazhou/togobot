<script setup lang="ts">
/**
 * 任务目录侧边栏（#558 T6）。
 *
 * 职责边界（接口冻结清单 §6）：
 * - **只 emit，不发请求、不写 store**：新建/重命名/移动/删除/拖放归类全部交给容器组件调 API，
 *   否则「谁负责失败回滚」会散落在递归子组件里。
 * - 树形结构、子树集合、计数口径一律走 `utils/taskBoard.ts` 的冻结导出，本文件不另算一份。
 * - 删除确认框的子目录数用 `collectFolderSubtreeIds(...).size - 1`（不含自身），任务数取
 *   `props.counts` 的 `task_count`（含终态）。**数字拿不到时显示「暂不可用」并禁用确认**，
 *   不用 0 冒充 —— 0 会让用户以为删了没损失。
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalDialog from '../../ui/ModalDialog.vue';
import TaskFolderTreeNode, { type FolderNodeAction, type FolderNodeLabels } from './TaskFolderTreeNode.vue';
import {
  buildFolderForest,
  collectFolderSubtreeIds,
  type TaskFolderNode,
  type TaskScope,
} from '../../../utils/taskBoard';
import type { TaskFolder, TaskFolderTaskCounts } from '../../../types';

/** 目录最大层级（step1 §3.1 建议 4 层）：depth 0..3。 */
const MAX_FOLDER_DEPTH = 4;

const props = defineProps<{
  folders: TaskFolder[];
  counts: TaskFolderTaskCounts[];
  scope: TaskScope;
  loading?: boolean;
  /**
   * 「全部任务」「未归类」两个系统视图的活跃数。
   *
   * 冻结清单 §6 说这两个数「由容器传入（容器从 counts 接口的 all/unfiled 字段拿）」，
   * 但 `TaskFolderTaskCounts` 里并没有这两个字段 ⇒ 这里用**可选** prop 承接：
   * 容器拿得到就传，拿不到就留空，徽标显示 `—` 并在 title 上标注降级，不显示 0。
   */
  systemCounts?: { all: number | null; unfiled: number | null } | null;
  /**
   * 系统视图数字是否为**客户端估算**（服务端 counts 未返回 all/unfiled 时的兜底）。
   *
   * 冻结清单 §6 允许回落 `countActiveTasksByFolder`，但要求「在界面标注降级」：
   * 客户端只统计已加载的任务（受 `tasks.json` limit 影响），与服务端全量口径不等价。
   */
  systemCountsDegraded?: boolean;
}>();

const emit = defineEmits<{
  'update:scope': [scope: TaskScope];
  'create-folder': [payload: { name: string; parentId: number | null }];
  'rename-folder': [payload: { folderId: number; name: string }];
  'move-folder': [payload: { folderId: number; parentId: number | null }];
  'delete-folder': [payload: { folderId: number }];
  'drop-task': [payload: { taskId: number; folderId: number | null }];
}>();

const { t, te } = useI18n();

/**
 * 取文案：`locales/*.json` 里的 `taskFolder.*` 由 T8 统一补（清单 §7），
 * 在补上之前用中文兜底，避免界面直接渲染成 `taskFolder.allTasks` 这样的 key 名。
 * key 一旦存在就走 i18n，兜底自动失效。
 */
function label(key: string, fallback: string, params?: Record<string, string | number>): string {
  if (te(key)) {
    return params ? t(key, params) : t(key);
  }
  if (!params) {
    return fallback;
  }
  return fallback.replace(/\{(\w+)\}/g, (match, name: string) => (
    name in params ? String(params[name]) : match
  ));
}

const labels = computed(() => ({
  title: label('taskFolder.title', '任务目录'),
  allTasks: label('taskFolder.allTasks', '全部任务'),
  unfiled: label('taskFolder.unfiled', '未归类'),
  newFolder: label('taskFolder.newFolder', '新建目录'),
  newSubfolder: label('taskFolder.newSubfolder', '新建子目录'),
  rename: label('taskFolder.rename', '重命名'),
  moveTo: label('taskFolder.moveTo', '移动到…'),
  delete: label('taskFolder.delete', '删除'),
  create: label('taskFolder.create', '创建'),
  cancel: label('taskFolder.cancel', '取消'),
  namePlaceholder: label('taskFolder.namePlaceholder', '目录名称'),
  emptyFolders: label('taskFolder.emptyFolders', '还没有自定义目录，点右上角 ＋ 新建'),
  deleteConfirmTitle: label('taskFolder.deleteConfirmTitle', '删除目录'),
  deleteConfirmOk: label('taskFolder.deleteConfirmOk', '确认删除'),
  moveToRoot: label('taskFolder.moveToRoot', '根级'),
  countUnavailable: label('taskFolder.countUnavailable', '数字暂不可用'),
  countEstimated: label('taskFolder.countEstimated', '按已加载任务估算（服务端未提供总数）'),
}));

const nodeLabels = computed<FolderNodeLabels>(() => ({
  toggle: label('taskFolder.toggle', '展开或折叠'),
  newSubfolder: labels.value.newSubfolder,
  rename: labels.value.rename,
  moveTo: labels.value.moveTo,
  delete: labels.value.delete,
  create: labels.value.create,
  cancel: labels.value.cancel,
  namePlaceholder: labels.value.namePlaceholder,
}));

const forest = computed<TaskFolderNode[]>(() => buildFolderForest(props.folders));
const countsMap = computed(() => new Map(props.counts.map((entry) => [entry.folder_id, entry])));
const folderById = computed(() => new Map(props.folders.map((folder) => [folder.id, folder])));

/** 目录 id → 深度（新建时的层级上限校验用）。 */
const depthById = computed(() => {
  const map = new Map<number, number>();
  const walk = (nodes: TaskFolderNode[]): void => {
    for (const node of nodes) {
      map.set(node.folder.id, node.depth);
      walk(node.children);
    }
  };
  walk(forest.value);
  return map;
});

const allCount = computed<number | null>(() => props.systemCounts?.all ?? null);
const unfiledCount = computed<number | null>(() => props.systemCounts?.unfiled ?? null);

/**
 * 系统视图徽标的 title：未知 → 「暂不可用」；客户端估算 → 标注降级；服务端口径 → 不额外提示。
 * 数字为 0 且不是估算时也保持无 title（0 是已知值，不需要解释）。
 */
function systemBadgeTitle(value: number | null): string | undefined {
  if (value === null) {
    return labels.value.countUnavailable;
  }
  return props.systemCountsDegraded ? labels.value.countEstimated : undefined;
}

// ---------- 展开 / 折叠（本组件内部维护，不持久化） ----------
const expandedIds = ref<Set<number>>(new Set());
/** 用户主动折叠过的 id：新数据到来时不要把它们又展开回去。 */
const collapsedIds = new Set<number>();

function syncExpanded(folders: TaskFolder[]): void {
  const parentIds = new Set(
    folders
      .map((folder) => folder.parent_id)
      .filter((id): id is number => typeof id === 'number'),
  );
  const next = new Set(expandedIds.value);
  let changed = false;
  for (const id of parentIds) {
    if (!next.has(id) && !collapsedIds.has(id)) {
      next.add(id);
      changed = true;
    }
  }
  if (changed) {
    expandedIds.value = next;
  }
}

watch(() => props.folders, syncExpanded, { immediate: true });

const rootExpanded = ref(true);

function toggleRoot(): void {
  rootExpanded.value = !rootExpanded.value;
}

function toggleFolder(folderId: number): void {
  const next = new Set(expandedIds.value);
  if (next.has(folderId)) {
    next.delete(folderId);
    collapsedIds.add(folderId);
  } else {
    next.add(folderId);
    collapsedIds.delete(folderId);
  }
  expandedIds.value = next;
}

function expandFolder(folderId: number): void {
  if (expandedIds.value.has(folderId)) {
    return;
  }
  const next = new Set(expandedIds.value);
  next.add(folderId);
  collapsedIds.delete(folderId);
  expandedIds.value = next;
}

// ---------- 行内编辑（新建 / 重命名） ----------
type EditingState =
  | { kind: 'create'; parentId: number | null }
  | { kind: 'rename'; folderId: number };

const editing = ref<EditingState | null>(null);
const editingName = ref('');
const editingError = ref('');

const renamingId = computed(() => (editing.value?.kind === 'rename' ? editing.value.folderId : null));
const creatingParentId = computed(() => (editing.value?.kind === 'create' ? editing.value.parentId : null));

function resetEditing(): void {
  editing.value = null;
  editingName.value = '';
  editingError.value = '';
}

function startCreate(parentId: number | null): void {
  if (parentId !== null) {
    expandFolder(parentId);
  }
  editing.value = { kind: 'create', parentId };
  editingName.value = '';
  editingError.value = '';
}

function startRename(folderId: number): void {
  const folder = folderById.value.get(folderId);
  if (!folder) {
    return;
  }
  editing.value = { kind: 'rename', folderId };
  editingName.value = folder.name;
  editingError.value = '';
}

function onEditInput(value: string): void {
  editingName.value = value;
  editingError.value = '';
}

function onRootInput(event: Event): void {
  const target = event.target as HTMLInputElement | null;
  onEditInput(target?.value ?? '');
}

/** 同父目录下重名检查（排除自身）。 */
function hasSiblingName(name: string, parentId: number | null, exceptId: number | null): boolean {
  return props.folders.some((folder) => (
    folder.id !== exceptId
    && (folder.parent_id ?? null) === parentId
    && folder.name.trim() === name
  ));
}

function submitEdit(): void {
  const state = editing.value;
  if (!state) {
    return;
  }
  const name = editingName.value.trim();
  if (!name) {
    editingError.value = label('taskFolder.errorNameEmpty', '目录名称不能为空');
    return;
  }

  if (state.kind === 'create') {
    const parentDepth = state.parentId === null ? -1 : (depthById.value.get(state.parentId) ?? -1);
    if (parentDepth + 1 >= MAX_FOLDER_DEPTH) {
      editingError.value = label(
        'taskFolder.errorDepthExceeded',
        `目录最多 ${MAX_FOLDER_DEPTH} 层`,
        { count: MAX_FOLDER_DEPTH },
      );
      return;
    }
    if (hasSiblingName(name, state.parentId, null)) {
      editingError.value = label('taskFolder.errorNameConflict', '同级目录下已有同名目录');
      return;
    }
    emit('create-folder', { name, parentId: state.parentId });
    resetEditing();
    return;
  }

  const folder = folderById.value.get(state.folderId);
  if (!folder) {
    editingError.value = label('taskFolder.errorFolderNotFound', '目录不存在，请刷新后重试');
    return;
  }
  if (hasSiblingName(name, folder.parent_id ?? null, folder.id)) {
    editingError.value = label('taskFolder.errorNameConflict', '同级目录下已有同名目录');
    return;
  }
  emit('rename-folder', { folderId: folder.id, name });
  resetEditing();
}

// ---------- 删除确认 ----------
const deleteTargetId = ref<number | null>(null);
const deleteTarget = computed<TaskFolder | null>(
  () => (deleteTargetId.value === null ? null : folderById.value.get(deleteTargetId.value) ?? null),
);
const deleteSubFolderCount = computed<number>(() => {
  if (!deleteTarget.value) {
    return 0;
  }
  return Math.max(0, collectFolderSubtreeIds(props.folders, deleteTarget.value.id).size - 1);
});
const deleteTaskCount = computed<number | null>(() => {
  if (!deleteTarget.value) {
    return null;
  }
  const entry = countsMap.value.get(deleteTarget.value.id);
  return typeof entry?.task_count === 'number' ? entry.task_count : null;
});
/** 任务数拿不到就不允许确认：级联删除的后果必须能说清数字。 */
const deleteReady = computed(() => deleteTaskCount.value !== null);
const deleteBody = computed<string>(() => {
  const target = deleteTarget.value;
  if (!target) {
    return '';
  }
  const tasks = deleteTaskCount.value;
  if (tasks === null) {
    return label(
      'taskFolder.deleteConfirmBodyUnknown',
      `删除「{name}」将一并永久删除其下全部子目录与任务（数字暂不可用），且无法恢复。`,
      { name: target.name },
    );
  }
  return label(
    'taskFolder.deleteConfirmBody',
    '删除「{name}」将一并永久删除 {folders} 个子目录与 {tasks} 条任务，且无法恢复。',
    { name: target.name, folders: deleteSubFolderCount.value, tasks },
  );
});

function requestDelete(folderId: number): void {
  if (!folderById.value.has(folderId)) {
    return;
  }
  deleteTargetId.value = folderId;
}

function closeDelete(): void {
  deleteTargetId.value = null;
}

function confirmDelete(): void {
  const target = deleteTarget.value;
  if (!target || !deleteReady.value) {
    return;
  }
  emit('delete-folder', { folderId: target.id });
  deleteTargetId.value = null;
}

// ---------- 移动 ----------
const moveTargetId = ref<number | null>(null);
const selectedMoveParentId = ref<number | null | undefined>(undefined);
const moveTarget = computed<TaskFolder | null>(
  () => (moveTargetId.value === null ? null : folderById.value.get(moveTargetId.value) ?? null),
);
/** 可选目标 = 全部目录 - （自身 ∪ 后代）。根级单独一个按钮，不进这个列表。 */
const moveOptions = computed<Array<{ folder: TaskFolder; depth: number }>>(() => {
  if (!moveTarget.value) {
    return [];
  }
  const blocked = collectFolderSubtreeIds(props.folders, moveTarget.value.id);
  const flat: Array<{ folder: TaskFolder; depth: number }> = [];
  const walk = (nodes: TaskFolderNode[]): void => {
    for (const node of nodes) {
      if (!blocked.has(node.folder.id)) {
        flat.push({ folder: node.folder, depth: node.depth });
      }
      walk(node.children);
    }
  };
  walk(forest.value);
  return flat;
});

function requestMove(folderId: number): void {
  if (!folderById.value.has(folderId)) {
    return;
  }
  selectedMoveParentId.value = undefined;
  moveTargetId.value = folderId;
}

function closeMove(): void {
  moveTargetId.value = null;
  selectedMoveParentId.value = undefined;
}

function selectMoveTarget(parentId: number | null): void {
  selectedMoveParentId.value = parentId;
}

function confirmMove(): void {
  const target = moveTarget.value;
  if (!target || selectedMoveParentId.value === undefined) {
    return;
  }
  emit('move-folder', { folderId: target.id, parentId: selectedMoveParentId.value });
  closeMove();
}

// ---------- 拖拽落点（目录节点在 TreeNode 内处理，根目录「全部任务」在这里） ----------
const rootDragOver = ref(false);

function hasTaskPayload(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return types ? Array.from(types).includes('text/plain') : false;
}

function readTaskId(event: DragEvent): number | null {
  const raw = event.dataTransfer?.getData('text/plain')?.trim() ?? '';
  if (!raw) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function onRootDragOver(event: DragEvent): void {
  if (!hasTaskPayload(event)) {
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move';
  }
  rootDragOver.value = true;
}

function onRootDragLeave(): void {
  rootDragOver.value = false;
}

function onRootDrop(event: DragEvent): void {
  rootDragOver.value = false;
  const taskId = readTaskId(event);
  if (taskId === null) {
    return;
  }
  event.preventDefault();
  emit('drop-task', { taskId, folderId: null });
}

// ---------- 事件汇总 ----------
function selectScope(scope: TaskScope): void {
  emit('update:scope', scope);
}

function handleNodeAction(action: FolderNodeAction): void {
  switch (action.type) {
    case 'select':
      selectScope(action.folderId);
      break;
    case 'toggle':
      toggleFolder(action.folderId);
      break;
    case 'create-subfolder':
      startCreate(action.parentId);
      break;
    case 'rename-start':
      startRename(action.folderId);
      break;
    case 'move-request':
      requestMove(action.folderId);
      break;
    case 'delete-request':
      requestDelete(action.folderId);
      break;
    case 'drop-task':
      emit('drop-task', { taskId: action.taskId, folderId: action.folderId });
      break;
    case 'edit-input':
      onEditInput(action.value);
      break;
    case 'edit-submit':
      submitEdit();
      break;
    case 'edit-cancel':
      resetEditing();
      break;
    default:
      break;
  }
}

defineExpose({ expandedIds });
</script>

<template>
  <aside class="folder-sidebar" data-testid="task-folder-sidebar">
    <div v-if="loading" class="folder-sidebar__loading" data-testid="folder-loading">
      {{ label('common.loading', '加载中…') }}
    </div>

    <div class="folder-sidebar__nav">
      <ul class="folder-sidebar__system" data-testid="folder-system-views">
        <li class="system-item-wrap">
          <div
            class="system-item"
            :class="{ 'is-selected': scope === 'all', 'is-drop-target': rootDragOver }"
            data-testid="scope-all"
            @click="selectScope('all')"
            @dragover="onRootDragOver"
            @dragleave="onRootDragLeave"
            @drop="onRootDrop"
          >
            <button
              v-if="forest.length > 0"
              type="button"
              class="system-item__caret"
              :aria-expanded="rootExpanded"
              :aria-label="nodeLabels.toggle"
              data-testid="folder-toggle-root"
              @click.stop="toggleRoot"
            >
              <svg viewBox="0 0 12 12" aria-hidden="true" :class="{ 'is-open': rootExpanded }">
                <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
            <span v-else class="system-item__caret system-item__caret--empty" aria-hidden="true"></span>
            <button
              type="button"
              class="system-item__btn"
              :aria-current="scope === 'all' ? 'true' : undefined"
              @click.stop="selectScope('all')"
            >
              <svg class="system-item__icon" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h2.38c.46 0 .9.18 1.24.51l.62.62c.19.19.44.3.71.3h2.55a1.75 1.75 0 0 1 1.75 1.75v5.57A1.75 1.75 0 0 1 11.75 13h-7.5A1.75 1.75 0 0 1 2.5 11.25V4.25Z"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.35"
                  stroke-linejoin="round"
                />
              </svg>
              <span class="system-item__label">{{ labels.allTasks }}</span>
            </button>
            <span
              class="system-item__badge"
              :class="{ 'is-zero': allCount === 0, 'is-unknown': allCount === null }"
              :title="systemBadgeTitle(allCount)"
              data-testid="scope-all-badge"
            >{{ allCount === null ? '—' : allCount }}</span>
          </div>
          <button
            type="button"
            class="folder-sidebar__new"
            :title="labels.newFolder"
            :aria-label="labels.newFolder"
            data-testid="folder-create-root"
            @click.stop="startCreate(null)"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
        </li>
      </ul>

      <div
        v-if="editing && editing.kind === 'create' && editing.parentId === null"
        class="folder-sidebar__draft"
        data-testid="folder-root-draft"
      >
        <input
          class="folder-sidebar__input"
          type="text"
          :value="editingName"
          :placeholder="labels.namePlaceholder"
          :aria-label="labels.newFolder"
          data-testid="folder-root-input"
          @input="onRootInput"
          @keydown.enter.prevent="submitEdit"
          @keydown.esc.prevent="resetEditing"
        />
        <button type="button" class="folder-sidebar__draft-btn" data-testid="folder-root-submit" @click="submitEdit">{{ labels.create }}</button>
        <button type="button" class="folder-sidebar__draft-btn" data-testid="folder-root-cancel" @click="resetEditing">{{ labels.cancel }}</button>
      </div>
      <p
        v-if="editing && editing.kind === 'create' && editing.parentId === null && editingError"
        class="folder-sidebar__error"
        data-testid="folder-root-error"
      >{{ editingError }}</p>

      <ul v-show="rootExpanded" class="folder-sidebar__tree" data-testid="folder-tree">
        <TaskFolderTreeNode
          v-for="node in forest"
          :key="node.folder.id"
          :node="node"
          :scope="scope"
          :counts="countsMap"
          :expanded="expandedIds"
          :renaming-id="renamingId"
          :creating-parent-id="creatingParentId"
          :editing-name="editingName"
          :editing-error="editingError"
          :labels="nodeLabels"
          @action="handleNodeAction"
        />
      </ul>
    </div>

    <p v-if="!forest.length" class="folder-sidebar__empty" data-testid="folder-empty">
      {{ labels.emptyFolders }}
    </p>

    <ModalDialog
      :open="deleteTarget !== null"
      :title="labels.deleteConfirmTitle"
      :width="440"
      overlay-background="rgba(112, 133, 160, 0.22)"
      overlay-blur="blur(6px)"
      @close="closeDelete"
    >
      <p class="folder-sidebar__confirm-body" data-testid="delete-confirm-body">{{ deleteBody }}</p>
      <template #footer>
        <button type="button" class="folder-sidebar__draft-btn" data-testid="delete-cancel" @click="closeDelete">{{ labels.cancel }}</button>
        <button
          type="button"
          class="folder-sidebar__draft-btn folder-sidebar__draft-btn--danger"
          data-testid="delete-confirm"
          :disabled="!deleteReady"
          @click="confirmDelete"
        >{{ labels.deleteConfirmOk }}</button>
      </template>
    </ModalDialog>

    <ModalDialog
      :open="moveTarget !== null"
      :title="labels.moveTo"
      :width="440"
      overlay-background="rgba(112, 133, 160, 0.22)"
      overlay-blur="blur(6px)"
      @close="closeMove"
    >
      <ul class="folder-sidebar__move-list" data-testid="move-target-list">
        <li>
          <button
            type="button"
            class="folder-sidebar__move-item"
            :class="{ 'is-selected': selectedMoveParentId === null }"
            data-testid="move-target-root"
            @click="selectMoveTarget(null)"
          >
            <svg class="folder-sidebar__move-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h2.38c.46 0 .9.18 1.24.51l.62.62c.19.19.44.3.71.3h2.55a1.75 1.75 0 0 1 1.75 1.75v5.57A1.75 1.75 0 0 1 11.75 13h-7.5A1.75 1.75 0 0 1 2.5 11.25V4.25Z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linejoin="round"
              />
            </svg>
            <span>{{ labels.moveToRoot }}</span>
          </button>
        </li>
        <li v-for="option in moveOptions" :key="option.folder.id">
          <button
            type="button"
            class="folder-sidebar__move-item"
            :class="{ 'is-selected': selectedMoveParentId === option.folder.id }"
            :style="{ paddingLeft: `${8 + (option.depth + 1) * 16}px` }"
            :data-testid="`move-target-${option.folder.id}`"
            @click="selectMoveTarget(option.folder.id)"
          >
            <svg class="folder-sidebar__move-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h2.38c.46 0 .9.18 1.24.51l.62.62c.19.19.44.3.71.3h2.55a1.75 1.75 0 0 1 1.75 1.75v5.57A1.75 1.75 0 0 1 11.75 13h-7.5A1.75 1.75 0 0 1 2.5 11.25V4.25Z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.35"
                stroke-linejoin="round"
              />
            </svg>
            <span>{{ option.folder.name }}</span>
          </button>
        </li>
      </ul>
      <template #footer>
        <button type="button" class="folder-sidebar__draft-btn" data-testid="move-cancel" @click="closeMove">{{ labels.cancel }}</button>
        <button
          type="button"
          class="folder-sidebar__draft-btn folder-sidebar__draft-btn--primary"
          data-testid="move-confirm"
          :disabled="selectedMoveParentId === undefined"
          @click="confirmMove"
        >{{ label('common.confirm', '确认') }}</button>
      </template>
    </ModalDialog>
  </aside>
</template>

<style scoped>
.folder-sidebar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  min-width: 0;
  padding: 8px 10px 8px 0;
  border-right: 1px solid var(--panel-border);
  background: transparent;
}

.system-item-wrap {
  display: flex;
  align-items: center;
  gap: 4px;
}

.system-item-wrap .system-item {
  flex: 1 1 auto;
  min-width: 0;
}

.folder-sidebar__new {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}

.folder-sidebar__new svg {
  width: 13px;
  height: 13px;
}

.folder-sidebar__new:hover {
  border-color: var(--panel-border);
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
  color: var(--text-primary);
}

.folder-sidebar__loading {
  padding: 0 4px;
  color: var(--text-secondary);
  font-size: 0.72rem;
}

.folder-sidebar__nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 0;
  overflow: auto;
}

.folder-sidebar__system {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  flex: 0 0 auto;
}

.system-item {
  display: flex;
  align-items: center;
  gap: 2px;
  width: 100%;
  min-height: 26px;
  padding: 0 6px 0 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text-primary);
  font-size: 0.78rem;
}

.system-item:hover {
  background: color-mix(in srgb, var(--surface-soft) 60%, transparent);
}

.system-item.is-selected {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-weight: 600;
}

.system-item.is-drop-target {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}

.system-item__caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.system-item__caret svg {
  width: 10px;
  height: 10px;
  transition: transform 0.12s ease;
}

.system-item__caret svg.is-open {
  transform: rotate(90deg);
}

.system-item__caret--empty {
  cursor: default;
}

.system-item__btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: inherit;
  font-size: inherit;
  font-weight: inherit;
  text-align: left;
  cursor: pointer;
}

.system-item__icon {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  color: var(--text-secondary);
}

.system-item.is-selected .system-item__icon {
  color: var(--accent);
}

.system-item__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.system-item__badge {
  flex: 0 0 auto;
  min-width: 18px;
  padding: 1px 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--surface-pill) 80%, transparent);
  color: var(--text-secondary);
  font-size: 0.68rem;
  font-weight: 600;
  line-height: 1.4;
  text-align: center;
}

.system-item__badge.is-zero {
  opacity: 0.45;
}

.system-item__badge.is-unknown {
  opacity: 0.3;
}

.folder-sidebar__tree {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 0;
  padding: 0 0 0 14px;
  list-style: none;
  min-height: 0;
}

.folder-sidebar__draft {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
}

.folder-sidebar__input {
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--panel-border);
  border-radius: 6px;
  background: var(--surface-panel, transparent);
  color: var(--text-primary);
  font-size: 0.78rem;
}

.folder-sidebar__draft-btn {
  flex: 0 0 auto;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--panel-border);
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.72rem;
  cursor: pointer;
}

.folder-sidebar__draft-btn:hover:not(:disabled) {
  color: var(--text-primary);
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
}

.folder-sidebar__draft-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.folder-sidebar__draft-btn--danger {
  border-color: color-mix(in srgb, var(--state-danger, #ef4444) 55%, transparent);
  color: var(--state-danger, #ef4444);
}

.folder-sidebar__draft-btn--primary {
  border-color: color-mix(in srgb, var(--accent) 60%, transparent);
  color: var(--accent);
}

.folder-sidebar__error {
  margin: 0;
  padding: 0 6px;
  color: var(--state-danger, #ef4444);
  font-size: 0.7rem;
}

.folder-sidebar__empty {
  margin: 0;
  padding: 4px 6px;
  color: var(--text-secondary);
  font-size: 0.7rem;
  line-height: 1.4;
}

.folder-sidebar__confirm-body {
  margin: 0;
  color: var(--text-primary);
  font-size: 0.82rem;
  line-height: 1.55;
}

.folder-sidebar__move-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 320px;
  overflow: auto;
}

.folder-sidebar__move-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--text-primary);
  font-size: 0.8rem;
  text-align: left;
  cursor: pointer;
}

.folder-sidebar__move-icon {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  color: var(--text-secondary);
}

.folder-sidebar__move-item:hover {
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
}

.folder-sidebar__move-item.is-selected {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-weight: 600;
}

.folder-sidebar__move-item.is-selected .folder-sidebar__move-icon {
  color: var(--accent);
}
</style>
