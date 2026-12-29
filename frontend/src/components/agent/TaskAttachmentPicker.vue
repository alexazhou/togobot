<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { listResources, type ResourceItem } from '../../api/resources';
import {
  MAX_TASK_ATTACHMENTS,
  formatAttachmentSize,
  taskAttachmentLabel,
  type TaskAttachmentPickerModel,
  type TaskAttachmentRejection,
} from '../../composables/useTaskAttachments';
import ModalDialog from '../ui/ModalDialog.vue';

/**
 * 任务附件选择器（#788，PC）。
 *
 * 两条来源都支持：**从团队已有资源里挑**（`listResources` + 多选）与**直接上传新文件**
 * （`useTaskAttachments.addFiles`，落 `/.auto/task`）。状态机在 `useTaskAttachments` 里，
 * 本组件只管渲染与调它 —— 父组件把那个 composable 的结果（`reactive(...)` 后）作为 `model` 传进来。
 */

const props = withDefaults(defineProps<{
  model: TaskAttachmentPickerModel;
  teamId: number | null;
  disabled?: boolean;
  /** 测试用前缀（默认 `task-attachment-picker`）。 */
  testId?: string;
}>(), {
  disabled: false,
  testId: 'task-attachment-picker',
});

const { t } = useI18n();

const fileInput = ref<HTMLInputElement | null>(null);

const pickerOpen = ref(false);
const pickerLoading = ref(false);
const pickerError = ref('');
const pickerKeyword = ref('');
const pickerItems = ref<ResourceItem[]>([]);
/** 弹窗内临时选中的资源（点「确定」才写进 `model`）。 */
const pickerSelected = ref<ResourceItem[]>([]);

function rejectionText(rejection: TaskAttachmentRejection): string {
  if (rejection.kind === 'too-many') {
    return t('agent.taskAttachmentTooMany', { count: Number(rejection.detail) || MAX_TASK_ATTACHMENTS });
  }
  if (rejection.kind === 'empty-file') {
    return t('agent.taskAttachmentEmptyFile', { name: rejection.fileName });
  }
  return t('agent.taskAttachmentUploadFailed', { name: rejection.fileName });
}

async function loadResources(keyword: string): Promise<void> {
  if (props.teamId === null) {
    pickerItems.value = [];
    return;
  }
  pickerLoading.value = true;
  pickerError.value = '';
  try {
    const result = await listResources(props.teamId, { keyword, limit: 50 });
    pickerItems.value = result.items;
  } catch (error) {
    pickerError.value = t('agent.taskAttachmentLoadFailed');
    console.error('[task][attachments] load resources failed', error);
  } finally {
    pickerLoading.value = false;
  }
}

function openPicker(): void {
  if (props.disabled) {
    return;
  }
  pickerOpen.value = true;
  pickerKeyword.value = '';
  pickerSelected.value = [];
  void loadResources('');
}

function closePicker(): void {
  pickerOpen.value = false;
  pickerSelected.value = [];
}

function togglePick(resource: ResourceItem): void {
  if (pickerSelected.value.some((item) => item.id === resource.id)) {
    pickerSelected.value = pickerSelected.value.filter((item) => item.id !== resource.id);
    return;
  }
  pickerSelected.value = [...pickerSelected.value, resource];
}

function confirmPick(): void {
  props.model.addExisting(pickerSelected.value);
  pickerOpen.value = false;
  pickerSelected.value = [];
}

watch(pickerKeyword, (keyword) => {
  if (pickerOpen.value) {
    void loadResources(keyword);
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
  <div class="task-att-picker" :data-testid="testId">
    <div class="task-att-picker__head">
      <span class="task-att-picker__label">
        {{ t('agent.taskAttachmentsLabel') }}
        <span class="task-att-picker__limit">
          {{ t('agent.taskAttachmentLimitHint', { count: MAX_TASK_ATTACHMENTS }) }}
        </span>
      </span>
      <div class="task-att-picker__actions">
        <button
          type="button"
          class="task-att-picker__btn"
          :disabled="disabled || teamId === null"
          :data-testid="`${testId}-pick`"
          @click="openPicker"
        >
          {{ t('agent.taskAttachmentPick') }}
        </button>
        <button
          type="button"
          class="task-att-picker__btn"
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
          class="task-att-picker__file"
          :data-testid="`${testId}-file`"
          @change="handleFilesSelected"
        />
      </div>
    </div>

    <ul v-if="model.items.length > 0" class="task-att-picker__list">
      <li
        v-for="item in model.items"
        :key="item.resource_id"
        class="task-att-picker__item"
        :data-resource-id="item.resource_id"
        :data-testid="`${testId}-item`"
      >
        <span class="task-att-picker__name">{{ taskAttachmentLabel(item) }}</span>
        <span v-if="formatAttachmentSize(item.size_bytes)" class="task-att-picker__size">
          {{ formatAttachmentSize(item.size_bytes) }}
        </span>
        <button
          type="button"
          class="task-att-picker__remove"
          :aria-label="t('agent.taskAttachmentRemove')"
          :disabled="disabled"
          :data-testid="`${testId}-remove`"
          @click="model.remove(item.resource_id)"
        >
          ×
        </button>
      </li>
    </ul>

    <p v-if="model.rejected.length > 0" class="task-att-picker__error" :data-testid="`${testId}-error`">
      {{ rejectionText(model.rejected[0]) }}
    </p>

    <ModalDialog
      :open="pickerOpen"
      :title="t('agent.taskAttachmentPickerTitle')"
      :width="520"
      :z-index="96"
      @close="closePicker"
    >
      <div class="task-att-picker__modal" :data-testid="`${testId}-modal`">
        <input
          v-model="pickerKeyword"
          type="search"
          class="task-att-picker__search"
          :placeholder="t('agent.taskAttachmentPickerSearch')"
          :data-testid="`${testId}-search`"
        />
        <p v-if="pickerLoading" class="task-att-picker__hint">{{ t('common.loading') }}</p>
        <p v-else-if="pickerError" class="task-att-picker__error">{{ pickerError }}</p>
        <p v-else-if="pickerItems.length === 0" class="task-att-picker__hint">
          {{ t('agent.taskAttachmentPickerEmpty') }}
        </p>
        <ul v-else class="task-att-picker__resources">
          <li v-for="resource in pickerItems" :key="resource.id">
            <button
              type="button"
              class="task-att-picker__resource"
              :class="{ 'is-selected': pickerSelected.some((item) => item.id === resource.id) }"
              :aria-pressed="pickerSelected.some((item) => item.id === resource.id)"
              :data-testid="`${testId}-resource`"
              :data-resource-id="resource.id"
              @click="togglePick(resource)"
            >
              <span class="task-att-picker__resource-name">{{ resource.resource_path }}</span>
              <span v-if="formatAttachmentSize(resource.size_bytes)" class="task-att-picker__size">
                {{ formatAttachmentSize(resource.size_bytes) }}
              </span>
            </button>
          </li>
        </ul>
        <footer class="task-att-picker__modal-footer">
          <span class="task-att-picker__selected">
            {{ t('agent.taskAttachmentPickerSelected', { count: pickerSelected.length }) }}
          </span>
          <div class="task-att-picker__modal-actions">
            <button type="button" class="task-att-picker__btn" @click="closePicker">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="task-att-picker__btn task-att-picker__btn--primary"
              :disabled="pickerSelected.length === 0"
              :data-testid="`${testId}-confirm`"
              @click="confirmPick"
            >
              {{ t('common.confirm') }}
            </button>
          </div>
        </footer>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped>
.task-att-picker {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.task-att-picker__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.task-att-picker__label {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  color: var(--text-strong);
  font-size: 0.78rem;
  font-weight: 600;
}

.task-att-picker__limit {
  color: var(--text-tertiary);
  font-size: 0.7rem;
  font-weight: 400;
}

.task-att-picker__actions {
  display: inline-flex;
  gap: 6px;
}

.task-att-picker__file {
  display: none;
}

.task-att-picker__btn {
  border: 1px solid var(--border-default);
  border-radius: 8px;
  background: var(--surface-panel-muted);
  padding: 3px 8px;
  color: var(--text-secondary);
  font: inherit;
  font-size: 0.74rem;
  cursor: pointer;
}

.task-att-picker__btn:hover:not(:disabled) {
  color: var(--accent);
  border-color: var(--accent);
}

.task-att-picker__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.task-att-picker__btn--primary {
  color: var(--accent);
  border-color: var(--accent);
}

.task-att-picker__list,
.task-att-picker__resources {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.task-att-picker__item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 26px;
  padding: 2px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  background: var(--surface-panel-muted);
  font-size: 0.76rem;
}

.task-att-picker__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.task-att-picker__size {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.task-att-picker__remove {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  padding: 0 2px;
  color: var(--text-tertiary);
  font-size: 0.9rem;
  line-height: 1;
  cursor: pointer;
}

.task-att-picker__remove:hover:not(:disabled) {
  color: var(--state-danger);
}

.task-att-picker__error {
  margin: 0;
  color: var(--text-danger-strong);
  font-size: 0.74rem;
}

.task-att-picker__hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: 0.76rem;
}

.task-att-picker__modal {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 18px 16px;
}

.task-att-picker__search {
  width: 100%;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  background: var(--surface-input);
  padding: 6px 10px;
  color: var(--text-primary);
  font: inherit;
  font-size: 0.8rem;
}

.task-att-picker__resources {
  max-height: 260px;
  overflow-y: auto;
}

.task-att-picker__resource {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  padding: 5px 8px;
  color: var(--text-primary);
  font: inherit;
  font-size: 0.78rem;
  text-align: left;
  cursor: pointer;
}

.task-att-picker__resource:hover {
  background: var(--surface-panel-muted);
}

.task-att-picker__resource.is-selected {
  border-color: var(--accent);
  background: var(--surface-panel-muted);
}

.task-att-picker__resource-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-att-picker__modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.task-att-picker__selected {
  color: var(--text-tertiary);
  font-size: 0.74rem;
}

.task-att-picker__modal-actions {
  display: inline-flex;
  gap: 6px;
}
</style>
