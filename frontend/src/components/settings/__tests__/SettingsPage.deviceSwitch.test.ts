// #543：PC 设置页的「切换到手机版」入口（方案 §4.2）。
//
// 判据着力点：**必须是普通 `<a href="/?view=mobile">` 整页导航**，不能是 `router.push` /
// `location.assign` 之类的脚本跳转 —— 设备切换靠后端 `?view=` 写 Cookie 再 302 回干净 `/`，
// 脚本跳转会绕过这条链路（也绕开了 PWA standalone 场景下唯一可用的导航方式）。
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  return shallowMount(SettingsPage, {
    global: {
      plugins: [i18n],
      stubs: { SettingsNavSidebar: false },
    },
  });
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

  it('点击切换到手机版时弹出确认框，确认链接指向 `/?view=mobile`，不调 router.push', async () => {
    const wrapper = mountPage();
    const link = wrapper.find('a[href="/?view=mobile"]');

    expect(wrapper.findComponent({ name: 'ConfirmDialog' }).props('open')).toBe(false);
    await link.trigger('click');

    expect(push).not.toHaveBeenCalled();
    const dialog = wrapper.findComponent({ name: 'ConfirmDialog' });
    expect(dialog.props('open')).toBe(true);
    expect(dialog.props('confirmHref')).toBe('/?view=mobile');
    expect(dialog.props('message')).toContain('确认切换到手机版页面');
  });

  it('设备切换入口弱化在侧栏底部，头部动作区只保留返回按钮', () => {
    const wrapper = mountPage();
    const actions = wrapper.find('.settings-head-actions');

    expect(actions.exists()).toBe(true);
    expect(actions.find('a[href="/?view=mobile"]').exists()).toBe(false);
    expect(actions.find('button.secondary-button').exists()).toBe(true);
    expect(wrapper.find('.sidebar-footer a[href="/?view=mobile"]').exists()).toBe(true);
  });
});

// #547：Tauri 桌面壳里**不渲染**这个入口 —— 壳不经后端 `/` 分流，点它切不了端。
// 判据分两侧（缺一侧就是只测了自己想看到的那一半）：app 模式不渲染 / web 模式仍渲染。
type GlobalWithTauri = typeof globalThis & {
  window: Window & { __TAURI_INTERNALS__?: unknown };
};

function setAppMode(enabled: boolean): void {
  const w = (globalThis as unknown as GlobalWithTauri).window;
  const target = w as unknown as Record<string, unknown>;
  if (enabled) {
    // Tauri 注入的是一个对象（一组 IPC 函数），这里只要有这个 key 即可 ——
    // `isTauri()` 的判据就是 `'__TAURI_INTERNALS__' in window`。
    target.__TAURI_INTERNALS__ = { invoke: () => undefined };
  } else {
    delete target.__TAURI_INTERNALS__;
  }
}

afterEach(() => {
  setAppMode(false);
});

describe('#547 Tauri 壳内不渲染设备切换入口', () => {
  it('app 模式：不渲染 `/?view=mobile` 入口', () => {
    setAppMode(true);

    const wrapper = mountPage();

    expect(wrapper.find('a[href="/?view=mobile"]').exists()).toBe(false);
    // 反向对照：同一份 fixture 下头部动作区与「返回」按钮还在，
    // 证明「没找到链接」不是整块头部/整个页面没渲染。
    const actions = wrapper.find('.settings-head-actions');
    expect(actions.exists()).toBe(true);
    expect(actions.find('button.secondary-button').exists()).toBe(true);
  });

  it('web 模式（无 Tauri 标记）：仍然渲染该入口（既有行为不变）', () => {
    setAppMode(false);

    const wrapper = mountPage();

    const link = wrapper.find('a[href="/?view=mobile"]');
    expect(link.exists()).toBe(true);
    expect(link.text()).toContain('切换到手机版');
  });
});
