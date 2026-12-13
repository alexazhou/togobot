// #543：PC 设置页的「切换到手机版」入口（方案 §4.2）。
//
// 判据着力点：**必须是普通 `<a href="/?view=mobile">` 整页导航**，不能是 `router.push` /
// `location.assign` 之类的脚本跳转 —— 设备切换靠后端 `?view=` 写 Cookie 再 302 回干净 `/`，
// 脚本跳转会绕过这条链路（也绕开了 PWA standalone 场景下唯一可用的导航方式）。
import { describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import en from '../../../locales/en.json';

const push = vi.fn();

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useRoute: () => ({ params: { teamId: '2', section: 'appearance' }, query: {} }),
    useRouter: () => ({ push, replace: vi.fn().mockResolvedValue(undefined) }),
  };
});

vi.mock('../../../api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAgents: vi.fn().mockResolvedValue([]), getTokenUsage: vi.fn() };
});

vi.mock('../../../api/stats', () => ({ getTokenUsage: vi.fn() }));

const SettingsPage = (await import('../../../pages/SettingsPage.vue')).default;

function mountPage(locale: 'zh-CN' | 'en' = 'zh-CN') {
  const i18n = createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
  return shallowMount(SettingsPage, { global: { plugins: [i18n] } });
}

describe('#543 PC 设置页设备切换入口', () => {
  it('头部有普通 `<a href="/?view=mobile">`，文案可读', () => {
    const wrapper = mountPage();
    const link = wrapper.find('a[href="/?view=mobile"]');

    expect(link.exists()).toBe(true);
    expect(link.element.tagName).toBe('A');
    expect(link.text()).toContain('切换到手机版');
  });

  it('英文界面同样有文案（不是把 key 原样渲染出来）', () => {
    const wrapper = mountPage('en');
    const link = wrapper.find('a[href="/?view=mobile"]');

    expect(link.exists()).toBe(true);
    expect(link.text()).toContain('Switch to mobile');
    expect(link.text()).not.toContain('settings.deviceSwitch');
  });

  it('入口不拦截点击（不调 router.push，交给浏览器整页导航）', async () => {
    const wrapper = mountPage();
    const link = wrapper.find('a[href="/?view=mobile"]');

    await link.trigger('click');

    expect(push).not.toHaveBeenCalled();
  });

  it('返回按钮仍在同一个头部动作区里（没有把原有按钮挤掉）', () => {
    const wrapper = mountPage();
    const actions = wrapper.find('.settings-head-actions');

    expect(actions.exists()).toBe(true);
    expect(actions.find('a[href="/?view=mobile"]').exists()).toBe(true);
    expect(actions.find('button.secondary-button').exists()).toBe(true);
  });
});
