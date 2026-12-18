import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import en from '../../../locales/en.json';

/**
 * #636 PC 高级设置 ·「访问认证」区块。
 *
 * 判据对准 Operator 的可观察要求：
 * - 进页面就读后端当前配置（开关 + 口令回填）；
 * - 「生成随机口令」只把口令填进输入框（**不落库**），点保存才生效；
 * - 开启但口令为空 → 前端先拦（禁用保存 + 行内提示），不把 400 丢给用户；
 * - 保存 → 调 `updateAuthConfig({enabled, token})` 并给成功提示；
 * - 关闭 → 同样走保存（`enabled:false`）；
 * - 中英文两套文案都在（不是把 key 原样渲染）。
 */
const getAuthConfig = vi.fn();
const updateAuthConfig = vi.fn();
const generateAuthToken = vi.fn();
const updateSystemConfig = vi.fn();
const checkUpdate = vi.fn();
const stopRealtimeClient = vi.fn();
const startRealtimeClient = vi.fn();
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
  stopRealtimeClient: (...args: unknown[]) => stopRealtimeClient(...args),
  startRealtimeClient: (...args: unknown[]) => startRealtimeClient(...args),
}));

vi.mock('../../../teamStore', () => ({
  loadTeams: vi.fn().mockResolvedValue(undefined),
}));

const AdvancedSettingsSection = (await import('../AdvancedSettingsSection.vue')).default;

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

const authToggle = (wrapper: ReturnType<typeof mountSection>) =>
  wrapper.find('[role="switch"][aria-label="开启访问认证"]');
const tokenInput = (wrapper: ReturnType<typeof mountSection>) => wrapper.find('[data-test="auth-token-input"]');
const saveButton = (wrapper: ReturnType<typeof mountSection>) => wrapper.find('[data-test="auth-save"]');
const generateButton = (wrapper: ReturnType<typeof mountSection>) => wrapper.find('[data-test="auth-generate"]');

describe('#636 PC 高级设置 · 访问认证区块', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAuthConfig.mockResolvedValue({ enabled: false, token: '' });
    updateAuthConfig.mockImplementation(async (payload: { enabled: boolean; token: string }) => payload);
    generateAuthToken.mockResolvedValue({ token: 'tok-generated-xyz' });
  });

  it('进页面即读后端配置：开关与口令回填', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-existing' });
    const wrapper = mountSection();
    await flushPromises();

    expect(getAuthConfig).toHaveBeenCalledTimes(1);
    expect(authToggle(wrapper).attributes('aria-checked')).toBe('true');
    expect((tokenInput(wrapper).element as HTMLInputElement).value).toBe('tok-existing');
    expect(wrapper.text()).toContain('访问认证');
  });

  it('生成随机口令：只填输入框，不落库（不调 updateAuthConfig）', async () => {
    const wrapper = mountSection();
    await flushPromises();

    await generateButton(wrapper).trigger('click');
    await flushPromises();

    expect(generateAuthToken).toHaveBeenCalledTimes(1);
    expect((tokenInput(wrapper).element as HTMLInputElement).value).toBe('tok-generated-xyz');
    expect(updateAuthConfig).not.toHaveBeenCalled();
  });

  it('开启但口令为空：行内提示 + 保存按钮禁用，点了也不发请求', async () => {
    const wrapper = mountSection();
    await flushPromises();

    await authToggle(wrapper).trigger('click');
    await flushPromises();

    expect(authToggle(wrapper).attributes('aria-checked')).toBe('true');
    expect(wrapper.find('[data-test="auth-token-required"]').exists()).toBe(true);
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();

    await saveButton(wrapper).trigger('click');
    await flushPromises();
    expect(updateAuthConfig).not.toHaveBeenCalled();

    // 生成口令后即可保存
    await generateButton(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="auth-token-required"]').exists()).toBe(false);
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined();
  });

  it('保存开启：调 updateAuthConfig({enabled:true, token}) 并给成功提示（且重连 WS）', async () => {
    const wrapper = mountSection();
    await flushPromises();

    await authToggle(wrapper).trigger('click');
    await generateButton(wrapper).trigger('click');
    await flushPromises();
    await saveButton(wrapper).trigger('click');
    await flushPromises();

    expect(updateAuthConfig).toHaveBeenCalledWith({ enabled: true, token: 'tok-generated-xyz' });
    expect(showGlobalSuccessToast).toHaveBeenCalledWith('访问认证设置已保存');
    expect(stopRealtimeClient).toHaveBeenCalledTimes(1);
    expect(startRealtimeClient).toHaveBeenCalledTimes(1);
  });

  it('保存关闭：带 enabled:false 提交（不再要求口令，空口令也不拦）', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-existing' });
    const wrapper = mountSection();
    await flushPromises();

    await authToggle(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="auth-token-required"]').exists()).toBe(false);

    await saveButton(wrapper).trigger('click');
    await flushPromises();
    expect(updateAuthConfig).toHaveBeenCalledWith({ enabled: false, token: 'tok-existing' });
  });

  it('读取失败：给出读取失败提示，且不放开保存（loaded=false）', async () => {
    getAuthConfig.mockRejectedValueOnce(new Error('network down'));
    const wrapper = mountSection();
    await flushPromises();

    expect(wrapper.find('[data-test="auth-load-failed"]').exists()).toBe(true);
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();
  });

  it('英文界面文案齐全（不出现中文原文）', async () => {
    const wrapper = mountSection('en');
    await flushPromises();

    expect(wrapper.text()).toContain('Access Authentication');
    expect(wrapper.text()).toContain('Generate random token');
    expect(wrapper.text()).toContain('Save');
    expect(wrapper.text()).not.toContain('生成随机口令');
  });
});
