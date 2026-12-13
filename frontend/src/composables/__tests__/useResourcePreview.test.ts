import { describe, expect, it, vi } from 'vitest';
import type { ResourceItem } from '../../api/resources';
import { MAX_TEXT_PREVIEW_BYTES, useResourcePreview } from '../settings/useResourcePreview';

function resourceOf(overrides: Partial<ResourceItem> = {}): ResourceItem {
  return {
    id: 7,
    team_id: 1,
    resource_path: 'docs/report.txt',
    mime_type: 'text/plain',
    size_bytes: 12,
    description: '',
    creator_id: 1,
    creator_name: 'operator',
    created_at: '2026-12-13 09:00:00',
    ...overrides,
  } as ResourceItem;
}

describe('useResourcePreview（跨端预览控制器）', () => {
  it('文本类：切片读前 512KiB 并标记截断', async () => {
    const text = 'a'.repeat(MAX_TEXT_PREVIEW_BYTES + 10);
    const fetchContent = vi.fn(async () => ({
      blob: new Blob([text], { type: 'text/plain' }),
      contentType: 'text/plain',
      fileName: 'report.txt',
    }));
    const preview = useResourcePreview({ t: (key) => key, fetchContent: fetchContent as never });

    await preview.open(resourceOf(), 1);

    expect(preview.kind.value).toBe('text');
    expect(preview.textContent.value).toHaveLength(MAX_TEXT_PREVIEW_BYTES);
    expect(preview.textTruncated.value).toBe(true);
    expect(preview.fileName.value).toBe('report.txt');
    expect(preview.objectUrl.value).toBe('');
  });

  it('PDF 必须由回包 Content-Type 自证：回包说 text/html 就降级为源码文本', async () => {
    const fetchContent = vi.fn(async () => ({
      blob: new Blob(['<script>alert(1)</script>'], { type: 'text/html' }),
      contentType: 'text/html',
      fileName: 'fake.pdf',
    }));
    const preview = useResourcePreview({ t: (key) => key, fetchContent: fetchContent as never });

    await preview.open(resourceOf({ resource_path: 'docs/fake.pdf', mime_type: 'application/pdf' }), 1);

    expect(preview.kind.value).toBe('text');
    expect(preview.textContent.value).toContain('<script>');
    expect(preview.objectUrl.value).toBe('');
  });

  it('图片：创建 ObjectURL，close 时释放（不留悬挂 blob）', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-1');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const fetchContent = vi.fn(async () => ({
      blob: new Blob(['png'], { type: 'image/png' }),
      contentType: 'image/png',
      fileName: 'pic.png',
    }));
    const preview = useResourcePreview({ t: (key) => key, fetchContent: fetchContent as never });

    await preview.open(resourceOf({ resource_path: 'img/pic.png', mime_type: 'image/png' }), 1);
    expect(preview.objectUrl.value).toBe('blob:mock-1');

    preview.close();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-1');
    expect(preview.objectUrl.value).toBe('');
    vi.unstubAllGlobals();
  });

  it('download 类型不预拉内容（点下载才取流）', async () => {
    const fetchContent = vi.fn();
    const preview = useResourcePreview({ t: (key) => key, fetchContent: fetchContent as never });

    await preview.open(resourceOf({ resource_path: 'bin/app.zip', mime_type: 'application/zip' }), 1);

    expect(preview.kind.value).toBe('download');
    expect(fetchContent).not.toHaveBeenCalled();
  });

  it('拉流失败：记原因 + failedFetch=true + 走 preview-fetch 通道，不静默', async () => {
    const fetchContent = vi.fn(async () => {
      throw new Error('502 bad gateway');
    });
    const notifyFailure = vi.fn();
    const preview = useResourcePreview({
      t: (key) => key,
      fetchContent: fetchContent as never,
      notifyFailure,
    });

    await preview.open(resourceOf(), 1);

    expect(preview.errorMessage.value).toBe('502 bad gateway');
    expect(preview.failedFetch.value).toBe(true);
    expect(preview.isLoading.value).toBe(false);
    expect(notifyFailure).toHaveBeenCalledWith('preview-fetch', '502 bad gateway', expect.anything());
  });

  it('下载失败：记原因并把 failedFetch 置真（手机端据此显示内容区错误，与 PC 同口径）', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-dl');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const fetchContent = vi.fn()
      .mockResolvedValueOnce({
        blob: new Blob(['hello'], { type: 'text/plain' }),
        contentType: 'text/plain',
        fileName: 'a.txt',
      })
      .mockRejectedValueOnce(new Error('502 bad gateway'));
    const notifyFailure = vi.fn();
    const preview = useResourcePreview({
      t: (key) => key,
      fetchContent: fetchContent as never,
      notifyFailure,
    });

    await preview.open(resourceOf(), 1);
    expect(preview.failedFetch.value).toBe(false);

    await preview.download();

    expect(preview.errorMessage.value).toBe('502 bad gateway');
    expect(preview.failedFetch.value).toBe(true);
    expect(notifyFailure).toHaveBeenCalledWith('download', '502 bad gateway', expect.anything());
    vi.unstubAllGlobals();
  });

  it('去重打开（PC #448 语义）：同一次尝试里同阶段同原因只提示一次', async () => {
    const fetchContent = vi.fn(async () => ({
      blob: new Blob(['png'], { type: 'image/png' }),
      contentType: 'image/png',
      fileName: 'pic.png',
    }));
    const notifyFailure = vi.fn();
    const preview = useResourcePreview({
      t: (key) => key,
      fetchContent: fetchContent as never,
      notifyFailure,
      dedupeFailureNotice: true,
    });
    vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:mock-2', revokeObjectURL: () => {} });

    await preview.open(resourceOf({ resource_path: 'img/pic.png', mime_type: 'image/png' }), 1);
    // `<img>` 的 error 事件可能重复触发
    preview.handleImageError();
    preview.handleImageError();

    expect(notifyFailure).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('关闭去重开关时（手机端现状）每次都提示', async () => {
    const notifyFailure = vi.fn();
    const preview = useResourcePreview({
      t: (key) => key,
      notifyFailure,
      dedupeFailureNotice: false,
    });

    preview.handleImageError();
    preview.handleImageError();

    expect(notifyFailure).toHaveBeenCalledTimes(2);
  });
});
