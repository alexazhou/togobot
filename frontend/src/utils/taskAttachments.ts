import { fetchResourceContent, type ResourceItem } from '../api/resources';
import type { TaskAttachment } from '../types';
import { taskAttachmentLabel } from '../composables/useTaskAttachments';

/**
 * 任务 / 事件附件（`TaskAttachment`）↔ 资源预览/下载通道的桥（#788）。
 *
 * 后端只存 `resource_ids`、出口按当前 `resources` 表组装 `attachments`，所以附件项里没有
 * `team_id` / `sha256` 这些预览弹窗不用的字段。这里造一个**最小** `ResourceItem` 交给既有的
 * `ResourcePreviewModal`（不改那个组件的契约，也不为任务附件另写一套预览）。
 *
 * `missing: true` 的附件没有可用内容：调用方不得把它送进这里（界面上那一条只做降级展示）。
 */
export function taskAttachmentToResourceItem(attachment: TaskAttachment, teamId: number): ResourceItem {
  return {
    id: attachment.resource_id,
    team_id: teamId,
    creator_id: 0,
    resource_path: attachment.resource_path || taskAttachmentLabel(attachment),
    mime_type: attachment.mime_type,
    size_bytes: attachment.size_bytes,
    sha256: '',
    description: '',
    created_at: '',
    updated_at: '',
  };
}

/**
 * 下载一个任务附件：走与资源预览同一条鉴权 blob 通道，`<a>` 只指向 `blob:` URL
 * （与 `useResourcePreview.download` 同口径；桌面壳是 WebKit，同步 revoke 会取消下载）。
 */
export async function downloadTaskAttachment(teamId: number, attachment: TaskAttachment): Promise<void> {
  const content = await fetchResourceContent(teamId, attachment.resource_id, { suppressGlobalError: true });
  const url = URL.createObjectURL(content.blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = content.fileName || taskAttachmentLabel(attachment);
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
