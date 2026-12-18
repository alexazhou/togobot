/**
 * #629 守护：手机端全局错误弹窗不得溢出屏幕。
 *
 * 根因（WebKit 414×896 实测，content-box）：`mobile.css` **没有** `* { box-sizing: border-box }`
 * 重置（PC 的 `style.css` 有），而 `GlobalToastOverlay` 双端共用 → `.global-error-toast` 的
 * `width: min(392px, calc(100vw - 16px))` 只算内容盒宽，加上 15px×2 内边距与 1px×2 描边
 * 实宽 424px；层只钉 `right: 8px`，左边缘于是落到 -18px，标题 / URL / 错误详情行首被裁。
 * 另一条：`position: fixed` 与 `100vw` 都以**布局视口**为基准，iOS 放大/平移后可视视口
 * 变成布局视口的一块子矩形，钉在布局视口右上角的弹窗会落到可视区之外。
 *
 * 判据（happy-dom 无布局引擎，几何 rect 在真 WebKit/Chrome 里实测；这里守的是可观察的
 * 「样式声明」与「脚本接线」这两段因果链）：
 *  ① `.global-error-toast` 自声明 `box-sizing: border-box`（不再隐式依赖全局重置）；
 *  ② 可视视口 ≠ 布局视口时层挂 `--visual` 类，并用 `visualViewport` 的
 *     offsetLeft / offsetTop / width 把层钉进可视视口；层内弹窗宽度按层收边；
 *  ③ 可视视口 = 布局视口时**什么都不做**（不加类、不写内联样式）—— 桌面端/常态零回归；
 *  ④ 放大、平移（resize / scroll）时跟随更新，恢复未缩放后清掉；卸载时解除监听。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import i18n from '../i18n';
import GlobalToastOverlay from '../components/layout/GlobalToastOverlay.vue';
import { clearGlobalRequestError, globalRequestErrors } from '../appUiState';

function resolveSrcDir(): string {
  for (const candidate of [join(process.cwd(), 'src'), join(process.cwd(), 'frontend', 'src')]) {
    try {
      readFileSync(join(candidate, 'App.vue'), 'utf8');
      return candidate;
    } catch {
      /* 换下一个候选 */
    }
  }
  throw new Error('找不到 frontend/src 目录：请在 frontend/ 下运行 vitest');
}

const SRC_DIR = resolveSrcDir();
const overlaySource = readFileSync(
  join(SRC_DIR, 'components', 'layout', 'GlobalToastOverlay.vue'),
  'utf8',
);

/** 先剥掉 CSS 注释：注释里也会出现 `box-sizing: border-box` 这类字样，不剥会假绿。 */
function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 取某个选择器自己的规则块正文（匹配不到返回 null）。 */
function ruleBlock(source: string, selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(stripCssComments(source));
  return match ? match[1] : null;
}

describe('#629 全局错误弹窗的尺寸与可视视口适配（样式声明）', () => {
  it('弹窗自声明 border-box，不再隐式依赖两套全局重置', () => {
    const block = ruleBlock(overlaySource, '.global-error-toast');
    expect(block, '未找到 .global-error-toast 规则块').not.toBeNull();
    expect(block!).toMatch(/box-sizing\s*:\s*border-box/);
  });

  it('可视视口模式用 visualViewport 的 left/top/width 钉层，且层内弹窗按百分比收边', () => {
    const layerVisual = ruleBlock(overlaySource, '.global-error-toast-layer--visual');
    expect(layerVisual, '未找到 .global-error-toast-layer--visual 规则块').not.toBeNull();
    expect(layerVisual!).toMatch(/left\s*:\s*calc\(\s*var\(--toast-visual-left/);
    expect(layerVisual!).toMatch(/top\s*:\s*calc\(\s*var\(--toast-visual-top/);
    expect(layerVisual!).toMatch(/width\s*:\s*calc\(\s*var\(--toast-visual-width/);
    expect(layerVisual!).toMatch(/right\s*:\s*auto/);

    const toastVisual = ruleBlock(overlaySource, '.global-error-toast-layer--visual .global-error-toast');
    expect(toastVisual, '未找到可视视口模式下的弹窗规则块').not.toBeNull();
    expect(toastVisual!).toMatch(/width\s*:\s*min\(392px,\s*100%\)/);
  });
});

interface ViewportStub {
  width: number;
  height: number;
  offsetLeft: number;
  offsetTop: number;
  scale: number;
  listeners: Map<string, Set<() => void>>;
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
  emit: (type: string) => void;
}

function createViewport(init: { width: number; height?: number; offsetLeft?: number; offsetTop?: number; scale?: number }): ViewportStub {
  const listeners = new Map<string, Set<() => void>>();
  const stub: ViewportStub = {
    width: init.width,
    height: init.height ?? 800,
    offsetLeft: init.offsetLeft ?? 0,
    offsetTop: init.offsetTop ?? 0,
    scale: init.scale ?? 1,
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      listeners.get(type)?.forEach((fn) => fn());
    },
  };
  return stub;
}

function installViewport(stub: ViewportStub): void {
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: stub });
}

function layoutViewportWidth(): number {
  return document.documentElement.clientWidth || window.innerWidth;
}

let wrapper: VueWrapper | null = null;

function mountOverlay(): VueWrapper {
  globalRequestErrors.value = [{
    id: 1,
    title: '请求失败',
    path: 'http://192.168.31.23:8181/rooms/50/messages/send.json',
    statusCode: 400,
    detail: "sender_id '-1' is not an agent of room 'xiao_mei_小马哥@软件研发团队'",
    autoDismissMs: null,
    dismissAt: null,
    countdownDelayMs: 0,
  }];
  wrapper = mount(GlobalToastOverlay, {
    global: { plugins: [i18n] },
    attachTo: document.body,
  });
  return wrapper;
}

function layerElement(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>('.global-error-toast-layer');
  expect(el, '未渲染出错误提示层').not.toBeNull();
  return el!;
}

function visualVars(el: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['--toast-visual-left', '--toast-visual-top', '--toast-visual-width']) {
    const value = el.style.getPropertyValue(name);
    if (value) out[name] = value;
  }
  return out;
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  clearGlobalRequestError();
  Reflect.deleteProperty(window, 'visualViewport');
});

describe('#629 全局错误弹窗的可视视口脚本接线', () => {
  it('可视视口 = 布局视口时（常态 / 桌面端）：不加类、不写内联样式', async () => {
    const viewport = createViewport({ width: layoutViewportWidth(), height: 800, scale: 1 });
    installViewport(viewport);

    mountOverlay();
    await nextTick();
    const layer = layerElement();
    expect(layer.classList.contains('global-error-toast-layer--visual')).toBe(false);
    expect(visualVars(layer)).toEqual({});

    // 常态下 resize 事件也不应让它凭空挂上可视视口样式。
    viewport.emit('resize');
    await nextTick();
    expect(layer.classList.contains('global-error-toast-layer--visual')).toBe(false);
    expect(visualVars(layer)).toEqual({});
  });

  it('被放大（视觉视口缩小 / 平移）时：钉进可视视口并跟随可视视口的读数', async () => {
    const viewport = createViewport({ width: 331, height: 716, offsetLeft: 83, offsetTop: 20, scale: 1.25 });
    installViewport(viewport);

    mountOverlay();
    await nextTick();
    const layer = layerElement();
    expect(layer.classList.contains('global-error-toast-layer--visual')).toBe(true);
    expect(visualVars(layer)).toEqual({
      '--toast-visual-left': '83px',
      '--toast-visual-top': '20px',
      '--toast-visual-width': '331px',
    });

    // 平移 / 视口继续变化：读数改了就要跟上（resize 与 scroll 两条事件都要接）。
    viewport.offsetLeft = 120;
    viewport.offsetTop = 40;
    viewport.emit('scroll');
    await nextTick();
    expect(visualVars(layer)).toEqual({
      '--toast-visual-left': '120px',
      '--toast-visual-top': '40px',
      '--toast-visual-width': '331px',
    });

    viewport.width = 300;
    viewport.emit('resize');
    await nextTick();
    expect(visualVars(layer)['--toast-visual-width']).toBe('300px');
  });

  it('缩回未缩放（scale 1 / 无偏移 / 宽度回到布局宽）后：类与内联样式都被清掉', async () => {
    const viewport = createViewport({ width: 331, height: 716, offsetLeft: 83, scale: 1.25 });
    installViewport(viewport);

    mountOverlay();
    await nextTick();
    const layer = layerElement();
    expect(layer.classList.contains('global-error-toast-layer--visual')).toBe(true);

    viewport.width = layoutViewportWidth();
    viewport.offsetLeft = 0;
    viewport.offsetTop = 0;
    viewport.scale = 1;
    viewport.emit('resize');
    await nextTick();
    expect(layer.classList.contains('global-error-toast-layer--visual')).toBe(false);
    expect(visualVars(layer)).toEqual({});
  });

  it('卸载时解除 visualViewport 监听（不留脏回调）', () => {
    const viewport = createViewport({ width: 331, height: 716, offsetLeft: 83, scale: 1.25 });
    installViewport(viewport);

    const mounted = mountOverlay();
    expect(viewport.listeners.get('resize')?.size ?? 0).toBeGreaterThan(0);
    expect(viewport.listeners.get('scroll')?.size ?? 0).toBeGreaterThan(0);

    mounted.unmount();
    wrapper = null;
    expect(viewport.listeners.get('resize')?.size ?? 0).toBe(0);
    expect(viewport.listeners.get('scroll')?.size ?? 0).toBe(0);
  });
});
