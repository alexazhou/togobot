import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import en from '../../../locales/en.json';

/**
 * #780 PC 高级设置 ·「系统更新」的失败提示。
 *
 * 判据对准 Operator 的要求「检查更新失败时，需要给出提示，不要静默成功」：
 * - 后端回 `ok:false` → 行内显示失败文案（`update-check-failed`），**不出现「已是最新版本」**；
 * - 成功但无更新 → 仍显示「已是最新版本」；
 * - 成功有更新 → 仍显示「发现新版本: v…」+ 下载链接；
 * - 英文界面用英文失败文案（不是把 i18n key 原样渲染）；
 * - 上次成功查到新版本、这次失败 → 失败提示照样出现，且不冲掉已发现的版本信息。
 */
const getAuthConfig = vi.fn();
const updateAuthConfig = vi.fn();
const generateAuthToken = vi.fn();
const updateSystemConfig = vi.fn();
const checkUpdate = vi.fn();
const showGlobalSuccessToast = vi.fn();

vi.mock('../../../api', () => ({
  getAuthConfig: (...args: unknown[]) => getAuthConfig(...args),
  updateAuthConfig: (...args: unknown[]) => updateAuthConfig(...args),
  generateAuthToken: (...args: unknown[]) => generateAuthToken(...args),
  updateSystemConfig: (...args: unknown[]) => updateSystemConfig(...args),
  checkUpdate: (...args: unknown[]) => checkUpdate(...args),
}));

vi.mock('../../../appUiState', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    showGlobalSuccessToast: (...args: unknown[]) => showGlobalSuccessToast(...args),
  };
});

vi.mock('../../../realtime/wsClient', () => ({
  stopRealtimeClient: vi.fn(),
  startRealtimeClient: vi.fn(),
}));

vi.mock('../../../teamStore', () => ({
  loadTeams: vi.fn().mockResolvedValue(undefined),
}));

const AdvancedSettingsSection = (await import('../AdvancedSettingsSection.vue')).default;
const { hasUpdate, latestVersion, releaseUrl } = await import('../../../appUiState');

function mountSection(locale: 'zh-CN' | 'en' = 'zh-CN') {
  const i18n = createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
  return mount(AdvancedSettingsSection, {
    props: { breadcrumbItems: [] },
    global: { plugins: [i18n] },
  });
}

async function openUpdatesAndCheck(wrapper: ReturnType<typeof mountSection>, locale: 'zh-CN' | 'en' = 'zh-CN') {
  await flushPromises();
  await wrapper.find('[data-test="advanced-tab-updates"]').trigger('click');
  const label = locale === 'zh-CN' ? '立即检查' : 'Check Now';
  // 按可见文案找按钮（不依赖本次新增的属性，这样「成功」用例在基线上也是绿的、能当回归保护）
  const button = wrapper.findAll('button').find((b) => b.text().includes(label));
  expect(button, `找不到「${label}」按钮`).toBeTruthy();
  await button!.trigger('click');
  await flushPromises();
}

function failurePayload() {
  return {
    ok: false,
    has_update: false,
    current_version: '0.8.1',
    latest_version: '',
    release_url: '',
    release_notes: '',
    error_code: 'network_error',
    error: '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed',
  };
}

describe('#780 PC 高级设置 · 检查更新失败要给提示', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasUpdate.value = false;
    latestVersion.value = '';
    releaseUrl.value = '';
    getAuthConfig.mockResolvedValue({ enabled: false, token: '' });
    updateSystemConfig.mockResolvedValue({ auto_check_update: true });
  });

  it('检查失败：显示失败提示，不显示「已是最新版本」', async () => {
    checkUpdate.mockResolvedValueOnce(failurePayload());
    const wrapper = mountSection();

    await openUpdatesAndCheck(wrapper);

    const failed = wrapper.find('[data-test="update-check-failed"]');
    expect(failed.exists()).toBe(true);
    expect(failed.text()).toBe('检查更新失败，请稍后重试');
    expect(wrapper.text()).not.toContain('已是最新版本');
    // 原始错误放进 title 便于排查
    expect(failed.attributes('title')).toContain('CERTIFICATE_VERIFY_FAILED');
  });

  it('检查成功但确实是最新：仍显示「已是最新版本」，不显示失败提示', async () => {
    checkUpdate.mockResolvedValueOnce({
      ok: true,
      has_update: false,
      current_version: '0.8.1',
      latest_version: '0.8.1',
      release_url: 'https://github.com/alexazhou/togobot/releases/tag/v0.8.1',
      release_notes: '',
      error_code: '',
      error: '',
    });
    const wrapper = mountSection();

    await openUpdatesAndCheck(wrapper);

    expect(wrapper.text()).toContain('已是最新版本');
    expect(wrapper.find('[data-test="update-check-failed"]').exists()).toBe(false);
  });

  it('检查成功且有新版本：显示版本号与下载链接', async () => {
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
    const wrapper = mountSection();

    await openUpdatesAndCheck(wrapper);

    expect(wrapper.text()).toContain('发现新版本: v9.9.9');
    expect(wrapper.find('a.update-link').exists()).toBe(true);
    expect(wrapper.find('[data-test="update-check-failed"]').exists()).toBe(false);
  });

  it('英文界面：失败提示用英文文案（不是把 key 原样渲染）', async () => {
    checkUpdate.mockResolvedValueOnce(failurePayload());
    const wrapper = mountSection('en');

    await openUpdatesAndCheck(wrapper, 'en');

    const failed = wrapper.find('[data-test="update-check-failed"]');
    expect(failed.text()).toBe('Check for updates failed, please try again later');
    expect(wrapper.text()).not.toContain('Up to date');
  });

  it('上次成功查到新版本、这次失败：失败提示照样出现，已发现的版本信息不被冲掉', async () => {
    hasUpdate.value = true;
    latestVersion.value = '9.9.9';
    releaseUrl.value = 'https://example.com/release';
    checkUpdate.mockResolvedValueOnce({
      ...failurePayload(),
      error_code: 'rate_limited',
      error: 'api.github.com returned HTTP 403',
    });
    const wrapper = mountSection();

    await openUpdatesAndCheck(wrapper);

    expect(wrapper.find('[data-test="update-check-failed"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('发现新版本: v9.9.9');
    expect(hasUpdate.value).toBe(true);
    expect(latestVersion.value).toBe('9.9.9');
  });
});
