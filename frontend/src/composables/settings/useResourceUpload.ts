/**
 * 资源上传的跨端无头状态机（PC `ResourceUploadDialog.vue` ↔ 手机 `ResourcesPanel.vue` 共用）。
 *
 * 收拢的是两端逐字重复的那一套：文件去重入队、空文件 / 超限预校验、逐条顺序上传、
 * 失败明细收集、进度与结果计数、上传完成后的重置时机。纯规则仍在
 * `components/settings/resourceUploadRules.ts`（`validateSelectedFiles` / `buildResourcePath`），
 * 本模块只负责状态与请求编排，**不含任何 DOM / 拖拽 / 弹窗 / Toast 逻辑**——
 * 那部分两端形态本来就不同：PC 有拖拽区与模态框，手机是页内 `<input type="file">` 与面板通知。
 *
 * 两端差异全部通过注入解决，不在本模块里分支：
 * - `teamId`：两端各自的作用域来源（PC props，手机 `useResourcesList.selectedTeamId`）；
 * - `t`：与既有 `useResourcesList` 一致，由调用方注入翻译函数；
 * - `onUploaded`：PC 用它刷新父级列表，手机用它 `loadResources()` 并弹汇总通知。
 */

import { computed, ref } from 'vue';
import { uploadResource } from '../../api/resources';
import {
  buildResourcePath,
  MAX_RESOURCE_SIZE_MB,
  validateSelectedFiles,
  type FileValidationIssue,
} from '../../components/settings/resourceUploadRules';

export interface UploadFailure {
  fileName: string;
  message: string;
}

export interface UploadSummary {
  success: number;
  failed: number;
}

export type UploadRequest = (
  teamId: number,
  payload: { file: File; resourcePath: string; description: string },
) => Promise<unknown>;

export interface UseResourceUploadOptions {
  /** 当前作用域团队；`null` 时禁止上传（两端同语义）。 */
  teamId: () => number | null;
  /**
   * 上传请求实现。默认用 `api/resources.uploadResource`；**两端组件会显式传入自己那一侧的引用**
   * ——组件与单测的 mock 通道（PC mock `api/resources`、手机 mock `api` 索引）各自保持不变，
   * 不必为了这次抽取去改既有用例的 mock 目标。
   */
  upload?: UploadRequest;
  /** 翻译函数（`t(key, params)`）。 */
  t: (key: string, params?: Record<string, unknown>) => string;
  /** 整轮上传结束后，若有成功条目则回调一次（用于刷新列表；不是每条成功各调一次）。 */
  onUploaded?: () => void | Promise<void>;
}

export function useResourceUpload(options: UseResourceUploadOptions) {
  const files = ref<File[]>([]);
  const resourcePath = ref('');
  const description = ref('');
  const isUploading = ref(false);
  /** 当前正在上传第几条（1-based，0 表示未开始）。 */
  const currentIndex = ref(0);
  /** 本轮可上传条数（排除空文件）。 */
  const total = ref(0);
  const successCount = ref(0);
  const failures = ref<UploadFailure[]>([]);

  const maxSizeLabel = `${MAX_RESOURCE_SIZE_MB} MB`;

  const issues = computed(() => validateSelectedFiles(files.value));
  /** 只有「超限」会阻断整轮上传；空文件不阻断，但要出现在失败明细里。 */
  const blockingIssue = computed<FileValidationIssue | null>(
    () => issues.value.find((issue) => issue.code === 'too-large') ?? null,
  );

  const canUpload = computed(() => Boolean(
    options.teamId() !== null
    && files.value.length > 0
    && !isUploading.value
    && !blockingIssue.value,
  ));

  function issueMessage(issue: FileValidationIssue): string {
    return issue.code === 'empty'
      ? options.t('settings.resources.uploadEmptyFile', { name: issue.fileName })
      : options.t('settings.resources.uploadTooLarge', {
        name: issue.fileName,
        detail: issue.detail,
        max: maxSizeLabel,
      });
  }

  /**
   * 入队（同 `name:size` 视为同一文件，重复选不叠加）。
   * 返回实际新增条数，供调用方决定是否清空 `<input>` 等视图动作。
   */
  function addFiles(incoming: File[]): number {
    const existing = new Set(files.value.map((file) => `${file.name}:${file.size}`));
    let added = 0;
    for (const file of incoming) {
      const key = `${file.name}:${file.size}`;
      if (existing.has(key)) {
        continue;
      }
      files.value.push(file);
      existing.add(key);
      added += 1;
    }
    return added;
  }

  function removeFile(index: number): void {
    files.value.splice(index, 1);
  }

  function reset(): void {
    files.value = [];
    resourcePath.value = '';
    description.value = '';
    isUploading.value = false;
    currentIndex.value = 0;
    total.value = 0;
    successCount.value = 0;
    failures.value = [];
  }

  /**
   * 顺序上传。
   *
   * 语义（两端原有行为，逐条保留）：
   * - 空文件不提交但进失败明细（否则用户以为被漏掉）；
   * - 任一文件失败不中断后续（逐条结果都要给出来）；
   * - 返回条数摘要（未执行时返回 `null`）；**是否关闭弹窗 / 弹通知 / 重置表单由调用方决定**
   *   （PC：`success > 0` 时 `emit('uploaded')`；手机：弹汇总 + 刷新 + 无失败时关闭并清空）。
   */
  async function startUpload(): Promise<UploadSummary | null> {
    const teamId = options.teamId();
    if (teamId === null || !canUpload.value) {
      // 未执行：调用方据此区分「没跑」与「跑了但全失败」（手机端关闭表单的判定要用）。
      return null;
    }

    const upload = options.upload ?? uploadResource;
    const multiple = files.value.length > 1;
    failures.value = [];
    successCount.value = 0;

    for (const issue of issues.value.filter((entry) => entry.code === 'empty')) {
      failures.value.push({ fileName: issue.fileName, message: issueMessage(issue) });
    }

    const uploadable = files.value.filter((file) => file.size > 0);
    isUploading.value = true;
    total.value = uploadable.length;
    currentIndex.value = 0;

    try {
      for (const [index, file] of uploadable.entries()) {
        currentIndex.value = index + 1;
        try {
          await upload(teamId, {
            file,
            resourcePath: buildResourcePath(resourcePath.value, file.name, multiple),
            description: description.value,
          });
          successCount.value += 1;
        } catch (error) {
          failures.value.push({
            fileName: file.name,
            message: error instanceof Error && error.message
              ? error.message
              : options.t('settings.resources.uploadFailed'),
          });
        }
      }
    } finally {
      isUploading.value = false;
    }

    // 本轮只要有成功条目就通知一次（两端原本都是「整轮结束后刷一次列表」，
    // 不是每条成功都刷——PC 是 `emit('uploaded')`，手机是 `loadResources()`）。
    if (successCount.value > 0 && options.onUploaded) {
      await options.onUploaded();
    }

    return { success: successCount.value, failed: failures.value.length };
  }

  return {
    files,
    resourcePath,
    description,
    isUploading,
    currentIndex,
    total,
    successCount,
    failures,
    maxSizeLabel,
    issues,
    blockingIssue,
    canUpload,
    issueMessage,
    addFiles,
    removeFile,
    reset,
    startUpload,
  };
}
