import { describe, expect, it, vi } from 'vitest';

import {
  MAX_TASK_ATTACHMENTS,
  TASK_ATTACHMENT_AUTO_PATH,
  attachmentFromResource,
  formatAttachmentSize,
  taskAttachmentLabel,
  useTaskAttachments,
} from '../useTaskAttachments';
import type { ResourceItem } from '../../api/resources';

/**
 * #788：任务 / 事件附件的共享状态机（`useTaskAttachments`）。
 *
 * 判据与后端（#786）同口径，都是「提交给接口的 resource_ids 长什么样」：
 *  - 去重保序（重复选同一个资源不产生第二个附件，且不占名额、不算被拒）；
 *  - 单个任务 / 单条事件最多 10 个附件，超出的项逐条报出来（不是静默丢弃）；
 *  - 空文件与上传失败都不进列表、也不清空已选列表（剩下的还能提交）；
 *  - **纯附件可提交**：正文为空但选了附件时 `canSubmit` 必须为 true（后端校验
 *    `bool(content.strip()) or bool(resource_ids)`）；
 *  - 上传中不可提交（避免点出发两次）。
 */

function resource(id: number, overrides: Partial<ResourceItem> = {}): ResourceItem {
  return {
    id,
    team_id: 1,
    creator_id: 7,
    resource_path: `/.system/task/20261230/f-${id}.pdf`,
    mime_type: 'application/pdf',
    size_bytes: 2048,
    sha256: '',
    description: '',
    created_at: '2026-12-30T01:00:00Z',
    updated_at: '2026-12-30T01:00:00Z',
    ...overrides,
  };
}

function file(name: string, size = 16): File {
  const f = new File(['x'], name, { type: 'text/plain' });
  Object.defineProperty(f, 'size', { value: size });
  return f;
}

describe('attachmentFromResource / taskAttachmentLabel / formatAttachmentSize', () => {
  it('ResourceItem → 附件项：filename 取路径末段，字段与后端 attachments 项同形', () => {
    expect(attachmentFromResource(resource(42, { resource_path: '/reports/2026/spec.pdf' }))).toEqual({
      resource_id: 42,
      filename: 'spec.pdf',
      resource_path: '/reports/2026/spec.pdf',
      mime_type: 'application/pdf',
      size_bytes: 2048,
    });
  });

  it('体积非法（0 / 负数 / NaN）收敛成 0，不产生 NaN 字段', () => {
    expect(attachmentFromResource(resource(1, { size_bytes: 0 })).size_bytes).toBe(0);
    expect(attachmentFromResource(resource(1, { size_bytes: -5 })).size_bytes).toBe(0);
    expect(attachmentFromResource(resource(1, { size_bytes: Number.NaN })).size_bytes).toBe(0);
  });

  it('展示名三级回落：filename → 路径末段 → #id', () => {
    expect(taskAttachmentLabel({
      resource_id: 1, filename: 'a.pdf', resource_path: '/x/a.pdf', mime_type: '', size_bytes: 0,
    })).toBe('a.pdf');
    expect(taskAttachmentLabel({
      resource_id: 2, filename: '  ', resource_path: '/x/b.pdf', mime_type: '', size_bytes: 0,
    })).toBe('b.pdf');
    expect(taskAttachmentLabel({
      resource_id: 3, filename: '', resource_path: '', mime_type: '', size_bytes: 0, missing: true,
    })).toBe('#3');
  });

  it('体积展示：0 / 非法不显示，其余按 B / KB / MB', () => {
    expect(formatAttachmentSize(0)).toBe('');
    expect(formatAttachmentSize(undefined)).toBe('');
    expect(formatAttachmentSize(-1)).toBe('');
    expect(formatAttachmentSize(Number.NaN)).toBe('');
    expect(formatAttachmentSize(512)).toBe('512 B');
    expect(formatAttachmentSize(2048)).toBe('2.0 KB');
    expect(formatAttachmentSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});

describe('useTaskAttachments', () => {
  it('初始为空：无附件、resourceIds 为空数组', () => {
    const att = useTaskAttachments();
    expect(att.items.value).toEqual([]);
    expect(att.hasItems.value).toBe(false);
    expect(att.resourceIds.value).toEqual([]);
  });

  it('addExisting 去重保序：重复选到的资源不产生第二项，也不算被拒', () => {
    const att = useTaskAttachments();
    const rejections = att.addExisting([resource(3), resource(1), resource(3), resource(2)]);
    expect(rejections).toEqual([]);
    expect(att.resourceIds.value).toEqual([3, 1, 2]);
    // 再选一次已有资源：仍只有 3 项
    expect(att.addExisting([resource(1), resource(9)])).toEqual([]);
    expect(att.resourceIds.value).toEqual([3, 1, 2, 9]);
  });

  it('超过 10 个附件：超出的逐个报 too-many，已够的照常保留', () => {
    const att = useTaskAttachments();
    att.addExisting(Array.from({ length: MAX_TASK_ATTACHMENTS }, (_, i) => resource(i + 1)));
    expect(att.items.value).toHaveLength(10);

    const rejections = att.addExisting([resource(100), resource(101)]);
    expect(rejections).toHaveLength(2);
    expect(rejections.every((item) => item.kind === 'too-many' && item.detail === '10')).toBe(true);
    expect(att.resourceIds.value).toHaveLength(10);
    expect(att.resourceIds.value).not.toContain(100);
  });

  it('remove 按 resource_id 摘掉一项，resourceIds 随之收缩', () => {
    const att = useTaskAttachments();
    att.addExisting([resource(3), resource(1), resource(2)]);
    att.remove(1);
    expect(att.resourceIds.value).toEqual([3, 2]);
  });

  it('clear 清空附件与被拒项', () => {
    const att = useTaskAttachments();
    att.addExisting([resource(3)]);
    att.clear();
    expect(att.items.value).toEqual([]);
    expect(att.rejected.value).toEqual([]);
    expect(att.resourceIds.value).toEqual([]);
  });

  it('addFiles 走上传：成功项进列表，落点是 /.auto/task', async () => {
    const upload = vi.fn().mockResolvedValue(resource(77, { resource_path: '/.system/task/20261230/a.txt' }));
    const att = useTaskAttachments({ upload });

    const rejections = await att.addFiles(1, [file('a.txt')]);

    expect(rejections).toEqual([]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe(1);
    expect(upload.mock.calls[0][1].resourcePath).toBe(TASK_ATTACHMENT_AUTO_PATH);
    expect(att.resourceIds.value).toEqual([77]);
    expect(att.uploading.value).toBe(false);
  });

  it('空文件被拒（empty-file），不上传、不进列表', async () => {
    const upload = vi.fn();
    const att = useTaskAttachments({ upload });

    const rejections = await att.addFiles(1, [file('empty.txt', 0)]);

    expect(upload).not.toHaveBeenCalled();
    expect(rejections).toEqual([{ kind: 'empty-file', fileName: 'empty.txt', detail: 'empty.txt' }]);
    expect(att.items.value).toEqual([]);
  });

  it('上传失败（upload-failed）不清空已选列表，已有附件仍可提交', async () => {
    const upload = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(resource(88));
    const att = useTaskAttachments({ upload });
    att.addExisting([resource(3)]);

    const rejections = await att.addFiles(1, [file('bad.txt'), file('good.txt')]);

    expect(rejections).toEqual([{ kind: 'upload-failed', fileName: 'bad.txt', detail: 'bad.txt' }]);
    expect(att.resourceIds.value).toEqual([3, 88]);
    expect(att.uploading.value).toBe(false);
  });

  it('上传失败后 uploading 一定回落（不会卡住提交）', async () => {
    const upload = vi.fn().mockRejectedValue(new Error('boom'));
    const att = useTaskAttachments({ upload });
    await att.addFiles(1, [file('bad.txt')]);
    expect(att.uploading.value).toBe(false);
  });

  it('没有 teamId（null / undefined）时不打上传接口，返回 upload-failed', async () => {
    const upload = vi.fn();
    const att = useTaskAttachments({ upload });

    const rejections = await att.addFiles(null, [file('a.txt')]);

    expect(upload).not.toHaveBeenCalled();
    expect(rejections[0].kind).toBe('upload-failed');
    expect(att.uploading.value).toBe(false);
  });

  it('上传时同样受 10 个上限约束（含已选的在先项）', async () => {
    const upload = vi.fn().mockResolvedValue(resource(999));
    const att = useTaskAttachments({ upload });
    att.addExisting(Array.from({ length: 9 }, (_, i) => resource(i + 1)));

    const rejections = await att.addFiles(1, [file('a.txt'), file('b.txt')]);

    expect(upload).toHaveBeenCalledTimes(1);
    expect(rejections).toEqual([{ kind: 'too-many', fileName: 'b.txt', detail: '10' }]);
    expect(att.items.value).toHaveLength(10);
  });

  it('addFiles 传空数组：不打接口、不算失败', async () => {
    const upload = vi.fn();
    const att = useTaskAttachments({ upload });
    expect(await att.addFiles(1, [])).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
  });

  it('canSubmit：空白正文无附件 → 不可提交；纯附件 → 可提交；有正文无附件 → 可提交', () => {
    const att = useTaskAttachments();
    expect(att.canSubmit('')).toBe(false);
    expect(att.canSubmit('   \n ')).toBe(false);
    expect(att.canSubmit('一条评论')).toBe(true);

    att.addExisting([resource(42)]);
    // 纯附件评论（正文留空）必须放行：后端校验 bool(content.strip()) or bool(resource_ids)
    expect(att.canSubmit('')).toBe(true);
    expect(att.canSubmit('   ')).toBe(true);
  });

  it('canSubmit：上传中即使有附件也不可提交（避免点出两次）', async () => {
    let resolveUpload!: (value: ResourceItem) => void;
    const upload = vi.fn(() => new Promise<ResourceItem>((resolve) => { resolveUpload = resolve; }));
    const att = useTaskAttachments({ upload });
    att.addExisting([resource(3)]);

    const pending = att.addFiles(1, [file('a.txt')]);
    expect(att.uploading.value).toBe(true);
    expect(att.canSubmit('正文')).toBe(false);

    resolveUpload(resource(4));
    await pending;
    expect(att.uploading.value).toBe(false);
    expect(att.canSubmit('正文')).toBe(true);
  });
});
