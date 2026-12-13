<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ResourceItem } from '../../api/resources';
import { fetchResourceContent } from '../../api/resources';
import { showGlobalRequestError } from '../../appUiState';
import { useResourcePreview } from '../../composables/settings/useResourcePreview';
import ModalDialog from '../ui/ModalDialog.vue';

const props = defineProps<{
  open: boolean;
  teamId: number | null;
  resource: ResourceItem | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

const { t } = useI18n();

/**
 * 鉴权拉流、回包类型矫正、文本切片、`ObjectURL` 生命周期、下载与失败提示编排，
 * 全部来自跨端 `useResourcePreview`（手机 `ResourcesPanel` 用的是同一个）。
 * 本弹窗只剩桌面端外壳：模态框、Esc 关闭、`<iframe>` / `<img>` 的呈现。
 *
 * 失败提示仍走全局错误层（`showGlobalRequestError`，`App.vue` 的
 * `.global-error-toast-layer`），并按 #448 对「阶段 + 原因」去重。
 */
const preview = useResourcePreview({
  t: (key, params) => t(key, params ?? {}),
  // 显式传本侧的请求引用，保持既有单测 `vi.mock('../../../api/resources')` 继续生效。
  fetchContent: fetchResourceContent,
  dedupeFailureNotice: true,
  notifyFailure: (phase, reason, resource) => {
    showGlobalRequestError({
      title: phase === 'download'
        ? t('settings.resources.downloadErrorTitle')
        : t('settings.resources.previewErrorTitle'),
      path: resource?.resource_path ?? '',
      detail: reason,
    });
  },
});

const {
  kind,
  contentType,
  textContent,
  textTruncated,
  objectUrl,
  isLoading,
  errorMessage,
  fileName,
  sourceOnlyHint,
  sizeLabel,
  // 注意：不能用 `open` 作本地名——模板里的 `:open="open"` 指的是 `props.open`。
  open: loadPreview,
  close,
  download: downloadResource,
  handleImageError,
  releaseObjectUrl,
} = preview;

function handleClose(): void {
  releaseObjectUrl();
  emit('close');
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open) {
    handleClose();
  }
}

watch(
  () => [props.open, props.resource?.id, props.teamId] as const,
  ([isOpen, , teamId]) => {
    if (isOpen && props.resource) {
      void loadPreview(props.resource, teamId);
    } else {
      close();
    }
  },
  { immediate: true },
);

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', handleKeydown);
}

onBeforeUnmount(() => {
  releaseObjectUrl();
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeydown);
  }
});
</script>

<template>
  <ModalDialog
    :open="open"
    :z-index="150"
    :width="960"
    :title="t('settings.resources.previewTitle')"
    :close-label="t('common.close')"
    @close="handleClose"
  >
    <div class="resource-preview">
      <header class="resource-preview__meta">
        <p class="resource-preview__path" :title="resource?.resource_path">
          {{ resource?.resource_path }}
        </p>
        <div class="resource-preview__chips">
          <span class="resource-chip">{{ contentType || resource?.mime_type || t('common.unknown') }}</span>
          <span class="resource-chip">{{ sizeLabel }}</span>
          <span v-if="resource?.creator_id === -1" class="resource-chip">
            {{ t('settings.resources.creatorOperator') }}
          </span>
          <span v-if="sourceOnlyHint" class="resource-chip resource-chip--warn">
            {{ t('settings.resources.sourceOnlyBadge') }}
          </span>
        </div>
      </header>

      <p v-if="isLoading" class="resource-preview__state">{{ t('common.loading') }}</p>

      <p v-else-if="errorMessage" class="resource-preview__state resource-preview__state--error">
        {{ errorMessage }}
      </p>

      <template v-else>
        <div v-if="kind === 'image'" class="resource-preview__canvas">
          <img
            v-if="objectUrl"
            :src="objectUrl"
            :alt="fileName"
            class="resource-preview__image"
            @error="handleImageError"
          />
        </div>

        <div v-else-if="kind === 'pdf'" class="resource-preview__canvas">
          <iframe
            v-if="objectUrl"
            :src="objectUrl"
            :title="fileName"
            class="resource-preview__pdf"
          />
        </div>

        <div v-else-if="kind === 'text'" class="resource-preview__text-wrap">
          <!-- 只做文本插值：SVG / HTML / JS 一律按源码显示，不解析、不执行。 -->
          <pre class="resource-preview__text">{{ textContent }}</pre>
          <p v-if="textTruncated" class="resource-preview__truncated">
            {{ t('settings.resources.textTruncated') }}
          </p>
        </div>

        <p v-else class="resource-preview__state">{{ t('settings.resources.noPreview') }}</p>
      </template>
    </div>

    <template #footer-leading>
      <span class="resource-preview__filename" :title="fileName">{{ fileName }}</span>
    </template>

    <template #footer-trailing>
      <button type="button" class="secondary-button" @click="handleClose">{{ t('common.close') }}</button>
      <button type="button" class="primary-button" @click="downloadResource">
        {{ t('settings.resources.download') }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.resource-preview {
  display: grid;
  gap: 12px;
  min-height: 240px;
}

.resource-preview__meta {
  display: grid;
  gap: 6px;
}

.resource-preview__path {
  margin: 0;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.9rem;
  color: var(--text-strong);
  word-break: break-all;
}

.resource-preview__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.resource-chip {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-default);
  background: var(--surface-subtle, transparent);
  color: var(--muted);
  font-size: 0.76rem;
}

.resource-chip--warn {
  color: var(--state-warning);
  border-color: color-mix(in srgb, var(--state-warning) 40%, var(--border-default) 60%);
}

.resource-preview__state {
  margin: 0;
  padding: 32px 0;
  text-align: center;
  color: var(--muted);
}

.resource-preview__state--error {
  color: var(--state-danger, #ff6b6b);
}

.resource-preview__canvas {
  box-sizing: border-box;
  display: grid;
  place-items: center;
  min-height: 280px;
  max-height: 62vh;
  overflow: hidden;
  border: 1px solid var(--divider);
  border-radius: 12px;
  background: var(--surface-subtle, transparent);
  padding: 8px;
}

.resource-preview__image {
  display: block;
  max-width: 100%;
  max-height: calc(62vh - 18px);
  object-fit: contain;
}

.resource-preview__pdf {
  display: block;
  width: 100%;
  height: min(60vh, calc(62vh - 18px));
  border: 0;
}

.resource-preview__text-wrap {
  display: grid;
  gap: 6px;
}

.resource-preview__text {
  margin: 0;
  max-height: 56vh;
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--divider);
  border-radius: 12px;
  background: var(--surface-code, rgba(0, 0, 0, 0.18));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.82rem;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-primary);
}

.resource-preview__truncated {
  margin: 0;
  color: var(--muted);
  font-size: 0.8rem;
}

.resource-preview__filename {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
  font-size: 0.82rem;
}
</style>
