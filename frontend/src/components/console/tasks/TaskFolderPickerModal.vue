<script setup lang="ts">
/**
 * 目录选择弹窗（#558 复用控件）：
 * - 左侧目录栏「移动到…」
 * - 任务详情弹窗「所属目录」修改
 *
 * 展示根级 + 树形缩进目录列表，点击选中后点「确认」提交。
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { TaskFolder } from '../../../types';
import { buildFolderForest, type TaskFolderNode } from '../../../utils/taskBoard';
import ModalDialog from '../../ui/ModalDialog.vue';

const props = withDefaults(defineProps<{
  open: boolean;
  title: string;
  folders: TaskFolder[];
  /** 根级选项文案（如「根级」）。 */
  rootLabel?: string;
  /** 不可选的目录 id 集合（如移动目录时排除自身与后代）。 */
  blockedFolderIds?: ReadonlySet<number>;
  /** 打开时预选中的目录 id；传入 `undefined` 表示打开时不预选，需用户手动点选。 */
  initialFolderId?: number | null | undefined;
  zIndex?: number;
}>(), {
  rootLabel: '',
  blockedFolderIds: () => new Set<number>(),
  initialFolderId: undefined,
  zIndex: 90,
});

const emit = defineEmits<{
  confirm: [folderId: number | null];
  close: [];
}>();

const { t } = useI18n();

const selectedFolderId = ref<number | null | undefined>(undefined);

watch(
  () => [props.open, props.initialFolderId] as const,
  ([open, initial]) => {
    if (open) {
      selectedFolderId.value = initial;
    } else {
      selectedFolderId.value = undefined;
    }
  },
  { immediate: true },
);

const options = computed<Array<{ folder: TaskFolder; depth: number }>>(() => {
  const flat: Array<{ folder: TaskFolder; depth: number }> = [];
  const walk = (nodes: TaskFolderNode[]): void => {
    for (const node of nodes) {
      if (!props.blockedFolderIds.has(node.folder.id)) {
        flat.push({ folder: node.folder, depth: node.depth });
      }
      walk(node.children);
    }
  };
  walk(buildFolderForest(props.folders));
  return flat;
});

const resolvedRootLabel = computed(() => props.rootLabel || t('taskFolder.moveToRoot'));

function selectTarget(folderId: number | null): void {
  selectedFolderId.value = folderId;
}

function handleConfirm(): void {
  if (selectedFolderId.value === undefined) {
    return;
  }
  emit('confirm', selectedFolderId.value);
}
</script>

<template>
  <ModalDialog
    :open="open"
    :title="title"
    :width="440"
    :z-index="zIndex"
    overlay-background="rgba(112, 133, 160, 0.22)"
    overlay-blur="blur(6px)"
    @close="emit('close')"
  >
    <ul class="folder-picker__list" data-testid="move-target-list">
      <li>
        <button
          type="button"
          class="folder-picker__item"
          :class="{ 'is-selected': selectedFolderId === null }"
          data-testid="move-target-root"
          @click="selectTarget(null)"
        >
          <svg class="folder-picker__icon" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2.5 4.25A1.75 1.75 0 0 1 4.25 2.5h2.38c.46 0 .9.18 1.24.51l.62.62c.19.19.44.3.71.3h2.55a1.75 1.75 0 0 1 1.75 1.75v5.57A1.75 1.75 0 0 1 11.75 13h-7.5A1.75 1.75 0 0 1 2.5 11.25V4.25Z"
              fill="none"
              stroke="currentColor"
              stroke-width="1.35"
              stroke-linejoin="round"
            />
          </svg>
          <span>{{ resolvedRootLabel }}</span>
        </button>
      </li>
      <li v-for="option in options" :key="option.folder.id">
        <button
          type="button"
          class="folder-picker__item"
          :class="{ 'is-selected': selectedFolderId === option.folder.id }"
          :style="{ paddingLeft: `${8 + (option.depth + 1) * 16}px` }"
          :data-testid="`move-target-${option.folder.id}`"
          @click="selectTarget(option.folder.id)"
        >
          <svg class="folder-picker__icon" viewBox="0 0 16 16" aria-hidden="true">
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
      <button type="button" class="folder-picker__btn" data-testid="move-cancel" @click="emit('close')">
        {{ t('common.cancel') }}
      </button>
      <button
        type="button"
        class="folder-picker__btn folder-picker__btn--primary"
        data-testid="move-confirm"
        :disabled="selectedFolderId === undefined"
        @click="handleConfirm"
      >
        {{ t('common.confirm') }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.folder-picker__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 320px;
  overflow: auto;
}

.folder-picker__item {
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

.folder-picker__icon {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  color: var(--text-secondary);
}

.folder-picker__item:hover {
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
}

.folder-picker__item.is-selected {
  border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-weight: 600;
}

.folder-picker__item.is-selected .folder-picker__icon {
  color: var(--accent);
}

.folder-picker__btn {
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

.folder-picker__btn:hover:not(:disabled) {
  color: var(--text-primary);
  background: color-mix(in srgb, var(--surface-soft) 70%, transparent);
}

.folder-picker__btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.folder-picker__btn--primary {
  border-color: color-mix(in srgb, var(--accent) 60%, transparent);
  color: var(--accent);
}
</style>
