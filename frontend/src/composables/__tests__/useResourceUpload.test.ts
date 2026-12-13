import { describe, expect, it, vi } from 'vitest';
import {
  useResourceUpload,
  type UploadRequest,
  type UseResourceUploadOptions,
} from '../settings/useResourceUpload';

/** 上传状态机的请求函数由调用方注入，测试直接注入一个带类型的 spy。 */
function createUpload(options: Partial<UseResourceUploadOptions> = {}) {
  const upload = vi.fn<UploadRequest>(async () => ({}));
  const onUploaded = vi.fn(async () => {});
  const state = useResourceUpload({
    teamId: () => 1,
    t: (key: string) => key,
    upload,
    onUploaded,
    ...options,
  });
  return { upload, onUploaded, state };
}

function fileOf(name: string, size: number): File {
  // `File` 在 happy-dom 里可用；size 用 Blob 构造参数控制。
  return new File([new Uint8Array(Math.max(size, 0))], name);
}

describe('useResourceUpload（跨端上传状态机）', () => {
  it('入队去重：同名同大小只保留一份，并返回新增条数', () => {
    const { state } = createUpload();
    const a = fileOf('a.txt', 10);
    const sameA = fileOf('a.txt', 10);
    const b = fileOf('b.txt', 10);

    expect(state.addFiles([a, sameA])).toBe(1);
    expect(state.addFiles([b])).toBe(1);
    expect(state.files.value).toHaveLength(2);
  });

  it('空文件不提交但必须出现在失败明细里（不能悄悄少一条）', async () => {
    const { upload, state } = createUpload();
    state.addFiles([fileOf('empty.txt', 0), fileOf('ok.txt', 10)]);

    const summary = await state.startUpload();

    expect(upload).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({ success: 1, failed: 1 });
    expect(state.failures.value.map((f) => f.fileName)).toEqual(['empty.txt']);
  });

  it('多文件按目录前缀拼路径；单文件无尾斜杠时按完整路径保留（纯规则来自 resourceUploadRules）', async () => {
    const multiple = createUpload();
    multiple.state.resourcePath.value = 'docs';
    multiple.state.addFiles([fileOf('a.txt', 1), fileOf('b.txt', 1)]);
    await multiple.state.startUpload();
    expect(multiple.upload.mock.calls.map((call) => (call[1] as { resourcePath: string }).resourcePath))
      .toEqual(['docs/a.txt', 'docs/b.txt']);

    const single = createUpload();
    single.state.resourcePath.value = 'docs/final.txt';
    single.state.addFiles([fileOf('a.txt', 1)]);
    await single.state.startUpload();
    expect((single.upload.mock.calls[0][1] as { resourcePath: string }).resourcePath).toBe('docs/final.txt');
  });

  it('单条失败不中断后续，失败原因逐条记下', async () => {
    const upload = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({});
    const { state } = createUpload({ upload });
    state.addFiles([fileOf('a.txt', 1), fileOf('b.txt', 1)]);

    const summary = await state.startUpload();

    expect(upload).toHaveBeenCalledTimes(2);
    expect(summary).toEqual({ success: 1, failed: 1 });
    expect(state.failures.value[0]).toMatchObject({ fileName: 'a.txt', message: 'boom' });
    expect(state.isUploading.value).toBe(false);
  });

  it('超限文件阻断整轮：canUpload=false，startUpload 返回 null 且不发请求', async () => {
    const { upload, state } = createUpload();
    // 51MB > 50MB 上限
    state.addFiles([fileOf('big.bin', 51 * 1024 * 1024)]);

    expect(state.blockingIssue.value?.code).toBe('too-large');
    expect(state.canUpload.value).toBe(false);
    await expect(state.startUpload()).resolves.toBeNull();
    expect(upload).not.toHaveBeenCalled();
  });

  it('整轮结束只回调一次刷新（全失败则不回调）', async () => {
    const ok = createUpload();
    ok.state.addFiles([fileOf('a.txt', 1), fileOf('b.txt', 1)]);
    await ok.state.startUpload();
    expect(ok.onUploaded).toHaveBeenCalledTimes(1);

    const upload = vi.fn(async () => {
      throw new Error('nope');
    });
    const failed = createUpload({ upload });
    failed.state.addFiles([fileOf('a.txt', 1)]);
    await failed.state.startUpload();
    expect(failed.onUploaded).not.toHaveBeenCalled();
  });

  it('reset 清空表单与进度（关闭表单 / 重新打开时用）', async () => {
    const { state } = createUpload();
    state.addFiles([fileOf('a.txt', 1)]);
    state.resourcePath.value = 'docs/';
    state.description.value = '说明';
    await state.startUpload();

    state.reset();

    expect(state.files.value).toHaveLength(0);
    expect(state.resourcePath.value).toBe('');
    expect(state.description.value).toBe('');
    expect(state.successCount.value).toBe(0);
    expect(state.failures.value).toHaveLength(0);
    expect(state.currentIndex.value).toBe(0);
  });
});
