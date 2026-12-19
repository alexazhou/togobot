import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';

/**
 * #636 手机端高级面板 ·「访问认证」分区（与 PC `AdvancedSettingsSection` 同一份 `useAuthSettings`）。
 *
 * 手机端的判据与 PC 一一对位：读配置回填、生成只填不落库、空口令拦截、
 * 保存（开/关）、失败给可读错误、英文文案。
 */
const getAuthConfig = vi.fn();
const updateAuthConfig = vi.fn();
const generateAuthToken = vi.fn();
const getSystemStatus = vi.fn();
const updateSystemConfig = vi.fn();
const checkUpdate = vi.fn();
const stopRealtimeClient = vi.fn();
const startRealtimeClient = vi.fn();

vi.mock('../../api', () => ({
  getAuthConfig: (...args: unknown[]) => getAuthConfig(...args),
  updateAuthConfig: (...args: unknown[]) => updateAuthConfig(...args),
  generateAuthToken: (...args: unknown[]) => generateAuthToken(...args),
  getSystemStatus: (...args: unknown[]) => getSystemStatus(...args),
  updateSystemConfig: (...args: unknown[]) => updateSystemConfig(...args),
  checkUpdate: (...args: unknown[]) => checkUpdate(...args),
}));

vi.mock('../../realtime/wsClient', () => ({
  stopRealtimeClient: (...args: unknown[]) => stopRealtimeClient(...args),
  startRealtimeClient: (...args: unknown[]) => startRealtimeClient(...args),
}));

vi.mock('../../teamStore', () => ({
  loadTeams: vi.fn().mockResolvedValue(undefined),
}));

const AdvancedPanel = (await import('../components/settings/panels/AdvancedPanel.vue')).default;

function mountPanel(locale: 'zh-CN' | 'en' = 'zh-CN') {
  const i18n = createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
  return mount(AdvancedPanel, { global: { plugins: [i18n] } });
}

async function openAuthSubpage(wrapper: ReturnType<typeof mountPanel>) {
  await flushPromises();
  await wrapper.find('[data-test="mx-advanced-row-auth"]').trigger('click');
  await flushPromises();
}

type Wrapper = ReturnType<typeof mountPanel>;

const authToggle = (wrapper: Wrapper) => wrapper.find('[data-test="mx-auth-toggle"]');
const tokenInput = (wrapper: Wrapper) => wrapper.find('[data-test="mx-auth-token-input"]');
const saveButton = (wrapper: Wrapper) => wrapper.find('[data-test="mx-auth-save"]');
const generateButton = (wrapper: Wrapper) => wrapper.find('[data-test="mx-auth-generate"]');

function lastNotify(wrapper: Wrapper): [string, string | undefined] {
  const events = wrapper.emitted('notify') as unknown[][] | undefined;
  expect(events?.length, '没有 emit notify').toBeTruthy();
  const last = events![events!.length - 1]!;
  return [String(last[0]), last[1] as string | undefined];
}

describe('#636 手机端高级面板 · 访问认证', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAuthConfig.mockResolvedValue({ enabled: false, token: '' });
    updateAuthConfig.mockImplementation(async (payload: { enabled: boolean; token: string }) => payload);
    generateAuthToken.mockResolvedValue({ token: 'tok-generated-mobile' });
    getSystemStatus.mockResolvedValue({});
    checkUpdate.mockResolvedValue({ has_update: false, latest_version: '', release_url: '' });
  });

  it('挂载即读后端配置：一级菜单展示「访问控制」状态，点进去回填开关与口令', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-existing' });
    const wrapper = mountPanel();
    await flushPromises();

    expect(getAuthConfig).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('访问控制');
    expect(wrapper.find('[data-test="mx-advanced-row-auth"]').text()).toContain('已启用');

    await wrapper.find('[data-test="mx-advanced-row-auth"]').trigger('click');
    await flushPromises();

    expect(authToggle(wrapper).attributes('aria-checked')).toBe('true');
    expect((tokenInput(wrapper).element as HTMLInputElement).value).toBe('tok-existing');
    expect(wrapper.text()).not.toContain('口令为明文显示');
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();
  });

  it('关闭访问认证时隐藏口令输入区；开启后默认掩码，点眼睛图标切换明文', async () => {
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    expect(wrapper.find('[data-test="mx-auth-token-field"]').exists()).toBe(false);

    await authToggle(wrapper).trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="mx-auth-token-field"]').exists()).toBe(true);
    expect(tokenInput(wrapper).attributes('type')).toBe('password');

    await wrapper.find('.ui-password-input__toggle').trigger('click');
    expect(tokenInput(wrapper).attributes('type')).toBe('text');
  });

  it('生成随机口令：只填输入框、不落库', async () => {
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    await authToggle(wrapper).trigger('click');
    await flushPromises();
    await generateButton(wrapper).trigger('click');
    await flushPromises();

    expect(generateAuthToken).toHaveBeenCalledTimes(1);
    expect((tokenInput(wrapper).element as HTMLInputElement).value).toBe('tok-generated-mobile');
    expect(updateAuthConfig).not.toHaveBeenCalled();
  });

  it('开启但口令为空：行内提示 + 保存禁用；点了也不发请求', async () => {
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    await authToggle(wrapper).trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="mx-auth-token-required"]').exists()).toBe(true);
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();

    await saveButton(wrapper).trigger('click');
    await flushPromises();
    expect(updateAuthConfig).not.toHaveBeenCalled();

    await generateButton(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="mx-auth-token-required"]').exists()).toBe(false);
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined();
  });

  it('保存开启：调 updateAuthConfig 并 notify 成功；WS 重连一次', async () => {
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    await authToggle(wrapper).trigger('click');
    await generateButton(wrapper).trigger('click');
    await flushPromises();
    await saveButton(wrapper).trigger('click');
    await flushPromises();

    expect(updateAuthConfig).toHaveBeenCalledWith({ enabled: true, token: 'tok-generated-mobile' });
    const [message, tone] = lastNotify(wrapper);
    expect(message).toBe('访问认证设置已保存');
    expect(tone).toBeUndefined();
    expect(stopRealtimeClient).toHaveBeenCalledTimes(1);
    expect(startRealtimeClient).toHaveBeenCalledTimes(1);
  });

  it('保存关闭：带 enabled:false 提交', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-existing' });
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    await authToggle(wrapper).trigger('click');
    await flushPromises();
    await saveButton(wrapper).trigger('click');
    await flushPromises();

    expect(updateAuthConfig).toHaveBeenCalledWith({ enabled: false, token: 'tok-existing' });
  });

  it('保存失败：给可读错误提示，不静默', async () => {
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);
    await authToggle(wrapper).trigger('click');
    await generateButton(wrapper).trigger('click');
    await flushPromises();

    updateAuthConfig.mockRejectedValueOnce(new Error('Request failed: 500'));
    await saveButton(wrapper).trigger('click');
    await flushPromises();

    const [message, tone] = lastNotify(wrapper);
    expect(tone).toBe('error');
    expect(message).toContain('Request failed: 500');
  });

  it('生成口令失败：给可读错误提示', async () => {
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);
    await authToggle(wrapper).trigger('click');
    await flushPromises();

    generateAuthToken.mockRejectedValueOnce(new Error('Request failed: 500'));
    await generateButton(wrapper).trigger('click');
    await flushPromises();

    const [message, tone] = lastNotify(wrapper);
    expect(tone).toBe('error');
    expect(message).toContain('生成口令失败');
    expect(message).toContain('Request failed: 500');
  });

  it('读取失败：显示读取失败提示且不放开保存', async () => {
    getAuthConfig.mockRejectedValueOnce(new Error('network down'));
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    expect(wrapper.find('[data-test="mx-auth-load-failed"]').exists()).toBe(true);
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined();
  });

  it('英文界面文案齐全（不出现中文原文）', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-existing' });
    const wrapper = mountPanel('en');
    await flushPromises();
    expect(wrapper.text()).toContain('Access Control');

    await wrapper.find('[data-test="mx-advanced-row-auth"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Generate random token');
    expect(wrapper.text()).toContain('Server Listen');
    expect(wrapper.text()).not.toContain('生成随机口令');
  });

  it('服务监听：可校验并保存监听地址和端口（未修改时禁用保存）', async () => {
    updateSystemConfig.mockResolvedValueOnce({
      auto_check_update: true,
      light_theme: 'cloud',
      dark_theme: 'abyss',
      bind_host: '127.0.0.1',
      bind_port: 9090,
    });
    const wrapper = mountPanel();
    await openAuthSubpage(wrapper);

    const listenSave = wrapper.find('[data-test="mx-listen-save"]');
    expect(listenSave.attributes('disabled')).toBeDefined();

    await wrapper.find('[data-test="mx-listen-host-input"]').setValue('127.0.0.1');
    await wrapper.find('[data-test="mx-listen-port-input"]').setValue('9090');
    expect(listenSave.attributes('disabled')).toBeUndefined();

    await listenSave.trigger('click');
    await flushPromises();
    expect(updateSystemConfig).toHaveBeenCalledWith({ bind_host: '127.0.0.1', bind_port: 9090 });
    const [message] = lastNotify(wrapper);
    expect(message).toBe('监听设置已保存（重启后端后生效）');
  });
});
