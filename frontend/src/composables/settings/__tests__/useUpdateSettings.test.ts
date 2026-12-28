import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #780 检查更新 · 跨端共享逻辑（`useUpdateSettings`）。
 *
 * 判据对准「失败不能伪装成功」：
 * - 后端回 `ok:false` → `manualCheckUpdate()` 必须返回失败（带 error），`lastCheckResult.ok === false`
 *   让界面能显示失败提示；
 * - 失败**不冲掉**上一次成功拿到的 `hasUpdate/latestVersion/releaseUrl`；
 * - 成功路径（`ok:true` 或缺省 ok）与改前一致；抛异常路径不变。
 */
const checkUpdate = vi.fn();
const updateSystemConfig = vi.fn();

vi.mock('../../../api', () => ({
  checkUpdate: (...args: unknown[]) => checkUpdate(...args),
  updateSystemConfig: (...args: unknown[]) => updateSystemConfig(...args),
}));

const { useUpdateSettings } = await import('../useUpdateSettings');
const { hasUpdate, latestVersion, releaseUrl } = await import('../../../appUiState');

function failureResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: false,
    has_update: false,
    current_version: '0.8.1',
    latest_version: '',
    release_url: '',
    release_notes: '',
    error_code: 'network_error',
    error: '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed',
    ...overrides,
  };
}

describe('#780 useUpdateSettings：检查更新失败不当成「已是最新」', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasUpdate.value = false;
    latestVersion.value = '';
    releaseUrl.value = '';
  });

  it('后端回 ok=false：返回失败（带 error），lastCheckResult.ok 为 false，且不写成功状态', async () => {
    checkUpdate.mockResolvedValueOnce(failureResult());
    const { manualCheckUpdate, lastCheckResult, checking } = useUpdateSettings();

    const outcome = await manualCheckUpdate();

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('期望失败，但返回了成功');
    expect(outcome.error).toBeInstanceOf(Error);
    expect((outcome.error as Error).message).toContain('CERTIFICATE_VERIFY_FAILED');
    expect(outcome.result?.ok).toBe(false);
    // 界面靠 lastCheckResult.ok === false 显示失败提示
    expect(lastCheckResult.value?.ok).toBe(false);
    expect(checking.value).toBe(false);
    // 失败的 latest_version 是空串，不能变成「已是最新」
    expect(latestVersion.value).toBe('');
    expect(hasUpdate.value).toBe(false);
  });

  it('上次成功查到新版本、这次失败：不冲掉已有的 hasUpdate / latestVersion / releaseUrl', async () => {
    hasUpdate.value = true;
    latestVersion.value = '9.9.9';
    releaseUrl.value = 'https://example.com/release';
    checkUpdate.mockResolvedValueOnce(
      failureResult({ error_code: 'rate_limited', error: 'api.github.com returned HTTP 403' }),
    );
    const { manualCheckUpdate } = useUpdateSettings();

    const outcome = await manualCheckUpdate();

    expect(outcome.ok).toBe(false);
    expect(hasUpdate.value).toBe(true);
    expect(latestVersion.value).toBe('9.9.9');
    expect(releaseUrl.value).toBe('https://example.com/release');
  });

  it('后端回 ok=true 且有更新：写入共享状态并返回成功（行为与改前一致）', async () => {
    checkUpdate.mockResolvedValueOnce({
      ok: true,
      has_update: true,
      current_version: '0.8.1',
      latest_version: '9.9.9',
      release_url: 'https://example.com/release',
      release_notes: 'notes',
      error_code: '',
      error: '',
    });
    const { manualCheckUpdate } = useUpdateSettings();

    const outcome = await manualCheckUpdate();

    expect(outcome.ok).toBe(true);
    expect(checkUpdate).toHaveBeenCalledWith(true);
    expect(hasUpdate.value).toBe(true);
    expect(latestVersion.value).toBe('9.9.9');
    expect(releaseUrl.value).toBe('https://example.com/release');
  });

  it('响应里没有 ok 字段（旧后端/测试替身）：按成功处理（向后兼容）', async () => {
    checkUpdate.mockResolvedValueOnce({
      has_update: false,
      current_version: '0.8.1',
      latest_version: '0.8.1',
      release_url: '',
      release_notes: '',
    });
    const { manualCheckUpdate, lastCheckResult } = useUpdateSettings();

    const outcome = await manualCheckUpdate();

    expect(outcome.ok).toBe(true);
    expect(hasUpdate.value).toBe(false);
    expect(lastCheckResult.value?.ok).not.toBe(false);
  });

  it('请求抛异常：仍返回失败（原有路径不变），checking 复位', async () => {
    checkUpdate.mockRejectedValueOnce(new Error('network down'));
    const { manualCheckUpdate, checking } = useUpdateSettings();

    const outcome = await manualCheckUpdate();

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('期望失败，但返回了成功');
    expect((outcome.error as Error).message).toBe('network down');
    expect(checking.value).toBe(false);
  });
});
