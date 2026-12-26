import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { readFileSync } from 'node:fs';
import { ref } from 'vue';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';

/**
 * #766：手机端主题图标口径对齐。
 *
 * 现象（截图 487）：暗色模式下「系统设置」右上角的主题快捷按钮画的是**月亮**，
 * 而会话页顶栏 / 任务页头部（`MobileThemeButton`）在同一状态下画的是**太阳**。
 *
 * 契约：
 * 1. 两处**同一个字形来源**（`MobileThemeGlyph`）：同为暗色 → 同一份太阳 svg；
 *    同为亮色 → 同一份月亮 svg（逐字节比 svg 内 markup，不是「差不多」）；
 * 2. 设置页那枚按 `resolved`（实际生效）出字形，不看 `mode`（手动 / 跟着系统都一样）；
 * 3. 「跟随系统」的信息不丢：仍留虚线边 + `__resolved` 标记（`data-resolved` = 实际生效）；
 * 4. 防再漂：两个组件都从 `MobileThemeGlyph` 取字形，谁也不许自己内联日月 path。
 */

const isDark = ref(true);
const toggle = vi.fn();

vi.mock('../composables/useMobileTheme', () => ({
  useMobileTheme: () => ({ isDark, toggle }),
}));

const MobileThemeButton = (await import('../components/MobileThemeButton.vue')).default;
const SettingsThemeShortcut = (await import('../components/settings/SettingsThemeShortcut.vue')).default;

function makeI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
}

function mountButton(dark: boolean) {
  isDark.value = dark;
  return mount(MobileThemeButton, { global: { plugins: [makeI18n()] } });
}

function mountShortcut(props: { mode: 'light' | 'dark' | 'system'; resolved: 'light' | 'dark' }) {
  return mount(SettingsThemeShortcut, { props: { ...props, label: 'x' } });
}

/** svg 的「画了什么」：去掉调用方加的 class，只留 viewBox + 内部 markup。 */
function shapeOf(svg: ReturnType<ReturnType<typeof mount>['find']>) {
  return { viewBox: svg.attributes('viewBox'), inner: (svg.element as unknown as Element).innerHTML };
}

describe('#766 主题图标口径对齐（设置页 ↔ MobileThemeButton）', () => {
  it('暗色：设置页与其它页面是同一份太阳（svg 内 markup 逐字节一致）', () => {
    const fromButton = mountButton(true).find('svg');
    const fromSettings = mountShortcut({ mode: 'dark', resolved: 'dark' }).find('svg');

    expect(fromSettings.attributes('data-icon')).toBe('sun');
    expect(fromButton.attributes('data-icon')).toBe('sun');
    expect(shapeOf(fromSettings)).toEqual(shapeOf(fromButton));
  });

  it('亮色：设置页与其它页面是同一份月亮', () => {
    const fromButton = mountButton(false).find('svg');
    const fromSettings = mountShortcut({ mode: 'light', resolved: 'light' }).find('svg');

    expect(fromSettings.attributes('data-icon')).toBe('moon');
    expect(fromButton.attributes('data-icon')).toBe('moon');
    expect(shapeOf(fromSettings)).toEqual(shapeOf(fromButton));
  });

  it('太阳与月亮确实是两个字形（不是同一个图标换色）', () => {
    const sun = mountShortcut({ mode: 'dark', resolved: 'dark' }).find('svg');
    const moon = mountShortcut({ mode: 'light', resolved: 'light' }).find('svg');

    expect((sun.element as unknown as Element).innerHTML).toContain('<circle'); // 太阳有日面圆
    expect((sun.element as unknown as Element).innerHTML).toContain('M12 3v2.2'); // 与光芒射线
    expect((moon.element as unknown as Element).innerHTML).not.toContain('<circle');
  });

  it('两个字形的内容是钉死的（太阳 = 日面圆 + 8 道光芒，月亮 = 特定 path）', () => {
    const sun = mountShortcut({ mode: 'dark', resolved: 'dark' }).find('svg');
    const moon = mountShortcut({ mode: 'light', resolved: 'light' }).find('svg');

    expect(sun.find('circle').attributes('r')).toBe('4.2');
    expect(sun.findAll('path')).toHaveLength(1);
    expect(sun.find('path').attributes('d')).toBe(
      'M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6',
    );
    expect(moon.findAll('path')).toHaveLength(1);
    expect(moon.find('path').attributes('d')).toBe('M20 14.2A8.2 8.2 0 0 1 9.8 4a8.6 8.6 0 1 0 10.2 10.2z');
  });

  it('设置页字形只看 resolved：跟随系统时也跟实际生效的那一档一致', () => {
    const sysDark = mountShortcut({ mode: 'system', resolved: 'dark' });
    const sysLight = mountShortcut({ mode: 'system', resolved: 'light' });

    expect(shapeOf(sysDark.find('svg'))).toEqual(shapeOf(mountButton(true).find('svg')));
    expect(shapeOf(sysLight.find('svg'))).toEqual(shapeOf(mountButton(false).find('svg')));
  });

  it('「跟随系统」信息不丢：虚线边 + 实际生效标记跟着 resolved 走', () => {
    const sys = mountShortcut({ mode: 'system', resolved: 'light' });
    expect(sys.classes()).toContain('is-system');
    expect(sys.find('.mx-theme-shortcut__resolved').attributes('data-resolved')).toBe('light');

    const manual = mountShortcut({ mode: 'light', resolved: 'light' });
    expect(manual.classes()).not.toContain('is-system');
    expect(manual.find('.mx-theme-shortcut__resolved').exists()).toBe(false);
  });

  it('两处都从 MobileThemeGlyph 取字形，不各自内联日月 path（防再漂）', () => {
    const sources = [
      'src/mobile/components/MobileThemeButton.vue',
      'src/mobile/components/settings/SettingsThemeShortcut.vue',
    ].map((file) => readFileSync(file, 'utf8'));

    for (const source of sources) {
      expect(source).toContain("import MobileThemeGlyph from");
      expect(source).toContain('<MobileThemeGlyph');
      expect(source).not.toContain('M20 14.2A8.2 8.2'); // 月亮 path 不许再抄一份
      expect(source).not.toContain('M12 3v2.2'); // 太阳射线也不许
    }
  });
});
