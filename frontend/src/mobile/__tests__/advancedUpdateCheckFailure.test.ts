import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { ref } from 'vue';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { TeamSummary } from '../../types';

/**
 * #780 手机端「系统更新」：检查失败必须给提示。
 *
 * 判据对准 Operator 的要求「检查更新失败时，需要给出提示，不要静默成功」：
 * - 后端回 `ok:false` → notify 走 error 语气，文案是「检查更新失败，请稍后重试」，
 *   行内副标题同样显示失败文案，**不显示「已是最新版本」**；
 * - 成功但无更新 → 仍显示「已是最新版本」（回归保护）。
 */
const updateSystemConfig = vi.fn();
const checkUpdate = vi.fn();
const getAuthConfig = vi.fn();
const updateAuthConfig = vi.fn();
const generateAuthToken = vi.fn();

const appVersion = ref('0.8.1');
const autoCheckUpdate = ref(true);
const bindHost = ref('0.0.0.0');
const bindPort = ref(8180);
const hasUpdate = ref(false);
const latestVersion = ref('');
const releaseUrl = ref('');
const authEnabled = ref(false);
const teams = ref<TeamSummary[]>([]);

vi.mock('../../api', () => ({
  updateSystemConfig: (...args: unknown[]) => updateSystemConfig(...args),
  checkUpdate: (...args: unknown[]) => checkUpdate(...args),
  getAuthConfig: (...args: unknown[]) => getAuthConfig(...args),
  updateAuthConfig: (...args: unknown[]) => updateAuthConfig(...args),
  generateAuthToken: (...args: unknown[]) => generateAuthToken(...args),
  getSystemStatus: vi.fn().mockResolvedValue({ auto_check_update: true }),
}));

vi.mock('../../appUiState', () => ({
  appVersion,
  autoCheckUpdate,
  bindHost,
  bindPort,
  hasUpdate,
  latestVersion,
  releaseUrl,
  authEnabled,
}));

vi.mock('../../teamStore', () => ({
  teams,
}));

vi.mock('../../utils/platform', () => ({
  saveTextFile: vi.fn(),
}));

const AdvancedPanel = (await import('../components/settings/panels/AdvancedPanel.vue')).default;

function mountPanel() {
  const i18n = createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
  return mount(AdvancedPanel as never, { global: { plugins: [i18n] } });
}

function lastNotify(wrapper: ReturnType<typeof mountPanel>): [string, string | undefined] {
  const events = wrapper.emitted('notify') as unknown[][] | undefined;
  expect(events?.length, '没有 emit notify').toBeTruthy();
  const last = events![events!.length - 1]!;
  return [String(last[0]), last[1] as string | undefined];
}

async function openUpdatesAndCheck(wrapper: ReturnType<typeof mountPanel>) {
  await flushPromises();
  await wrapper.find('[data-test="mx-advanced-row-updates"]').trigger('click');
  await flushPromises();
  const checkBtn = wrapper.findAll('button').find((b) => b.text().includes('立即检查'));
  expect(checkBtn, '找不到「立即检查」按钮').toBeTruthy();
  await checkBtn!.trigger('click');
  await flushPromises();
}

describe('#780 手机端「系统更新」：检查失败要给提示', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appVersion.value = '0.8.1';
    autoCheckUpdate.value = true;
    hasUpdate.value = false;
    latestVersion.value = '';
    releaseUrl.value = '';
    teams.value = [];
    updateSystemConfig.mockResolvedValue({ auto_check_update: true });
    getAuthConfig.mockResolvedValue({ enabled: false, token: '' });
  });

  it('后端回 ok=false：notify 用 error 语气给失败文案，不出现「已是最新版本」', async () => {
    checkUpdate.mockResolvedValueOnce({
      ok: false,
      has_update: false,
      current_version: '0.8.1',
      latest_version: '',
      release_url: '',
      release_notes: '',
      error_code: 'network_error',
      error: '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed',
    });
    const wrapper = mountPanel();

    await openUpdatesAndCheck(wrapper);

    const [message, tone] = lastNotify(wrapper);
    expect(tone).toBe('error');
    expect(message).toBe('检查更新失败，请稍后重试');
    // 行内副标题也是失败文案，不是「已是最新版本」
    expect(wrapper.text()).toContain('检查更新失败，请稍后重试');
    expect(wrapper.text()).not.toContain('已是最新版本');
  });

  it('检查成功且是最新：仍是「已是最新版本」+ 默认语气（回归保护）', async () => {
    checkUpdate.mockResolvedValueOnce({
      ok: true,
      has_update: false,
      current_version: '0.8.1',
      latest_version: '0.8.1',
      release_url: '',
      release_notes: '',
      error_code: '',
      error: '',
    });
    const wrapper = mountPanel();

    await openUpdatesAndCheck(wrapper);

    const [message, tone] = lastNotify(wrapper);
    expect(message).toBe('已是最新版本');
    expect(tone).toBeUndefined();
    expect(wrapper.text()).toContain('已是最新版本');
  });
});
