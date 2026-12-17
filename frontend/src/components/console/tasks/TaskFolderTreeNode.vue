<script lang="ts">
/**
 * 节点对外的事件与文案契约。
 *
 * 放在普通 `<script>` 块里是为了让 `TaskFolderSidebar` 能 `import type` 复用同一份定义 ——
 * 递归组件如果各自内联一份联合类型，加一个动作时很容易只改一边、另一边靠结构化兼容蒙过去。
 */
export interface FolderNodeLabels {
  toggle: string;
  newSubfolder: string;
  rename: string;
  moveTo: string;
  delete: string;
  create: string;
  cancel: string;
  namePlaceholder: string;
}

export type FolderNodeAction =
  | { type: 'select'; folderId: number }
  | { type: 'toggle'; folderId: number }
  | { type: 'create-subfolder'; parentId: number }
  | { type: 'rename-start'; folderId: number }
  | { type: 'move-request'; folderId: number }
  | { type: 'delete-request'; folderId: number }
  | { type: 'drop-task'; taskId: number; folderId: number }
  | { type: 'edit-input'; value: string }
  | { type: 'edit-submit' }
  | { type: 'edit-cancel' };
</script>

<script setup lang="ts">
/**
 * 任务目录树的一个节点（递归子组件）。
 *
 * 只负责「画」与「收事件」：不请求、不写 store、不持有树结构。
 * 所有会改变数据的动作都以 `action` 事件抛给 `TaskFolderSidebar`，由侧边栏统一
 * 走校验 / 弹窗 / 对外 emit —— 递归组件里如果各层自己发请求，删除与移动的
 * 一致性校验会被复制成 N 份。
 *
 * 事件用单一判别联合而不是 9 个具名事件：递归透传只需 `@action="emit('action', $event)"`
 * 一行，不会每加一个动作就要在每一层补一遍转发。
 */
import { computed, ref } from 'vue';
import type { TaskFolderNode } from '../../../utils/taskBoard';
import type { TaskFolderTaskCounts } from '../../../types';

defineOptions({
  name: 'TaskFolderTreeNode',
});

/** 每层缩进的像素数（与 `.folder-node__row` 的 padding-left 共用同一个常量）。 */
const INDENT_PX = 14;

const props = defineProps<{
  node: TaskFolderNode;
  scope: 'all' | 'unfiled' | number;
  counts: Map<number, TaskFolderTaskCounts>;
  expanded: Set<number>;
  /** 正在行内重命名的目录 id（null = 没有重命名中的节点）。 */
  renamingId: number | null;
  /** 正在哪个目录下新建子目录（null = 不是本节点）。 */
  creatingParentId: number | null;
  editingName: string;
  editingError: string;
  labels: FolderNodeLabels;
  showCancelled?: boolean;
}>();

const emit = defineEmits<{
  action: [action: FolderNodeAction];
}>();

const folder = computed(() => props.node.folder);
const isSelected = computed(() => props.scope === folder.value.id);
const isExpanded = computed(() => props.expanded.has(folder.value.id));
const isRenaming = computed(() => props.renamingId === folder.value.id);
const isCreatingHere = computed(() => props.creatingParentId === folder.value.id);
const hasChildren = computed(() => props.node.children.length > 0);
const rowStyle = computed(() => ({ paddingLeft: `${props.node.depth * INDENT_PX}px` }));
const childDraftStyle = computed(() => ({ paddingLeft: `${(props.node.depth + 1) * INDENT_PX}px` }));

/**
 * 徽标数：服务端 `task_count`（子树总任务数）。
 * `undefined` = counts 还没到，显示 `—` 而不是 0 —— 0 是「这个目录确实没有任务」，
 * 两者含义不同，用 0 冒充会让用户以为目录是空的。
 */
const activeCount = computed<number | null>(() => {
  const entry = props.counts.get(folder.value.id);
  if (typeof entry?.task_count !== 'number') {
    return null;
  }
  if (props.showCancelled) {
    return entry.task_count;
  }
  return Math.max(0, entry.task_count - (entry.cancelled_count ?? 0));
});

const dragOver = ref(false);

function emitAction(action: FolderNodeAction): void {
  emit('action', action);
}

function onInput(event: Event): void {
  const target = event.target as HTMLInputElement | null;
  emitAction({ type: 'edit-input', value: target?.value ?? '' });
}

/** 只有携带 `text/plain` 的拖拽才可能是任务卡片（T7 的卡片用这个 MIME 放 taskId）。 */
function hasTaskPayload(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) {
    return false;
  }
  return Array.from(types).includes('text/plain');
}

function readTaskId(event: DragEvent): number | null {
  const raw = event.dataTransfer?.getData('text/plain')?.trim() ?? '';
  if (!raw) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function onDragOver(event: DragEvent): void {
  if (!hasTaskPayload(event)) {
    return;
  }
  // preventDefault 才能成为合法落点；stopPropagation 防止父节点也跟着高亮，
  // 让高亮始终落在「最深的那一层」。
  event.preventDefault();
  event.stopPropagation();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move';
  }
  dragOver.value = true;
}

function onDragLeave(): void {
  dragOver.value = false;
}

function onDrop(event: DragEvent): void {
  dragOver.value = false;
  const taskId = readTaskId(event);
  if (taskId === null) {
    // 非法 payload（空串 / 非整数 / 负数）直接忽略，不发事件 —— 否则容器会拿 NaN 去调接口。
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  emitAction({ type: 'drop-task', taskId, folderId: folder.value.id });
}
</script>

<template>
  <div class="folder-node" :data-folder-id="folder.id" :data-depth="node.depth">
    <div
      class="folder-node__row"
      :class="{ 'is-selected': isSelected, 'is-drop-target': dragOver }"
      :style="rowStyle"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <button
        v-if="hasChildren"
        type="button"
        class="folder-node__caret"
        :aria-expanded="isExpanded"
        :aria-label="labels.toggle"
        :data-testid="`folder-toggle-${folder.id}`"
        @click.stop="emitAction({ type: 'toggle', folderId: folder.id })"
      >
        <svg viewBox="0 0 12 12" aria-hidden="true" :class="{ 'is-open': isExpanded }">
          <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <span v-else class="folder-node__caret folder-node__caret--empty" aria-hidden="true"></span>

      <template v-if="isRenaming">
        <input
          class="folder-node__input"
          type="text"
          :value="editingName"
          :placeholder="labels.namePlaceholder"
          :aria-label="labels.rename"
          data-testid="folder-rename-input"
          @input="onInput"
          @keydown.enter.prevent="emitAction({ type: 'edit-submit' })"
          @keydown.esc.prevent="emitAction({ type: 'edit-cancel' })"
        />
        <span v-if="editingError" class="folder-node__error" data-testid="folder-rename-error">{{ editingError }}</span>
      </template>

      <template v-else>
        <button
          type="button"
          class="folder-node__label"
          :class="{ 'is-selected': isSelected }"
          :aria-current="isSelected ? 'true' : undefined"
          :data-testid="`folder-label-${folder.id}`"
          @click="emitAction({ type: 'select', folderId: folder.id })"
        >
          <svg class="folder-node__icon" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h2.38c.46 0 .9.18 1.24.51l.62.62c.19.19.44.3.71.3h2.55a1.75 1.75 0 0 1 1.75 1.75v5.57A1.75 1.75 0 0 1 11.75 13h-7.5A1.75 1.75 0 0 1 2.5 11.25V4.25Z"
              fill="none"
              stroke="currentColor"
              stroke-width="1.35"
              stroke-linejoin="round"
            />
          </svg>
          <span class="folder-node__name">{{ folder.name }}</span>
        </button>
        <span
          class="folder-node__badge"
          :class="{ 'is-zero': activeCount === 0, 'is-unknown': activeCount === null }"
          :data-testid="`folder-badge-${folder.id}`"
        >{{ activeCount === null ? '—' : activeCount }}</span>
        <span class="folder-node__actions">
          <button
            type="button"
            class="folder-node__action"
            :title="labels.newSubfolder"
            :aria-label="labels.newSubfolder"
            :data-testid="`folder-new-sub-${folder.id}`"
            @click.stop="emitAction({ type: 'create-subfolder', parentId: folder.id })"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          </button>
          <button
            type="button"
            class="folder-node__action"
            :title="labels.rename"
            :aria-label="labels.rename"
            :data-testid="`folder-rename-${folder.id}`"
            @click.stop="emitAction({ type: 'rename-start', folderId: folder.id })"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M11.3 2.7a1.3 1.3 0 0 1 1.84 1.84L5.6 12.1 2.8 13.2l1.1-2.8 7.4-7.7Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
            </svg>
          </button>
          <button
            type="button"
            class="folder-node__action"
            :title="labels.moveTo"
            :aria-label="labels.moveTo"
            :data-testid="`folder-move-${folder.id}`"
            @click.stop="emitAction({ type: 'move-request', folderId: folder.id })"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button
            type="button"
            class="folder-node__action folder-node__action--danger"
            :title="labels.delete"
            :aria-label="labels.delete"
            :data-testid="`folder-delete-${folder.id}`"
            @click.stop="emitAction({ type: 'delete-request', folderId: folder.id })"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 4.5h9M6.2 4.5V3.2h3.6v1.3M5 4.5l.6 8.2a1 1 0 0 0 1 .9h2.8a1 1 0 0 0 1-.9l.6-8.2" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </span>
      </template>
    </div>

    <div v-if="isExpanded || isCreatingHere" class="folder-node__children">
      <div v-if="isCreatingHere" class="folder-node__row folder-node__row--draft" :style="childDraftStyle">
        <input
          class="folder-node__input"
          type="text"
          :value="editingName"
          :placeholder="labels.namePlaceholder"
          :aria-label="labels.newSubfolder"
          data-testid="folder-subfolder-input"
          @input="onInput"
          @keydown.enter.prevent="emitAction({ type: 'edit-submit' })"
          @keydown.esc.prevent="emitAction({ type: 'edit-cancel' })"
        />
        <button type="button" class="folder-node__action" data-testid="folder-subfolder-submit" @click="emitAction({ type: 'edit-submit' })">{{ labels.create }}</button>
        <button type="button" class="folder-node__action" data-testid="folder-subfolder-cancel" @click="emitAction({ type: 'edit-cancel' })">{{ labels.cancel }}</button>
      </div>
      <span v-if="isCreatingHere && editingError" class="folder-node__error folder-node__error--block" data-testid="folder-subfolder-error">{{ editingError }}</span>

      <TaskFolderTreeNode
        v-for="child in node.children"
        :key="child.folder.id"
        :node="child"
        :scope="scope"
        :counts="counts"
        :expanded="expanded"
        :renaming-id="renamingId"
        :creating-parent-id="creatingParentId"
        :editing-name="editingName"
        :editing-error="editingError"
        :labels="labels"
        :show-cancelled="showCancelled"
        @action="emit('action', $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.folder-node {
  min-width: 0;
}

.folder-node__row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding-right: 6px;
  border-radius: 6px;
  border: 1px solid transparent;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.folder-node__row:hover {
  background: color-mix(in srgb, var(--surface-soft) 60%, transparent);
}

.folder-node__row.is-selected {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
}

.folder-node__row.is-drop-target {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}

.folder-node__caret {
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

.folder-node__caret svg {
  width: 10px;
  height: 10px;
  transition: transform 0.12s ease;
}

.folder-node__caret svg.is-open {
  transform: rotate(90deg);
}

.folder-node__caret--empty {
  cursor: default;
}

.folder-node__label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 0.78rem;
  text-align: left;
  cursor: pointer;
}

.folder-node__icon {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  color: var(--text-secondary);
}

.folder-node__label.is-selected .folder-node__icon {
  color: var(--accent);
}

.folder-node__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.folder-node__label.is-selected {
  color: var(--accent);
  font-weight: 600;
}

.folder-node__badge {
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

/* 0 与「数字未到」都弱化，但用不同透明度区分：0 是已知的 0，`—` 是未知。 */
.folder-node__badge.is-zero {
  opacity: 0.45;
}

.folder-node__badge.is-unknown {
  opacity: 0.3;
}

.folder-node__actions {
  display: none;
  flex: 0 0 auto;
  align-items: center;
  gap: 1px;
}

.folder-node__row:hover .folder-node__badge,
.folder-node__row:focus-within .folder-node__badge {
  display: none;
}

.folder-node__row:hover .folder-node__actions,
.folder-node__row:focus-within .folder-node__actions {
  display: inline-flex;
}

.folder-node__action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.folder-node__action svg {
  width: 12px;
  height: 12px;
}

.folder-node__action:hover {
  background: color-mix(in srgb, var(--text-primary) 10%, transparent);
  color: var(--text-primary);
}

.folder-node__action--danger:hover {
  background: color-mix(in srgb, var(--state-danger, #ef4444) 18%, transparent);
  color: var(--state-danger, #ef4444);
}

.folder-node__input {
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

.folder-node__error {
  flex: 0 0 auto;
  color: var(--state-danger, #ef4444);
  font-size: 0.68rem;
}

.folder-node__error--block {
  display: block;
  padding: 0 0 4px 6px;
}

.folder-node__row--draft {
  gap: 4px;
}

.folder-node__children {
  min-width: 0;
}
</style>
