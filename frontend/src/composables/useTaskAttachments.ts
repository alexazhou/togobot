import { computed, ref, type Ref } from 'vue';
import { uploadResource, type ResourceItem } from '../api/resources';
import type { TaskAttachment } from '../types';

/**
 * 任务 / 事件附件的共享层（#788，PC 与手机端共用）。
 *
 * 一个附件选择器要同时支持两条来源：
 * 1. **选团队已有 Resource**（`addExisting`）—— 直接带 `resource_id` 进去，不重新上传；
 * 2. **上传新文件**（`addFiles`）—— 落到后端 `/.auto/task`（→ `/.system/task/<yyyyMMdd>/`），
 *    上传成功拿到的 `ResourceItem` 再转成附件项。
 *
 * 约束（与后端同口径，都有对应单测）：
 * - 单个 Task / 单条 Event 最多 10 个附件（`MAX_TASK_ATTACHMENT_COUNT`）；
 * - 同一 `resource_id` 只保留第一次出现的位置（去重保序）；
 * - **不限制 MIME**（与聊天图片不同：任务附件允许任意类型的合法团队资源）；
 * - 上传失败不清空已选列表，失败项单独报出来供重试。
 */

/** 与后端 `resourceService.MAX_TASK_ATTACHMENT_COUNT` 同值。 */
export const MAX_TASK_ATTACHMENTS = 10;

/** 任务附件自动路径别名（后端展开为 `/.system/task/<yyyyMMdd>/`，与聊天 `/.auto/chat` 对称）。 */
export const TASK_ATTACHMENT_AUTO_PATH = '/.auto/task';

export type TaskAttachmentRejectionKind = 'too-many' | 'empty-file' | 'upload-failed';

export interface TaskAttachmentRejection {
  kind: TaskAttachmentRejectionKind;
  /** 相关文件名（选已有资源超上限时为空串）。 */
  fileName: string;
  /** 预格式化的细节（上限个数 / 文件名）。 */
  detail: string;
}

/** `ResourceItem` → 附件项：展示用的最小元信息（与后端 `attachments` 项同形）。 */
export function attachmentFromResource(resource: ResourceItem): TaskAttachment {
  const path = typeof resource.resource_path === 'string' ? resource.resource_path : '';
  return {
    resource_id: resource.id,
    filename: path.split('/').pop() ?? '',
    resource_path: path,
    mime_type: typeof resource.mime_type === 'string' ? resource.mime_type : '',
    size_bytes: typeof resource.size_bytes === 'number' && resource.size_bytes > 0
      ? resource.size_bytes
      : 0,
  };
}

/** 附件展示名：文件名 → 路径末段 → `#id`（资源已删除时后端给的是空串）。 */
export function taskAttachmentLabel(attachment: TaskAttachment): string {
  if (attachment.filename.trim()) {
    return attachment.filename;
  }
  const tail = attachment.resource_path.split('/').pop() ?? '';
  return tail.trim() || `#${attachment.resource_id}`;
}

/** 体积展示（0 / 非法值不显示，避免「0 B」这种噪音）。 */
export function formatAttachmentSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UseTaskAttachmentsOptions {
  maxCount?: number;
  /** 上传实现，默认走 `api/resources.uploadResource`；单测注入假实现。 */
  upload?: (teamId: number, payload: { file: File; resourcePath?: string }) => Promise<ResourceItem>;
  /** 上传落点，默认 `/.auto/task`（后端展开到系统任务附件目录）。 */
  resourcePath?: string;
}

export interface UseTaskAttachmentsResult {
  items: Ref<TaskAttachment[]>;
  /** 最近一次添加/上传被拒或失败的项（下次操作覆盖），供界面即时提示。 */
  rejected: Ref<TaskAttachmentRejection[]>;
  uploading: Ref<boolean>;
  hasItems: Ref<boolean>;
  /** 提交给后端的 `resource_ids`（与 `items` 同序）。 */
  resourceIds: Ref<number[]>;
  /** 加入一段已选资源；返回被拒项（重复的不算被拒，直接忽略）。 */
  addExisting: (resources: readonly ResourceItem[]) => TaskAttachmentRejection[];
  /** 上传新文件并加入列表（任意类型；空文件与超上限会被拒）。 */
  addFiles: (teamId: number | null | undefined, files: readonly File[]) => Promise<TaskAttachmentRejection[]>;
  remove: (resourceId: number) => void;
  clear: () => void;
  /** 提交按钮可用性：有附件，或（调用方传入的）正文非空。 */
  canSubmit: (draft: string) => boolean;
}

/**
 * 选择器组件（PC `TaskAttachmentPicker.vue` ↔ 手机端同名组件）拿到的**已解包**视图：
 * 父组件 `reactive(useTaskAttachments())` 之后 ref 自动解包，模板里直接读 `model.items`。
 */
export interface TaskAttachmentPickerModel {
  items: TaskAttachment[];
  uploading: boolean;
  rejected: TaskAttachmentRejection[];
  addExisting: (resources: readonly ResourceItem[]) => TaskAttachmentRejection[];
  addFiles: (teamId: number | null | undefined, files: readonly File[]) => Promise<TaskAttachmentRejection[]>;
  remove: (resourceId: number) => void;
}

export function useTaskAttachments(options: UseTaskAttachmentsOptions = {}): UseTaskAttachmentsResult {
  const maxCount = options.maxCount ?? MAX_TASK_ATTACHMENTS;
  const upload = options.upload ?? ((teamId, payload) => uploadResource(teamId, payload));
  const resourcePath = options.resourcePath ?? TASK_ATTACHMENT_AUTO_PATH;

  const items = ref<TaskAttachment[]>([]);
  const rejected = ref<TaskAttachmentRejection[]>([]);
  const uploading = ref(false);

  const hasItems = computed(() => items.value.length > 0);
  const resourceIds = computed(() => items.value.map((item) => item.resource_id));

  function hasResource(resourceId: number): boolean {
    return items.value.some((item) => item.resource_id === resourceId);
  }

  function addExisting(resources: readonly ResourceItem[]): TaskAttachmentRejection[] {
    const rejections: TaskAttachmentRejection[] = [];
    for (const resource of resources) {
      if (hasResource(resource.id)) {
        continue;
      }
      if (items.value.length >= maxCount) {
        rejections.push({ kind: 'too-many', fileName: '', detail: String(maxCount) });
        continue;
      }
      items.value = [...items.value, attachmentFromResource(resource)];
    }
    rejected.value = rejections;
    return rejections;
  }

  async function addFiles(
    teamId: number | null | undefined,
    files: readonly File[],
  ): Promise<TaskAttachmentRejection[]> {
    const rejections: TaskAttachmentRejection[] = [];
    if (files.length === 0) {
      rejected.value = [];
      return rejections;
    }
    if (teamId === null || teamId === undefined) {
      rejections.push(...files.map((file) => ({
        kind: 'upload-failed' as const,
        fileName: file.name,
        detail: file.name,
      })));
      rejected.value = rejections;
      return rejections;
    }

    const accepted: File[] = [];
    for (const file of files) {
      if (file.size <= 0) {
        rejections.push({ kind: 'empty-file', fileName: file.name, detail: file.name });
        continue;
      }
      if (items.value.length + accepted.length >= maxCount) {
        rejections.push({ kind: 'too-many', fileName: file.name, detail: String(maxCount) });
        continue;
      }
      accepted.push(file);
    }

    if (accepted.length > 0) {
      uploading.value = true;
      try {
        await Promise.all(accepted.map(async (file) => {
          try {
            const resource = await upload(teamId, { file, resourcePath });
            if (!hasResource(resource.id)) {
              items.value = [...items.value, attachmentFromResource(resource)];
            }
          } catch {
            rejections.push({ kind: 'upload-failed', fileName: file.name, detail: file.name });
          }
        }));
      } finally {
        uploading.value = false;
      }
    }

    rejected.value = rejections;
    return rejections;
  }

  function remove(resourceId: number): void {
    items.value = items.value.filter((item) => item.resource_id !== resourceId);
  }

  function clear(): void {
    items.value = [];
    rejected.value = [];
  }

  function canSubmit(draft: string): boolean {
    return !uploading.value && (draft.trim().length > 0 || items.value.length > 0);
  }

  return {
    items,
    rejected,
    uploading,
    hasItems,
    resourceIds,
    addExisting,
    addFiles,
    remove,
    clear,
    canSubmit,
  };
}
