<script setup lang="ts">
/**
 * 设置面板 ·「资源管理」(#512，对齐 PC `ResourcesSettingsSection.vue` 680 行 +
 * `ResourceUploadDialog.vue` + `ResourcePreviewModal.vue`)。
 *
 * 与 PC **能力一一对齐**：团队切换 / 四维筛选（路径前缀、类型、来源、关键词）/ 分页加载更多 /
 * 多文件上传（路径前缀规则、前端预校验、逐条结果）/ 预览（图片、PDF、文本）/ 删除（二次确认）/
 * 复制资源 ID / 计数（共 N 条 或 已加载 N 条）/ 刷新。
 *
 * 形态按手机屏重排（不搬 PC 的七列表格与弹窗）：
 * - 表格 → 竖排卡片（文件名 + 完整路径 + 说明 + 类型·大小·来源·时间）；
 * - 弹窗 → 页内分区（上传表单、预览区都在同一滚动流里，返回键不会被模态层挡住）；
 * - 拖拽区 → `<input type="file" multiple>`（手机没有拖拽语义，硬留一个「拖拽到此处」只会误导）。
 *
 * 上传与预览的**状态机不再由本文件实现**，而是复用跨端 composable（与 PC 同一份）：
 * - `composables/settings/useResourceUpload.ts`：去重入队、空文件 / 超 50MB 预校验、
 *   逐条顺序上传与失败明细（纯规则取自 `components/settings/resourceUploadRules.ts`）。
 * - `composables/settings/useResourcePreview.ts`：鉴权拉流、回包类型矫正、文本切片、
 *   `ObjectURL` 生命周期、下载（纯规则取自 `components/settings/resourcePreview.ts`）。
 *   文本一律按源码 `<pre>` 展示、永不 innerHTML；PDF 必须由回包 `Content-Type` 自证，
 *   否则降级（同源 blob 进 `<iframe>` 是可执行面）。
 *
 * 与 PC 的**一处有意差异**：PC 筛选是 300ms 防抖（每敲一个字都可能发请求）；手机端改为
 * `change`（输入框失焦 / 回车，下拉选中即触发）+ 显式「刷新」。理由：移动网络下按键级请求
 * 既费流量又让列表在打字过程中反复跳动，而 `change` 的语义足够（用户停止输入才查询）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  deleteResource,
  fetchResourceContent,
  uploadResource,
  type ResourceItem,
} from '../../../../api';
import {
  formatResourceTimestamp as formatTimestamp,
  RESOURCE_MIME_FILTER_DEFS,
  resourceFileNameOf as fileNameOf,
  useResourcesList,
} from '../../../../composables/settings/useResourcesList';
import { loadTeams, preferredTeamId, setPreferredTeamId, teams as teamStoreTeams } from '../../../../teamStore';
import { formatBytes } from '../../../../components/settings/resourcePreview';
import { useResourcePreview } from '../../../../composables/settings/useResourcePreview';
import { useResourceUpload } from '../../../../composables/settings/useResourceUpload';
import SettingsCheckPicker, { type CheckPickerOption } from '../SettingsCheckPicker.vue';
import SettingsSection from '../SettingsSection.vue';

const emit = defineEmits<{
  notify: [message: string, tone?: 'error'];
}>();

const { t } = useI18n();

const MIME_FILTERS = computed(() =>
  RESOURCE_MIME_FILTER_DEFS.map((option) => ({
    value: option.value,
    label: t(option.labelKey),
  })),
);

const teams = teamStoreTeams;
const {
  selectedTeamId,
  agents,
  items,
  hasMore,
  isLoading,
  errorMessage: listError,
  prefixFilter,
  mimeFilter,
  creatorFilter,
  keywordFilter,
  hasFilters,
  totalLabel,
  creatorLabel,
  loadAgents,
  loadResources,
  clearFilters,
} = useResourcesList({
  t: (key, params) => t(key, params ?? {}),
});

const filtersOpen = ref(false);
const pendingDeleteId = ref<number | null>(null);

// ── 上传（多文件，逐条结果）：状态机来自跨端 `useResourceUpload`，与 PC `ResourceUploadDialog` 同一份 ──
const {
  files: uploadFiles,
  resourcePath: uploadPath,
  description: uploadDescription,
  isUploading: uploadBusy,
  currentIndex: uploadCurrent,
  total: uploadTotal,
  successCount: uploadSuccess,
  failures: uploadFailures,
  maxSizeLabel,
  issues: uploadIssues,
  blockingIssue: uploadBlockingIssue,
  canUpload: canUploadFiles,
  issueMessage,
  addFiles: addUploadFiles,
  removeFile: removeUploadFile,
  reset: resetUploadForm,
  startUpload,
} = useResourceUpload({
  teamId: () => selectedTeamId.value,
  // 显式传本侧的请求引用，保持既有单测 `vi.mock('../../api')` 继续生效。
  upload: uploadResource,
  t: (key, params) => t(key, params ?? {}),
  onUploaded: () => loadResources(),
});

const uploadOpen = ref(false);
/** 模板沿用既有命名，语义来自 `useResourceUpload.canUpload`。 */
const canUpload = canUploadFiles;

// ── 预览：控制器来自跨端 `useResourcePreview`，与 PC `ResourcePreviewModal` 同一份 ──
const {
  target: previewTarget,
  kind: previewKind,
  contentType: previewContentType,
  serverFileName: previewServerFileName,
  textContent: previewText,
  textTruncated: previewTextTruncated,
  objectUrl: previewObjectUrl,
  isLoading: previewLoading,
  errorMessage: previewError,
  failedFetch: previewFailedFetch,
  fileName: previewFileName,
  sourceOnlyHint: previewSourceOnly,
  open: openPreviewContent,
  close: closePreview,
  download: downloadViaBlob,
  handleImageError,
  releaseObjectUrl: releasePreviewObjectUrl,
} = useResourcePreview({
  t: (key, params) => t(key, params ?? {}),
  fetchContent: fetchResourceContent,
  // 手机端原本就没有「拉流失败再弹 toast」这一层（只有内容区红字），
  // 这里按来源区分，保持提示条数与改前一致。
  dedupeFailureNotice: false,
  notifyFailure: (phase, reason) => {
    if (phase === 'preview-fetch') {
      return;
    }
    emit('notify', phase === 'image' ? t('settings.resources.previewErrorTitle') : reason, 'error');
  },
});

const teamSelectValue = computed(() => (selectedTeamId.value === null ? '' : String(selectedTeamId.value)));

const teamPickerOptions = computed<CheckPickerOption[]>(() => (
  teams.value.map((team) => ({
    value: String(team.id),
    label: team.name,
    dataTest: `team-option-${team.id}`,
  }))
));

const mimePickerOptions = computed<CheckPickerOption[]>(() => (
  MIME_FILTERS.value.map((option) => ({
    value: option.value,
    label: option.label,
    dataTest: `mime-option-${option.value || 'all'}`,
  }))
));

const creatorPickerOptions = computed<CheckPickerOption[]>(() => [
  { value: '', label: t('settings.resources.creatorAll'), dataTest: 'creator-option-all' },
  { value: '-1', label: t('settings.resources.creatorOperator'), dataTest: 'creator-option--1' },
  ...agents.value.map((agent) => ({
    value: String(agent.id),
    label: agent.name,
    dataTest: `creator-option-${agent.id}`,
  })),
]);

function reasonOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '';
}

async function selectTeam(value: string): Promise<void> {
  const next = value === '' ? null : Number(value);
  if (next === selectedTeamId.value) {
    return;
  }
  selectedTeamId.value = next;
  setPreferredTeamId(next);
  closePreview();
  pendingDeleteId.value = null;
  if (next !== null) {
    await loadAgents(next);
  }
  await loadResources();
}

// ── 预览 ──

/**
 * 同一张卡片重复点：不重复拉流（否则前一个 ObjectURL 会被顶掉、图片闪一下）。
 * 这条幂等约定属于手机端的点按交互，控制器本体不做。
 */
async function openPreview(resource: ResourceItem): Promise<void> {
  if (previewTarget.value?.id === resource.id && resource.team_id === selectedTeamId.value) {
    return;
  }
  await openPreviewContent(resource, selectedTeamId.value);
}

/**
 * 下载走同一个鉴权 blob 通道（`requestBlob` 已带 token），`<a download>` 只指向 `blob:`，
 * 绝不指向后端地址——直连会把 token 拼进 URL。实现与 PC 同一份（`useResourcePreview`）。
 */
async function downloadResource(resource: ResourceItem | null): Promise<void> {
  if (!resource) {
    return;
  }
  await downloadViaBlob();
}

async function copyResourceId(resource: ResourceItem): Promise<void> {
  try {
    await navigator.clipboard.writeText(String(resource.id));
    emit('notify', t('settings.resources.copyIdSuccess', { id: resource.id }));
  } catch (error) {
    console.error('[mobile][settings] copy resource id failed', error);
    emit('notify', t('settings.resources.copyIdFailed'), 'error');
  }
}

// ── 删除 ──

async function confirmDelete(): Promise<void> {
  const targetId = pendingDeleteId.value;
  const teamId = selectedTeamId.value;
  pendingDeleteId.value = null;
  if (targetId === null || teamId === null) {
    return;
  }
  try {
    await deleteResource(teamId, targetId);
    emit('notify', t('settings.resources.deleteSuccess'));
    if (previewTarget.value?.id === targetId) {
      closePreview();
    }
    await loadResources();
  } catch (error) {
    console.error('[mobile][settings] delete resource failed', error);
    emit('notify', t('settings.feedback.actionFailed', { reason: reasonOf(error) || t('settings.resources.loadFailed') }), 'error');
  }
}

// ── 上传 ──

/** 手机端只有 `<input type="file">`（没有拖拽语义），入队规则在 `useResourceUpload` 里。 */
function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  addUploadFiles(Array.from(input.files ?? []));
  // 清空 value，否则再选同一个文件不触发 change（PC 同）
  input.value = '';
}

/**
 * 提交上传：逐条上传与失败明细由 `useResourceUpload` 完成，这里只做手机端的结果处理
 * ——成功时弹一条汇总（列表刷新由 `onUploaded` 回调触发），全成功则收起表单。
 */
async function submitUpload(): Promise<void> {
  const summary = await startUpload();
  if (!summary) {
    return;
  }
  if (summary.success > 0) {
    emit('notify', t('settings.resources.uploadSummary', {
      success: summary.success,
      failed: summary.failed,
    }));
  }
  if (summary.failed === 0) {
    resetUploadForm();
    uploadOpen.value = false;
  }
}

onMounted(async () => {
  try {
    await loadTeams();
  } catch (error) {
    console.error('[mobile][settings] load teams for resources failed', error);
  }
  const preferred = preferredTeamId.value;
  const initial = (preferred !== null && teams.value.some((team) => team.id === preferred))
    ? preferred
    : teams.value[0]?.id ?? null;
  selectedTeamId.value = initial;
  if (initial !== null) {
    await loadAgents(initial);
  }
  await loadResources();
});

onBeforeUnmount(() => {
  releasePreviewObjectUrl();
});

const picker = ref<'team' | 'mime' | 'creator' | null>(null);

function handleBack(): boolean {
  if (previewTarget.value) {
    closePreview();
    return true;
  }
  if (picker.value) {
    picker.value = null;
    return true;
  }
  if (uploadOpen.value && !uploadBusy.value) {
    uploadOpen.value = false;
    return true;
  }
  return false;
}

defineExpose({ handleBack });

const selectedTeamName = computed(() => {
  const found = teams.value.find((team) => String(team.id) === teamSelectValue.value);
  return found?.name || t('settings.teams.noTeams');
});

const selectedMimeLabel = computed(
  () => MIME_FILTERS.value.find((option) => option.value === mimeFilter.value)?.label || mimeFilter.value,
);

const selectedCreatorLabel = computed(() => {
  if (!creatorFilter.value) {
    return t('settings.resources.creatorAll');
  }
  if (creatorFilter.value === '-1') {
    return t('settings.resources.creatorOperator');
  }
  const found = agents.value.find((a) => String(a.id) === creatorFilter.value);
  return found?.name || creatorFilter.value;
});
</script>

<template>
  <!-- iOS 二级选择页：团队 / 类型 / 创建者 -->
  <SettingsCheckPicker
    v-if="picker === 'team'"
    :title="t('settings.resources.teamLabel')"
    :options="teamPickerOptions"
    :model-value="teamSelectValue"
    row-class="mx-res-pick-row"
    @select="selectTeam($event); picker = null"
    @cancel="picker = null"
  />

  <SettingsCheckPicker
    v-else-if="picker === 'mime'"
    :title="t('settings.resources.filterMime')"
    :options="mimePickerOptions"
    :model-value="mimeFilter"
    row-class="mx-res-pick-row"
    @select="mimeFilter = $event; picker = null; loadResources()"
    @cancel="picker = null"
  />

  <SettingsCheckPicker
    v-else-if="picker === 'creator'"
    :title="t('settings.resources.filterCreator')"
    :options="creatorPickerOptions"
    :model-value="creatorFilter"
    row-class="mx-res-pick-row"
    @select="creatorFilter = $event; picker = null; loadResources()"
    @cancel="picker = null"
  />

  <div v-else class="mx-stack">
    <SettingsSection :title="t('settings.resources.title')">
      <div class="mx-panel-block">
        <button type="button" class="mx-kv-row mx-kv-row--link" data-test="team-select" @click="picker = 'team'">
          <span class="mx-kv-row__label">{{ t('settings.resources.teamLabel') }}</span>
          <span class="mx-kv-row__right">
            <span class="mx-kv-row__value">{{ selectedTeamName }}</span>
            <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>

        <div class="mx-kv-row">
          <span class="mx-kv-row__label" data-test="total-label">{{ totalLabel }}</span>
          <div class="mx-res-inline-actions">
            <button type="button" class="mx-res-link" data-test="toggle-filters" @click="filtersOpen = !filtersOpen">
              {{ filtersOpen ? t('common.collapse') : t('common.filter') }}
            </button>
            <button v-if="hasFilters" type="button" class="mx-res-link" data-test="clear-filters" @click="clearFilters()">
              {{ t('settings.resources.clearFilters') }}
            </button>
            <button type="button" class="mx-res-link" data-test="refresh" :disabled="isLoading" @click="loadResources()">
              {{ t('common.refresh') }}
            </button>
          </div>
        </div>

        <!-- 筛选：四个维度与 PC 同（路径前缀 / 类型 / 来源 / 关键词） -->
        <template v-if="filtersOpen">
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.resources.filterPrefix') }}</span>
            <input
              v-model="prefixFilter"
              class="mx-kv-row__input"
              data-test="filter-prefix"
              type="text"
              :placeholder="t('settings.resources.filterPrefixPlaceholder')"
              @change="loadResources()"
            />
          </label>
          <button type="button" class="mx-kv-row mx-kv-row--link" data-test="filter-mime" @click="picker = 'mime'">
            <span class="mx-kv-row__label">{{ t('settings.resources.filterMime') }}</span>
            <span class="mx-kv-row__right">
              <span class="mx-kv-row__value">{{ selectedMimeLabel }}</span>
              <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
            </span>
          </button>
          <button type="button" class="mx-kv-row mx-kv-row--link" data-test="filter-creator" @click="picker = 'creator'">
            <span class="mx-kv-row__label">{{ t('settings.resources.filterCreator') }}</span>
            <span class="mx-kv-row__right">
              <span class="mx-kv-row__value">{{ selectedCreatorLabel }}</span>
              <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
            </span>
          </button>
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.resources.filterKeyword') }}</span>
            <input
              v-model="keywordFilter"
              class="mx-kv-row__input"
              data-test="filter-keyword"
              type="search"
              :placeholder="t('settings.resources.filterKeywordPlaceholder')"
              @change="loadResources()"
            />
          </label>
        </template>

        <!-- 列表 -->
        <p v-if="isLoading && !items.length" class="mx-empty" data-test="list-loading">{{ t('common.loading') }}</p>

        <template v-else-if="listError">
          <p class="mx-inline-error" data-test="list-error">{{ listError }}</p>
          <button type="button" class="mx-cell-action mx-cell-action--primary" data-test="list-retry" @click="loadResources()">
            {{ t('settings.feedback.retry') }}
          </button>
        </template>

        <p v-else-if="!items.length" class="mx-empty" data-test="list-empty">{{ t('settings.resources.empty') }}</p>

        <template v-else>
          <div
            v-for="item in items"
            :key="item.id"
            class="mx-panel-line mx-panel-line--stack"
            :data-test="`resource-${item.id}`"
          >
            <div class="mx-panel-line__text">
              <span class="mx-panel-line__label">{{ fileNameOf(item.resource_path) }}</span>
              <span class="mx-panel-line__note">{{ item.resource_path }}</span>
              <span v-if="item.description" class="mx-panel-line__note">{{ item.description }}</span>
              <span class="mx-panel-line__note">
                {{ item.mime_type || '-' }} · {{ formatBytes(item.size_bytes) }} ·
                {{ creatorLabel(item.creator_id) }} · {{ formatTimestamp(item.created_at) }}
              </span>
            </div>
            <div class="mx-res-inline-actions">
              <button
                type="button"
                class="mx-chip"
                :data-test="`copy-id-${item.id}`"
                :title="t('settings.resources.copyId')"
                @click="copyResourceId(item)"
              >
                #{{ item.id }}
              </button>
              <button type="button" class="mx-res-link" :data-test="`preview-${item.id}`" @click="openPreview(item)">
                {{ t('settings.resources.preview') }}
              </button>
              <template v-if="pendingDeleteId === item.id">
                <button type="button" class="mx-inline-link--danger" :data-test="`delete-confirm-${item.id}`" @click="confirmDelete()">
                  {{ t('common.delete') }}
                </button>
                <button type="button" class="mx-res-link" :data-test="`delete-cancel-${item.id}`" @click="pendingDeleteId = null">
                  {{ t('common.cancel') }}
                </button>
              </template>
              <button v-else type="button" class="mx-inline-link--danger" :data-test="`delete-${item.id}`" @click="pendingDeleteId = item.id">
                {{ t('common.delete') }}
              </button>
            </div>
            <p v-if="pendingDeleteId === item.id" class="mx-inline-error" :data-test="`delete-hint-${item.id}`">
              {{ t('settings.resources.deleteMessage', { path: fileNameOf(item.resource_path) }) }}
            </p>
          </div>

          <button
            v-if="hasMore"
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            data-test="load-more"
            :disabled="isLoading"
            @click="loadResources({ append: true })"
          >
            {{ isLoading ? t('common.loading') : t('settings.resources.loadMore') }}
          </button>
        </template>
      </div>
    </SettingsSection>

    <!-- 上传 -->
    <SettingsSection :title="t('settings.resources.uploadTitle')">
      <div class="mx-panel-block">
        <button type="button" class="mx-text-action-row" data-test="toggle-upload" @click="uploadOpen = !uploadOpen">
          {{ uploadOpen ? t('common.collapse') : t('settings.resources.upload') }}
        </button>

        <template v-if="uploadOpen">
          <div class="mx-kv-row">
            <label class="mx-file-picker">
              <input
                class="mx-file-input"
                data-test="upload-file"
                type="file"
                multiple
                :disabled="uploadBusy"
                @change="onFileChange"
              />
              <span class="mx-res-link">{{ t('settings.resources.chooseFile') }}</span>
            </label>
            <span class="mx-field__hint">{{ t('settings.resources.uploadDropHint', { max: maxSizeLabel }) }}</span>
          </div>

          <div v-for="(file, index) in uploadFiles" :key="`${file.name}:${file.size}`" class="mx-panel-line">
            <div class="mx-panel-line__text">
              <span class="mx-panel-line__label">{{ file.name }}</span>
              <span class="mx-panel-line__note">{{ formatBytes(file.size) }}</span>
            </div>
            <button
              type="button"
              class="mx-chip"
              :data-test="`remove-file-${index}`"
              :disabled="uploadBusy"
              @click="removeUploadFile(index)"
            >
              {{ t('common.remove') }}
            </button>
          </div>

          <p v-if="uploadBlockingIssue" class="mx-inline-error" data-test="upload-blocking">{{ issueMessage(uploadBlockingIssue) }}</p>

          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.resources.uploadPathLabel') }}</span>
            <input
              v-model="uploadPath"
              class="mx-kv-row__input"
              data-test="upload-path"
              type="text"
              :placeholder="t('settings.resources.uploadPathPlaceholder')"
            />
          </label>
          <p class="mx-panel-note">{{ t('settings.resources.uploadPathHelp') }}</p>

          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.resources.uploadDescriptionLabel') }}</span>
            <input
              v-model="uploadDescription"
              class="mx-kv-row__input"
              data-test="upload-description"
              type="text"
              :placeholder="t('settings.resources.uploadDescriptionPlaceholder')"
            />
          </label>

          <p v-if="uploadBusy" class="mx-panel-line__note mx-upload-progress" data-test="upload-progress">
            {{ t('settings.resources.uploading', { current: uploadCurrent, total: uploadTotal }) }}
          </p>

          <p
            v-if="!uploadBusy && (uploadSuccess || uploadFailures.length)"
            class="mx-panel-line__note mx-upload-progress"
            data-test="upload-summary"
          >
            {{ t('settings.resources.uploadSummary', { success: uploadSuccess, failed: uploadFailures.length }) }}
          </p>

          <p
            v-for="failure in uploadFailures"
            :key="`${failure.fileName}:${failure.message}`"
            class="mx-inline-error"
            data-test="upload-failure"
          >
            {{ failure.fileName }}：{{ failure.message }}
          </p>

          <button
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            data-test="upload-submit"
            :disabled="!canUpload"
            @click="submitUpload()"
          >
            {{ uploadBusy ? t('settings.resources.uploadingShort') : t('settings.resources.upload') }}
          </button>
          <button type="button" class="mx-cell-action" :disabled="uploadBusy" @click="uploadOpen = false">
            {{ t('common.cancel') }}
          </button>
        </template>
      </div>
    </SettingsSection>

    <!-- 预览（底部弹出层） -->
    <div v-if="previewTarget" class="mx-preview-overlay" @click.self="closePreview()">
      <div class="mx-preview-sheet" data-test="preview-panel" role="dialog" aria-modal="true">
        <div class="mx-preview-sheet__header">
          <div class="mx-panel-line__text">
            <span class="mx-panel-line__label">{{ fileNameOf(previewTarget.resource_path) }}</span>
            <span class="mx-panel-line__note">{{ previewTarget.resource_path }}</span>
          </div>
          <button type="button" class="mx-res-link" data-test="preview-close" @click="closePreview()">
            {{ t('common.close') }}
          </button>
        </div>

        <div class="mx-preview-sheet__body">
          <div class="mx-chip-row mx-resource-chips">
            <span class="mx-chip" data-test="preview-mime">{{ previewContentType || previewTarget.mime_type || '-' }}</span>
            <span class="mx-chip">{{ formatBytes(previewTarget.size_bytes) }}</span>
            <span v-if="previewTarget.creator_id === -1" class="mx-chip">{{ t('settings.resources.creatorOperator') }}</span>
            <span v-if="previewSourceOnly" class="mx-chip" data-test="preview-source-only">
              {{ t('settings.resources.sourceOnlyBadge') }}
            </span>
          </div>

          <p v-if="previewLoading" class="mx-empty" data-test="preview-loading">{{ t('common.loading') }}</p>

          <template v-else-if="previewError && previewFailedFetch">
            <p class="mx-inline-error" data-test="preview-error">{{ previewError }}</p>
          </template>

          <template v-else>
            <div v-if="previewKind === 'image'" class="mx-preview-canvas">
              <img
                v-if="previewObjectUrl"
                class="mx-preview-image"
                :src="previewObjectUrl"
                :alt="previewFileName"
                data-test="preview-image"
                @error="handleImageError"
              />
              <p v-if="previewError" class="mx-inline-error" data-test="preview-image-error">{{ previewError }}</p>
            </div>

            <div v-else-if="previewKind === 'pdf'" class="mx-preview-canvas">
              <iframe
                v-if="previewObjectUrl"
                class="mx-preview-pdf"
                :src="previewObjectUrl"
                :title="previewFileName"
                data-test="preview-pdf"
              />
            </div>

            <div v-else-if="previewKind === 'text'" class="mx-preview-text-wrap">
              <pre class="mx-pre" data-test="preview-text">{{ previewText }}</pre>
              <p v-if="previewTextTruncated" class="mx-panel-line__note" data-test="preview-truncated">
                {{ t('settings.resources.textTruncated') }}
              </p>
            </div>

            <p v-else class="mx-empty" data-test="preview-none">{{ t('settings.resources.noPreview') }}</p>
          </template>
        </div>

        <button type="button" class="mx-cell-action mx-cell-action--primary" data-test="preview-download" @click="downloadResource(previewTarget)">
          {{ t('settings.resources.download') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mx-stack {
  display: flex;
  flex-direction: column;
}

.mx-res-pick-row {
  padding-right: 14px;
}

.mx-res-inline-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
}

.mx-res-link {
  border: 0;
  background: transparent;
  color: var(--state-info);
  font-family: inherit;
  font-size: 0.86rem;
  font-weight: 500;
  padding: 2px 0;
  cursor: pointer;
}

.mx-res-link:disabled {
  opacity: 0.45;
  cursor: default;
}

/* 字段下的一句说明（路径前缀规则等），字号跟行内注释一致 */
.mx-field__hint {
  color: var(--text-tertiary);
  font-size: 0.76rem;
  line-height: 1.5;
}

/* 卡片里嵌 chip 行时不需要再画一条分割线（外层 `mx-panel-actions` 已经有了） */
.mx-resource-chips {
  padding: 0;
  border-top: 0;
}

/* 视觉隐藏但仍可点：点 label 会转发到 input */
.mx-file-picker {
  display: block;
  cursor: pointer;
}

/* span 是行内元素，`mx-btn` 的 width:100% 对它不生效，必须显式撑成块 */
.mx-file-picker .mx-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
}

.mx-file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  opacity: 0;
  overflow: hidden;
}

.mx-upload-progress {
  padding: 0 14px 6px;
}

.mx-preview-canvas {
  padding: 12px 14px;
  border-top: 1px solid var(--border-subtle);
}

.mx-preview-image {
  display: block;
  max-width: 100%;
  border-radius: 12px;
}

.mx-preview-pdf {
  display: block;
  width: 100%;
  height: 60vh;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  background: var(--surface-panel-muted);
}

.mx-preview-text-wrap {
  padding: 12px 14px;
  border-top: 1px solid var(--border-subtle);
}

.mx-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface-panel-muted);
  color: var(--text-primary);
  font-size: 0.76rem;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow: auto;
}

.mx-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  /* 横屏左右安全区：加在覆盖层上——背景（含蒙版）照旧铺满到屏幕边缘，
     面板作为 flex 子元素被内缩进安全区。无刘海设备为 0px，与其他场景一致。 */
  padding-left: var(--mx-safe-left);
  padding-right: var(--mx-safe-right);
  background: rgba(5, 10, 18, 0.65);
  backdrop-filter: blur(4px);
}

.mx-preview-sheet {
  display: flex;
  flex-direction: column;
  max-height: 85vh;
  background: var(--surface-panel);
  border-top: 1px solid var(--border-subtle);
  border-radius: 18px 18px 0 0;
  padding-bottom: max(10px, env(safe-area-inset-bottom, 0px));
  overflow: hidden;
}

.mx-preview-sheet__header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.mx-preview-sheet__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
</style>
