<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { listResources, type ResourceItem } from '../../../api/resources';
import {
  MAX_TASK_ATTACHMENTS,
  formatAttachmentSize,
  taskAttachmentLabel,
  type TaskAttachmentPickerModel,
  type TaskAttachmentRejection,
} from '../../../composables/useTaskAttachments';

/**
 * 手机端任务附件选择器（#788）。
 *
 * 与 PC `TaskAttachmentPicker.vue` 同一套状态机（`useTaskAttachments`，父组件 `reactive(...)` 后传入）：
 * 「选团队已有资源」（底部弹层 + 搜索 + 多选）与「上传文件」（`/.auto/task`）两条来源。
 */
const props = withDefaults(defineProps<{
  model: TaskAttachmentPickerModel;
  teamId: number | null;
  disabled?: boolean;
  testId?: string;
}>(), {
  disabled: false,
  testId: 'mx-task-attachment',
});

const { t } = useI18n();

const fileInput = ref<HTMLInputElement | null>(null);

const sheetOpen = ref(false);
const loading = ref(false);
const loadError = ref('');
const keyword = ref('');
const resources = ref<ResourceItem[]>([]);
const selected = ref<ResourceItem[]>([]);

function rejectionText(rejection: TaskAttachmentRejection): string {
  if (rejection.kind === 'too-many') {
    return t('agent.taskAttachmentTooMany', { count: Number(rejection.detail) || MAX_TASK_ATTACHMENTS });
  }
  if (rejection.kind === 'empty-file') {
    return t('agent.taskAttachmentEmptyFile', { name: rejection.fileName });
  }
  return t('agent.taskAttachmentUploadFailed', { name: rejection.fileName });
}

async function loadResources(text: string): Promise<void> {
  if (props.teamId === null) {
    resources.value = [];
    return;
  }
  loading.value = true;
  loadError.value = '';
  try {
    const result = await listResources(props.teamId, { keyword: text, limit: 50 });
    resources.value = result.items;
  } catch (error) {
    loadError.value = t('agent.taskAttachmentLoadFailed');
    console.error('[mobile][task][attachments] load resources failed', error);
  } finally {
    loading.value = false;
  }
}

function openSheet(): void {
  if (props.disabled) {
    return;
  }
  sheetOpen.value = true;
  keyword.value = '';
  selected.value = [];
  void loadResources('');
}

function closeSheet(): void {
  sheetOpen.value = false;
  selected.value = [];
}

function isPicked(resource: ResourceItem): boolean {
  return selected.value.some((item) => item.id === resource.id);
}

function togglePick(resource: ResourceItem): void {
  selected.value = isPicked(resource)
    ? selected.value.filter((item) => item.id !== resource.id)
    : [...selected.value, resource];
}

function confirmPick(): void {
  props.model.addExisting(selected.value);
  sheetOpen.value = false;
  selected.value = [];
}

watch(keyword, (text) => {
  if (sheetOpen.value) {
    void loadResources(text);
  }
});

function triggerUpload(): void {
  if (props.disabled || props.model.uploading) {
    return;
  }
  fileInput.value?.click();
}

async function handleFilesSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const files = input?.files ? Array.from(input.files) : [];
  if (files.length > 0) {
    await props.model.addFiles(props.teamId, files);
  }
  if (input) {
    input.value = '';
  }
}
</script>

<template>
  <div class="mx-task-att-picker" :data-testid="testId">
    <div class="mx-task-att-picker__actions">
      <button
        type="button"
        class="mx-task-att-picker__btn"
        :disabled="disabled || teamId === null"
        :data-testid="`${testId}-pick`"
        @click="openSheet"
      >
        {{ t('agent.taskAttachmentPick') }}
      </button>
      <button
        type="button"
        class="mx-task-att-picker__btn"
        :disabled="disabled || model.uploading || teamId === null"
        :data-testid="`${testId}-upload`"
        @click="triggerUpload"
      >
        {{ model.uploading ? t('agent.taskAttachmentUploading') : t('agent.taskAttachmentUpload') }}
      </button>
      <input
        ref="fileInput"
        type="file"
        multiple
        class="mx-task-att-picker__file"
        :data-testid="`${testId}-file`"
        @change="handleFilesSelected"
      />
    </div>

    <ul v-if="model.items.length > 0" class="mx-task-att-picker__list">
      <li
        v-for="item in model.items"
        :key="item.resource_id"
        class="mx-task-att-picker__item"
        :data-resource-id="item.resource_id"
        :data-testid="`${testId}-item`"
      >
        <span class="mx-task-att-picker__name">{{ taskAttachmentLabel(item) }}</span>
        <span v-if="formatAttachmentSize(item.size_bytes)" class="mx-task-att-picker__size">
          {{ formatAttachmentSize(item.size_bytes) }}
        </span>
        <button
          type="button"
          class="mx-task-att-picker__remove"
          :aria-label="t('agent.taskAttachmentRemove')"
          :disabled="disabled"
          :data-testid="`${testId}-remove`"
          @click="model.remove(item.resource_id)"
        >
          ×
        </button>
      </li>
    </ul>

    <p v-if="model.rejected.length > 0" class="mx-task-att-picker__error" :data-testid="`${testId}-error`">
      {{ rejectionText(model.rejected[0]) }}
    </p>

    <div v-if="sheetOpen" class="mx-task-att-picker__overlay" @click.self="closeSheet">
      <div class="mx-task-att-picker__sheet" role="dialog" aria-modal="true" :data-testid="`${testId}-sheet`">
        <div class="mx-task-att-picker__sheet-head">
          <span class="mx-task-att-picker__sheet-title">{{ t('agent.taskAttachmentPickerTitle') }}</span>
          <button type="button" class="mx-task-att-picker__btn" @click="closeSheet">
            {{ t('common.cancel') }}
          </button>
        </div>

        <input
          v-model="keyword"
          type="search"
          class="mx-task-att-picker__search"
          :placeholder="t('agent.taskAttachmentPickerSearch')"
          :data-testid="`${testId}-search`"
        />

        <p v-if="loading" class="mx-task-att-picker__hint">{{ t('common.loading') }}</p>
        <p v-else-if="loadError" class="mx-task-att-picker__error">{{ loadError }}</p>
        <p v-else-if="resources.length === 0" class="mx-task-att-picker__hint">
          {{ t('agent.taskAttachmentPickerEmpty') }}
        </p>
        <ul v-else class="mx-task-att-picker__resources">
          <li v-for="resource in resources" :key="resource.id">
            <button
              type="button"
              class="mx-task-att-picker__resource"
              :class="{ 'is-selected': isPicked(resource) }"
              :aria-pressed="isPicked(resource)"
              :data-testid="`${testId}-resource`"
              :data-resource-id="resource.id"
              @click="togglePick(resource)"
            >
              <span class="mx-task-att-picker__resource-name">{{ resource.resource_path }}</span>
              <span v-if="formatAttachmentSize(resource.size_bytes)" class="mx-task-att-picker__size">
                {{ formatAttachmentSize(resource.size_bytes) }}
              </span>
            </button>
          </li>
        </ul>

        <div class="mx-task-att-picker__sheet-foot">
          <span class="mx-task-att-picker__hint">
            {{ t('agent.taskAttachmentPickerSelected', { count: selected.length }) }}
          </span>
          <button
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            :disabled="selected.length === 0"
            :data-testid="`${testId}-confirm`"
            @click="confirmPick"
          >
            {{ t('common.confirm') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mx-task-att-picker {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mx-task-att-picker__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.mx-task-att-picker__file {
  display: none;
}

.mx-task-att-picker__btn {
  border: 1px solid var(--border-default);
  border-radius: 10px;
  background: var(--surface-panel-muted);
  padding: 4px 10px;
  color: var(--text-secondary);
  font: inherit;
  font-size: 0.78rem;
}

.mx-task-att-picker__btn:disabled {
  opacity: 0.45;
}

.mx-task-att-picker__list,
.mx-task-att-picker__resources {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.mx-task-att-picker__item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 2px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: var(--surface-panel-muted);
  font-size: 0.78rem;
}

.mx-task-att-picker__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.mx-task-att-picker__size {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.mx-task-att-picker__remove {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  padding: 0 2px;
  color: var(--text-tertiary);
  font-size: 0.95rem;
  line-height: 1;
}

.mx-task-att-picker__error {
  margin: 0;
  color: var(--text-danger-strong);
  font-size: 0.76rem;
}

.mx-task-att-picker__hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: 0.76rem;
}

.mx-task-att-picker__overlay {
  position: fixed;
  inset: 0;
  z-index: 92;
  display: flex;
  align-items: flex-end;
  background: rgba(6, 10, 16, 0.45);
}

.mx-task-att-picker__sheet {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-height: 82vh;
  overflow-y: auto;
  padding: 14px 16px 20px;
  border-radius: 16px 16px 0 0;
  background: var(--surface-panel);
  border-top: 1px solid var(--border-subtle);
}

.mx-task-att-picker__sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mx-task-att-picker__sheet-title {
  color: var(--text-primary);
  font-size: 0.88rem;
  font-weight: 600;
}

.mx-task-att-picker__search {
  width: 100%;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  background: var(--surface-input);
  padding: 7px 10px;
  color: var(--text-primary);
  font: inherit;
  /* #522：输入框字号必须 ≥ 16px，否则 iOS 聚焦会把整页放大。 */
  font-size: 1rem;
}

.mx-task-att-picker__resource {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  padding: 6px 8px;
  color: var(--text-primary);
  font: inherit;
  font-size: 0.78rem;
  text-align: left;
}

.mx-task-att-picker__resource.is-selected {
  border-color: var(--accent);
  background: var(--surface-panel-muted);
}

.mx-task-att-picker__resource-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mx-task-att-picker__sheet-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}
</style>
