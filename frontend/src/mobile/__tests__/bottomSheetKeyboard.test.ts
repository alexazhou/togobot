import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MobileBottomSheet from '../components/MobileBottomSheet.vue';
import MobileNewRoomSheet from '../components/MobileNewRoomSheet.vue';
import i18n from '../../i18n';
import { createTeamRoom } from '../../api';
import type { AgentInfo } from '../../types';

/**
 * #638：手机端底部弹层要被软键盘「看见」。
 *
 * 复现的现场（Operator 截图 #383）：iOS 弹键盘时布局视口不缩、只有 visualViewport 缩，
 * `.mx-sheet{position:fixed;inset:0;justify-content:flex-end}` 的面板整块落到键盘后面
 * —— 新建聊天室的输入框只露半行、成员与提交按钮点不到。
 *
 * 判据（与手机端各页面同一套 `useKeyboardViewport` 口径）：
 * 1. 键盘弹起 → 弹层根元素写 `--mx-vv-height`（可见区高度）+ `--mx-composer-inset-bottom: 0px`；
 *    收起 → 两个变量都移除（回落到 100%，原布局不变）；
 * 2. iOS PWA 真机坑（innerHeight 随键盘同缩 + 外层文档被顶偏）同样能识别并拉回 (0, 0)；
 * 3. 弹层是「挂载时键盘已开」也能立刻同步（不依赖随后的事件）；
 * 4. 新建聊天室在键盘态下可输入、勾选成员、提交（表单链路真跑）；
 * 5. 样式层：`.mx-sheet` 高度跟随 `--mx-vv-height` 且回退 100%；面板不得超过可见区。
 */
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  createTeamRoom: vi.fn().mockResolvedValue({ room_name: '新房间' }),
}));

const agents: AgentInfo[] = [
  { id: 6, name: 'mock_dev', i18n: { 'zh-CN': { display_name: '小马哥' } }, model: 'primary@system', status: 'active' },
  { id: 8, name: 'gtsp_test', i18n: { 'zh-CN': { display_name: 'gtsp 测试' } }, model: 'primary@system', status: 'active' },
];

interface FakeViewport {
  height: number;
  scale: number;
  offsetTop: number;
  pageTop: number;
  addEventListener: (type: string, handler: () => void) => void;
  removeEventListener: (type: string, handler: () => void) => void;
}

function installViewport(initialHeight: number): {
  viewport: FakeViewport;
  listeners: Map<string, Set<() => void>>;
  fire: (type: string) => void;
} {
  const listeners = new Map<string, Set<() => void>>();
  const viewport: FakeViewport = {
    height: initialHeight,
    scale: 1,
    offsetTop: 0,
    pageTop: 0,
    addEventListener: (type, handler) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(handler);
    },
    removeEventListener: (type, handler) => {
      listeners.get(type)?.delete(handler);
    },
  };
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  return {
    viewport,
    listeners,
    fire: (type) => {
      for (const handler of listeners.get(type) ?? []) handler();
    },
  };
}

function mountSheet() {
  return mount(MobileBottomSheet, {
    props: { title: '新建聊天室' },
    slots: { default: '<p class="sheet-body">正文</p>' },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
}

function mountNewRoomSheet() {
  return mount(MobileNewRoomSheet, {
    props: { teamId: 2, agents },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
}

const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');

function setInnerHeight(value: number): void {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value });
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  Reflect.deleteProperty(window, 'visualViewport');
  if (originalInnerHeight) {
    Object.defineProperty(window, 'innerHeight', originalInnerHeight);
  } else {
    Reflect.deleteProperty(window, 'innerHeight');
  }
});

describe('底部弹层感知软键盘（#638）', () => {
  it('键盘弹起写 --mx-vv-height（在 .mx-sheet 根元素上），收起后清除、卸载摘监听', () => {
    setInnerHeight(896);
    const { viewport, listeners, fire } = installViewport(896);
    const wrapper = mountSheet();
    const sheet = wrapper.find('.mx-sheet').element as HTMLElement;

    expect(listeners.has('resize')).toBe(true);
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('');

    // iOS：布局视口不变（innerHeight 896），只有 visualViewport 缩到 480（键盘占 416px）。
    viewport.height = 480;
    fire('resize');

    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('480px');
    // 键盘已盖住 home indicator：面板底部安全区压 0（与聊天输入条同一口径）。
    expect(sheet.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('0px');

    // 键盘收起：两个变量都移除，弹层回到 100% 高度（原常态布局）。
    viewport.height = 896;
    fire('resize');
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('');
    expect(sheet.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('');

    wrapper.unmount();
    expect(listeners.get('resize')?.size ?? 0).toBe(0);
  });

  it('同高度动画帧不重复写变量；键盘切换（480 → 320）要跟着改', () => {
    setInnerHeight(896);
    const { viewport, fire } = installViewport(896);
    const wrapper = mountSheet();
    const sheet = wrapper.find('.mx-sheet').element as HTMLElement;
    const setSpy = vi.spyOn(sheet.style, 'setProperty');

    viewport.height = 480;
    fire('resize');
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('480px');

    // 键盘动画帧 / 切换过程中同一高度再来事件：不重写（防抖，与 #533 同口径）。
    fire('resize');
    fire('scroll');
    expect(setSpy).toHaveBeenCalledTimes(2);

    viewport.height = 320;
    fire('resize');
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('320px');

    wrapper.unmount();
  });

  it('iOS PWA 真机坑：innerHeight 随键盘同缩（896→480）+ 外层被顶偏时仍识别，并复位 scroll', () => {
    const { viewport, fire } = installViewport(896);
    const origClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'offsetHeight');
    setInnerHeight(896);
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
    // 真机读数：clientHeight 848 / offsetHeight 896（布局高度不随键盘缩）。
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => 848 });
    Object.defineProperty(document.documentElement, 'offsetHeight', { configurable: true, get: () => 896 });
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
      viewport.offsetTop = 0;
      viewport.pageTop = 0;
    });

    try {
      const wrapper = mountSheet();
      const sheet = wrapper.find('.mx-sheet').element as HTMLElement;

      // 键盘弹起：innerHeight 与 visualViewport.height 一起缩到 480，WebKit 把外层滚偏。
      setInnerHeight(480);
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 416 });
      viewport.height = 480;
      viewport.offsetTop = 368;
      viewport.pageTop = 416;
      fire('resize');

      expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('480px');
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

      // 后续帧高度不变但外层再次被滚偏：不重写变量，仍要拉回 (0, 0)。
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 120 });
      viewport.pageTop = 120;
      fire('scroll');
      expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('480px');
      expect(scrollToSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

      // 收起：清变量恢复全屏。
      setInnerHeight(896);
      viewport.height = 896;
      fire('resize');
      expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('');

      wrapper.unmount();
    } finally {
      scrollToSpy.mockRestore();
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
      if (origClientHeight) Object.defineProperty(document.documentElement, 'clientHeight', origClientHeight);
      else Reflect.deleteProperty(document.documentElement, 'clientHeight');
      if (origOffsetHeight) Object.defineProperty(document.documentElement, 'offsetHeight', origOffsetHeight);
      else Reflect.deleteProperty(document.documentElement, 'offsetHeight');
    }
  });

  it('双指放大（scale > 1）不误判成键盘；无 visualViewport 环境不报错', () => {
    setInnerHeight(896);
    const { viewport, fire } = installViewport(896);
    const wrapper = mountSheet();
    const sheet = wrapper.find('.mx-sheet').element as HTMLElement;

    viewport.scale = 2;
    viewport.height = 426;
    fire('resize');
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('');
    wrapper.unmount();

    // 没有 visualViewport（桌面浏览器 / 旧 WebView）：挂载与卸载都不能抛。
    Reflect.deleteProperty(window, 'visualViewport');
    const noVv = mountSheet();
    expect(noVv.find('.mx-sheet').exists()).toBe(true);
    expect(() => noVv.unmount()).not.toThrow();
  });

  it('弹层打开时键盘已弹起：挂载即同步，不等下一个 resize', () => {
    setInnerHeight(896);
    installViewport(480);
    const wrapper = mountSheet();
    const sheet = wrapper.find('.mx-sheet').element as HTMLElement;
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('480px');
    wrapper.unmount();
  });

  it('新建聊天室弹层在键盘态下可输入、勾选成员并提交创建（表单链路真跑）', async () => {
    setInnerHeight(896);
    const { viewport, fire } = installViewport(896);
    const wrapper = mountNewRoomSheet();
    await flushPromises();
    const sheet = wrapper.find('.mx-sheet').element as HTMLElement;

    // 聚焦房间名称输入框 → 键盘弹起
    viewport.height = 480;
    fire('resize');
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('480px');

    // 输入名称 + 勾选成员
    await wrapper.find('.mx-sheet__input').setValue('项目讨论');
    const memberButtons = wrapper.findAll('.mx-sheet__member');
    expect(memberButtons.length).toBeGreaterThan(0);
    await memberButtons[0].trigger('click');

    const submit = wrapper.find('.mx-sheet__submit');
    expect((submit.element as HTMLButtonElement).disabled).toBe(false);

    await submit.trigger('click');
    await flushPromises();

    expect(createTeamRoom).toHaveBeenCalledWith(2, { name: '项目讨论', agent_ids: [6] });
    expect(wrapper.emitted('created')).toHaveLength(1);
    expect(wrapper.emitted('created')![0]).toEqual(['新房间']);

    viewport.height = 896;
    fire('resize');
    expect(sheet.style.getPropertyValue('--mx-vv-height')).toBe('');
    wrapper.unmount();
  });
});

describe('弹层键盘态的样式判据（#638）', () => {
  // vitest 的工作目录是 frontend/（与 higTouchTargets.test.ts 同一手法：相对路径直接读 SFC）。
  const sheetSource = readFileSync('src/mobile/components/MobileBottomSheet.vue', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  it('.mx-sheet 高度跟随 --mx-vv-height，无键盘时回退 100%（原 inset:0 铺满不变）', () => {
    expect(sheetSource).toMatch(/\.mx-sheet\s*\{[^}]*height:\s*var\(--mx-vv-height,\s*100%\)/);
  });

  it('.mx-sheet__panel 不超过可见区（min(82vh, 100%)），底部安全区在键盘态压 0', () => {
    expect(sheetSource).toMatch(/\.mx-sheet__panel\s*\{[^}]*max-height:\s*min\(82vh,\s*100%\)/);
    expect(sheetSource).toMatch(
      /\.mx-sheet__panel\s*\{[^}]*padding:[^;]*var\(--mx-composer-inset-bottom,\s*var\(--mx-safe-bottom\)\)/,
    );
  });
});
