<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ResourceItem } from '../../../api/resources';
import type { TaskAttachment } from '../../../types';
import { formatAttachmentSize, taskAttachmentLabel } from '../../../composables/useTaskAttachments';
import { taskAttachmentToResourceItem } from '../../../utils/taskAttachments';
import { useResourcePreview } from '../../../composables/settings/useResourcePreview';
import { fetchResourceContent } from '../../../api/resources';

/**
 * 手机端任务 / 事件附件展示（#788）。
 *
 * 与 PC `TaskAttachmentList.vue` 同一口径：
 * - 正常项：文件名 + 体积，点开走底部预览层（`useResourcePreview`，与「设置 → 资源」同一份控制器），
 *   也可以直接下载；
 * - `missing: true`（资源被删）：只显示文件名 / `#id` + 「资源已删除」，不给预览/下载入口。
 */
const props = withDefaults(defineProps<{
  attachments: TaskAttachment[];
  teamId: number | null;
  /** 紧凑（时间线内）：去掉小标题。 */
  compact?: boolean;
}>(), {
  compact: false,
});

const { t } = useI18n();

const previewOpen = ref(false);
const previewTarget = ref<ResourceItem | null>(null);

const {
  kind: previewKind,
  textContent: previewText,
  textTruncated: previewTextTruncated,
  objectUrl: previewObjectUrl,
  isLoading: previewLoading,
  errorMessage: previewError,
  failedFetch: previewFailedFetch,
  fileName: previewFileName,
  sourceOnlyHint: previewSourceOnly,
  open: openPreviewContent,
  close: closePreviewContent,
  download,
  handleImageError,
} = useResourcePreview({
  t: (key, params) => t(key, params ?? {}),
  fetchContent: fetchResourceContent,
  dedupeFailureNotice: false,
});

function isMissing(attachment: TaskAttachment): boolean {
  return attachment.missing === true;
}

function canOpen(attachment: TaskAttachment): boolean {
  return !isMissing(attachment) && props.teamId !== null;
}

async function openPreview(attachment: TaskAttachment): Promise<void> {
  if (!canOpen(attachment) || props.teamId === null) {
    return;
  }
  const resource = taskAttachmentToResourceItem(attachment, props.teamId);
  previewTarget.value = resource;
  previewOpen.value = true;
  await openPreviewContent(resource, props.teamId);
}

function closePreview(): void {
  closePreviewContent();
  previewOpen.value = false;
  previewTarget.value = null;
}

async function downloadAttachment(attachment: TaskAttachment): Promise<void> {
  if (!canOpen(attachment) || props.teamId === null) {
    return;
  }
  const resource = taskAttachmentToResourceItem(attachment, props.teamId);
  // `download` 作用于当前预览目标：先把它设成这一条（不预先拉流，`download` 类型无需预取）。
  previewTarget.value = resource;
  await openPreviewContent(resource, props.teamId);
  await download();
  closePreview();
}

const visible = computed(() => props.attachments.filter((item) => item.resource_id > 0));
</script>

<template>
  <div v-if="visible.length > 0" class="mx-task-att" data-testid="mx-task-attachments">
    <p v-if="!compact" class="mx-task-att__title">{{ t('agent.taskAttachmentsLabel') }}</p>
    <ul class="mx-task-att__list">
      <li
        v-for="attachment in visible"
        :key="attachment.resource_id"
        class="mx-task-att__item"
        :class="{ 'is-missing': isMissing(attachment) }"
        :data-resource-id="attachment.resource_id"
        data-testid="mx-task-attachment-item"
      >
        <button
          v-if="!isMissing(attachment)"
          type="button"
          class="mx-task-att__name"
          data-testid="mx-task-attachment-name"
          @click="openPreview(attachment)"
        >
          {{ taskAttachmentLabel(attachment) }}
        </button>
        <span v-else class="mx-task-att__name mx-task-att__name--static" data-testid="mx-task-attachment-name">
          {{ taskAttachmentLabel(attachment) }}
        </span>

        <span v-if="isMissing(attachment)" class="mx-chip mx-task-att__missing" data-testid="mx-task-attachment-missing">
          {{ t('agent.taskAttachmentMissing') }}
        </span>
        <template v-else>
          <span v-if="formatAttachmentSize(attachment.size_bytes)" class="mx-task-att__size">
            {{ formatAttachmentSize(attachment.size_bytes) }}
          </span>
          <button
            type="button"
            class="mx-task-att__download"
            data-testid="mx-task-attachment-download"
            @click="downloadAttachment(attachment)"
          >
            {{ t('agent.taskAttachmentDownload') }}
          </button>
        </template>
      </li>
    </ul>

    <div v-if="previewOpen && previewTarget" class="mx-task-att__overlay" @click.self="closePreview">
      <div class="mx-task-att__sheet" role="dialog" aria-modal="true" data-testid="mx-task-attachment-preview">
        <div class="mx-task-att__sheet-head">
          <span class="mx-task-att__sheet-title">{{ previewFileName }}</span>
          <button type="button" class="mx-task-att__download" @click="closePreview">
            {{ t('common.close') }}
          </button>
        </div>
        <p v-if="previewLoading" class="mx-task-att__hint">{{ t('common.loading') }}</p>
        <p v-else-if="previewError && previewFailedFetch" class="mx-task-att__error">{{ previewError }}</p>
        <template v-else>
          <div v-if="previewKind === 'image'" class="mx-task-att__canvas">
            <img
              v-if="previewObjectUrl"
              class="mx-task-att__image"
              :src="previewObjectUrl"
              :alt="previewFileName"
              @error="handleImageError"
            />
            <p v-if="previewError" class="mx-task-att__error">{{ previewError }}</p>
          </div>
          <div v-else-if="previewKind === 'pdf'" class="mx-task-att__canvas">
            <iframe
              v-if="previewObjectUrl"
              class="mx-task-att__pdf"
              :src="previewObjectUrl"
              :title="previewFileName"
            />
          </div>
          <div v-else-if="previewKind === 'text'" class="mx-task-att__text-wrap">
            <pre class="mx-task-att__text">{{ previewText }}</pre>
            <p v-if="previewTextTruncated" class="mx-task-att__hint">
              {{ t('settings.resources.textTruncated') }}
            </p>
          </div>
          <p v-else class="mx-task-att__hint">{{ t('settings.resources.noPreview') }}</p>
          <p v-if="previewSourceOnly" class="mx-task-att__hint">{{ t('settings.resources.sourceOnlyBadge') }}</p>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mx-task-att {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mx-task-att__title {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.76rem;
  font-weight: 600;
}

.mx-task-att__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.mx-task-att__item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 3px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: var(--surface-panel-muted);
  font-size: 0.8rem;
}

.mx-task-att__item.is-missing {
  border-style: dashed;
  color: var(--text-tertiary);
}

.mx-task-att__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--state-info);
  font: inherit;
  text-align: left;
}

.mx-task-att__name--static {
  color: var(--text-tertiary);
}

.mx-task-att__size {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.72rem;
}

.mx-task-att__download {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  padding: 2px 0;
  color: var(--state-info);
  font: inherit;
  font-size: 0.78rem;
}

.mx-task-att__missing {
  flex: 0 0 auto;
}

.mx-task-att__overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: flex-end;
  background: rgba(6, 10, 16, 0.45);
}

.mx-task-att__sheet {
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

.mx-task-att__sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mx-task-att__sheet-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: 0.88rem;
  font-weight: 600;
}

.mx-task-att__canvas {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 120px;
}

.mx-task-att__image {
  max-width: 100%;
  max-height: 60vh;
  border-radius: 8px;
}

.mx-task-att__pdf {
  width: 100%;
  height: 60vh;
  border: 0;
  border-radius: 8px;
}

.mx-task-att__text {
  margin: 0;
  max-height: 55vh;
  overflow: auto;
  padding: 10px;
  border-radius: 8px;
  background: var(--surface-panel-deep);
  color: var(--text-primary);
  font-size: 0.74rem;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.mx-task-att__hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: 0.76rem;
}

.mx-task-att__error {
  margin: 0;
  color: var(--text-danger-strong);
  font-size: 0.78rem;
}
</style>
