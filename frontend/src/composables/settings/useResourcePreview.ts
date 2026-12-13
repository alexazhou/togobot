/**
 * 资源预览的跨端无头控制器（PC `ResourcePreviewModal.vue` ↔ 手机 `ResourcesPanel.vue` 共用）。
 *
 * 收拢：鉴权 blob 拉取、初判 → 回包类型矫正、文本切片（512 KiB）、`ObjectURL` 的
 * 创建与释放、下载（`<a download>` 只指向 `blob:`）、图片渲染失败与下载失败的提示编排。
 * 纯分派规则仍在 `components/settings/resourcePreview.ts`（`resolvePreviewKind` /
 * `resolveEffectiveKind` / `isSourceOnlyKind` / `formatBytes`），本模块不重写一份。
 *
 * **不含**：模态框 / 键盘 Esc / 抽屉动画（PC 有、手机没有），以及提示长什么样——
 * 提示通过注入的 `notifyFailure` 交给两端各自的通道：
 * - PC：`showGlobalRequestError({ title, path, detail })`（#448 的全局错误层）；
 * - 手机：面板 `emit('notify', message, 'error')`。
 * `dedupeFailureNotice` 保留 PC #448 的去重语义（同一次尝试里「阶段 + 原因」相同只提示一次），
 * 手机端本来没有去重，默认关闭，避免改变它现有的提示条数。
 */

import { computed, onBeforeUnmount, ref } from 'vue';
import type { ResourceItem } from '../../api/resources';
import { fetchResourceContent } from '../../api/resources';
import {
  formatBytes,
  isSourceOnlyKind,
  resolveEffectiveKind,
  resolvePreviewKind,
  type ResourcePreviewKind,
} from '../../components/settings/resourcePreview';

/** 文本预览上限：超过只读前 512 KiB，避免一次把几十 MB 文本灌进 DOM 卡死主线程。 */
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

/**
 * 失败来源：
 * - `preview-fetch`：拉流失败（PC 弹全局提示；手机端只留内容区红字，**不弹** toast）；
 * - `image`：`<img>` 渲染失败（两端都提示 `previewErrorTitle`）；
 * - `download`：下载失败（两端都提示具体原因）。
 * 区分来源是为了让两端原有的提示条数完全不变——手机端拉流失败本来就不弹 toast。
 */
export type PreviewFailurePhase = 'preview-fetch' | 'image' | 'download';

export type FetchResourceContent = typeof fetchResourceContent;

export interface UseResourcePreviewOptions {
  /** 翻译函数（`t(key, params)`）。 */
  t: (key: string, params?: Record<string, unknown>) => string;
  /**
   * 拉流实现。默认用 `api/resources.fetchResourceContent`；两端组件显式传入自己那一侧的引用，
   * 让既有单测的 mock 通道（PC mock `api/resources`、手机 mock `api` 索引）原样生效。
   */
  fetchContent?: FetchResourceContent;
  /**
   * 失败提示通道。`reason` 已保证非空（拿不到原因时退回既有可操作文案）。
   * 默认对同一「阶段 + 原因」去重一次（PC #448）；设 `dedupeFailureNotice: false` 可关闭。
   */
  notifyFailure?: (phase: PreviewFailurePhase, reason: string, resource: ResourceItem | null) => void;
  dedupeFailureNotice?: boolean;
  /** 兜底文案 key：内容请求失败 / 下载失败。 */
  failureMessageKeys?: { preview: string; download: string };
}

export function useResourcePreview(options: UseResourcePreviewOptions) {
  const dedupe = options.dedupeFailureNotice ?? true;
  const fetchContent: FetchResourceContent = options.fetchContent ?? fetchResourceContent;
  const failureKeys = options.failureMessageKeys ?? {
    preview: 'settings.resources.previewFailed',
    download: 'settings.resources.downloadFailed',
  };

  /** 当前预览目标。`null` = 未展开预览。 */
  const target = ref<ResourceItem | null>(null);
  /** 预览所属团队（拉流时用；与列表作用域解耦，切换团队后不会串流）。 */
  const teamId = ref<number | null>(null);
  const kind = ref<ResourcePreviewKind>('download');
  const contentType = ref('');
  const serverFileName = ref('');
  const textContent = ref('');
  const textTruncated = ref(false);
  const objectUrl = ref('');
  const loadedSize = ref(0);
  const isLoading = ref(false);
  const errorMessage = ref('');
  /** 失败是否来自「拉流」这一步（手机端据此显示重试入口）；`<img>` 渲染失败不算。 */
  const failedFetch = ref(false);
  const notifiedFailureKey = ref('');

  /** 所有 `ObjectURL` 的唯一出口：创建时登记，释放后置空，便于「关闭必释放」自证。 */
  function releaseObjectUrl(): void {
    if (objectUrl.value) {
      URL.revokeObjectURL(objectUrl.value);
      objectUrl.value = '';
    }
  }

  const fileName = computed(() => {
    const fallback = (target.value?.resource_path ?? '').split('/').pop() ?? '';
    return serverFileName.value || fallback;
  });

  const sourceOnlyHint = computed(() => {
    const resource = target.value;
    if (!resource) {
      return false;
    }
    return isSourceOnlyKind(contentType.value || resource.mime_type, resource.resource_path);
  });

  const sizeLabel = computed(() => formatBytes(loadedSize.value || target.value?.size_bytes || 0));

  function failureReason(error: unknown, fallbackKey: string): string {
    const message = error instanceof Error ? error.message.trim() : '';
    return message || options.t(fallbackKey);
  }

  function notifyFailure(phase: PreviewFailurePhase, reason: string): void {
    if (!options.notifyFailure) {
      return;
    }
    if (dedupe) {
      // 去重键沿用 #448 的两档口径：拉流失败与图片渲染失败同属「preview」一档。
      const bucket = phase === 'download' ? 'download' : 'preview';
      const key = `${bucket}:${reason}`;
      if (notifiedFailureKey.value === key) {
        return;
      }
      notifiedFailureKey.value = key;
    }
    options.notifyFailure(phase, reason, target.value);
  }

  function reset(): void {
    releaseObjectUrl();
    contentType.value = '';
    serverFileName.value = '';
    textContent.value = '';
    textTruncated.value = false;
    loadedSize.value = 0;
    isLoading.value = false;
    errorMessage.value = '';
    failedFetch.value = false;
    notifiedFailureKey.value = '';
  }

  function close(): void {
    reset();
    target.value = null;
    teamId.value = null;
  }

  /**
   * 打开预览并拉流。
   *
   * `download` 类型不预拉内容：用户点「下载」时才取流，避免白拉一次几十 MB（两端同）。
   * 返回是否真的发起/完成了拉流，便于调用方做「同一条目重复点不重复拉」的判断。
   */
  async function open(resource: ResourceItem, scopeTeamId: number | null): Promise<void> {
    if (scopeTeamId === null) {
      return;
    }

    reset();
    target.value = resource;
    teamId.value = scopeTeamId;

    kind.value = resolvePreviewKind(resource.mime_type, resource.resource_path);
    if (kind.value === 'download') {
      return;
    }

    isLoading.value = true;
    try {
      // suppressGlobalError：失败提示由本模块编排（带资源路径与「预览」语境），
      // 不让 api 层再弹一条泛化的「请求失败」——同一次失败只弹一条（#448）。
      const content = await fetchContent(scopeTeamId, resource.id, { suppressGlobalError: true });
      contentType.value = content.contentType || resource.mime_type;
      serverFileName.value = content.fileName;
      loadedSize.value = content.blob.size;

      // 初判只依赖元数据，回包类型才是 blob 的真实类型：pdf 必须由回包自证
      // （`<iframe>` + 同源 blob = 可执行面，详见 resolveEffectiveKind 注释）。
      kind.value = resolveEffectiveKind(kind.value, content.contentType);

      if (kind.value === 'text') {
        const slice = content.blob.size > MAX_TEXT_PREVIEW_BYTES
          ? content.blob.slice(0, MAX_TEXT_PREVIEW_BYTES)
          : content.blob;
        textContent.value = await slice.text();
        textTruncated.value = content.blob.size > MAX_TEXT_PREVIEW_BYTES;
        return;
      }

      objectUrl.value = URL.createObjectURL(content.blob);
    } catch (error) {
      const reason = failureReason(error, failureKeys.preview);
      errorMessage.value = reason;
      failedFetch.value = true;
      notifyFailure('preview-fetch', reason);
    } finally {
      isLoading.value = false;
    }
  }

  /** 下载走同一个鉴权 blob 通道；`<a>` 只指向 `blob:` URL（token 已由 requestBlob 应用）。 */
  async function download(): Promise<void> {
    const resource = target.value;
    const scopeTeamId = teamId.value;
    if (!resource || scopeTeamId === null) {
      return;
    }

    try {
      const content = await fetchContent(scopeTeamId, resource.id, { suppressGlobalError: true });
      const url = URL.createObjectURL(content.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = content.fileName || fileName.value;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // 桌面壳是 WebKit：下载交接是异步的，同步 revoke 有把下载取消掉的风险（Chromium 上无感）。
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      const reason = failureReason(error, failureKeys.download);
      errorMessage.value = reason;
      // 下载走的也是同一条鉴权取流通道，失败同样置 `failedFetch`：
      // 这样两端的内容区在「下载失败」时呈现一致（PC 原本就靠 `errorMessage` 显示原因，
      // 手机端模板以 `previewError && previewFailedFetch` 决定是否用错误块替换内容）。
      failedFetch.value = true;
      notifyFailure('download', reason);
    }
  }

  /** `<img>` 渲染失败（#448 主症路径）：fetch 已成功，只有这里能补一次提示。 */
  function handleImageError(): void {
    const reason = options.t(failureKeys.preview);
    errorMessage.value = reason;
    notifyFailure('image', reason);
  }

  onBeforeUnmount(releaseObjectUrl);

  return {
    target,
    teamId,
    kind,
    contentType,
    serverFileName,
    textContent,
    textTruncated,
    objectUrl,
    loadedSize,
    isLoading,
    errorMessage,
    failedFetch,
    fileName,
    sourceOnlyHint,
    sizeLabel,
    open,
    close,
    reset,
    download,
    handleImageError,
    releaseObjectUrl,
  };
}
