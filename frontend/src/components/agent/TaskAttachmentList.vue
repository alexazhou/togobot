<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ResourceItem } from '../../api/resources';
import type { TaskAttachment } from '../../types';
import { formatAttachmentSize, taskAttachmentLabel } from '../../composables/useTaskAttachments';
import { downloadTaskAttachment, taskAttachmentToResourceItem } from '../../utils/taskAttachments';
import ResourcePreviewModal from '../settings/ResourcePreviewModal.vue';

/**
 * 任务 / 事件附件展示（#788，PC）。
 *
 * 两种态：
 * - 正常：文件名（点开走既有 `ResourcePreviewModal` 预览）+ 「下载」；
 * - 资源已删除（后端 `missing: true`）：只展示 `#resource_id` + 「资源已删除」，不给预览/下载
 *   —— 点了也只是拿一个空文件。**不隐藏这一条**：知道「这里挂过东西、后来被删了」比看不见有用。
 *
 * 预览与下载都走既有资源通道（`ResourcePreviewModal` / `fetchResourceContent`），没有第二套。
 */
const props = withDefaults(defineProps<{
  attachments: TaskAttachment[];
  teamId: number | null;
  /** 紧凑模式：时间线里每条事件下方用（不画标题栏、行高更小）。 */
  compact?: boolean;
}>(), {
  compact: false,
});

const { t } = useI18n();

const previewOpen = ref(false);
const previewResource = ref<ResourceItem | null>(null);

function isMissing(attachment: TaskAttachment): boolean {
  return attachment.missing === true;
}

function canPreview(attachment: TaskAttachment): boolean {
  return !isMissing(attachment) && props.teamId !== null;
}

function openPreview(attachment: TaskAttachment): void {
  if (!canPreview(attachment) || props.teamId === null) {
    return;
  }
  previewResource.value = taskAttachmentToResourceItem(attachment, props.teamId);
  previewOpen.value = true;
}

function closePreview(): void {
  previewOpen.value = false;
  previewResource.value = null;
}

async function download(attachment: TaskAttachment): Promise<void> {
  if (!canPreview(attachment) || props.teamId === null) {
    return;
  }
  try {
    await downloadTaskAttachment(props.teamId, attachment);
  } catch (error) {
    console.error('[task][attachments] download failed', error);
  }
}
</script>

<template>
  <div
    v-if="attachments.length > 0"
    class="task-attachments"
    :class="{ 'task-attachments--compact': compact }"
    data-testid="task-attachments"
  >
    <p v-if="!compact" class="task-attachments__title">
      {{ t('agent.taskAttachmentsLabel') }}
      <span class="task-attachments__count">{{ attachments.length }}</span>
    </p>
    <ul class="task-attachments__list">
      <li
        v-for="attachment in attachments"
        :key="attachment.resource_id"
        class="task-attachments__item"
        :class="{ 'is-missing': isMissing(attachment) }"
        :data-resource-id="attachment.resource_id"
        data-testid="task-attachment-item"
      >
        <template v-if="isMissing(attachment)">
          <span class="task-attachments__name" data-testid="task-attachment-name">
            {{ taskAttachmentLabel(attachment) }}
          </span>
          <span class="task-attachments__missing" data-testid="task-attachment-missing">
            {{ t('agent.taskAttachmentMissing') }}
          </span>
        </template>
        <template v-else>
          <button
            type="button"
            class="task-attachments__name task-attachments__name--btn"
            :title="attachment.resource_path || taskAttachmentLabel(attachment)"
            data-testid="task-attachment-name"
            @click="openPreview(attachment)"
          >
            {{ taskAttachmentLabel(attachment) }}
          </button>
          <span v-if="formatAttachmentSize(attachment.size_bytes)" class="task-attachments__size">
            {{ formatAttachmentSize(attachment.size_bytes) }}
          </span>
          <button
            type="button"
            class="task-attachments__download"
            :disabled="teamId === null"
            data-testid="task-attachment-download"
            @click="download(attachment)"
          >
            {{ t('agent.taskAttachmentDownload') }}
          </button>
        </template>
      </li>
    </ul>

    <ResourcePreviewModal
      :open="previewOpen"
      :team-id="teamId"
      :resource="previewResource"
      @close="closePreview"
    />
  </div>
</template>

<style scoped>
.task-attachments {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.task-attachments__title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--text-strong);
  font-size: 0.78rem;
  font-weight: 700;
}

.task-attachments__count {
  color: var(--text-tertiary);
  font-weight: 600;
}

.task-attachments__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.task-attachments__item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 4px 8px;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  background: var(--surface-panel-muted);
  font-size: 0.78rem;
}

.task-attachments__item.is-missing {
  border-style: dashed;
  color: var(--text-tertiary);
}

.task-attachments__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  text-align: left;
}

.task-attachments__name--btn {
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: var(--accent);
  cursor: pointer;
}

.task-attachments__name--btn:hover {
  text-decoration: underline;
}

.task-attachments__size,
.task-attachments__missing {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.task-attachments__download {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--text-secondary);
  font: inherit;
  font-size: 0.74rem;
  cursor: pointer;
}

.task-attachments__download:hover:not(:disabled) {
  color: var(--accent);
  text-decoration: underline;
}

.task-attachments__download:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.task-attachments--compact .task-attachments__item {
  min-height: 24px;
  padding: 2px 6px;
  background: transparent;
}
</style>
