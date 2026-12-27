import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MobileMessageList from '../components/chat/MobileMessageList.vue';
import i18n from '../../i18n';
import {
  FakeResizeObserver,
  installFakeResizeObserver,
  triggerLastResizeObserver,
} from '../../__tests__/testMocks';
import type { MessageInfo } from '../../types';

/**
 * #774：列表**自身可视高度**变了（输入条多行自动长高、图片预览条/待读浮层/失败条出现、
 * 地址栏/旋屏改可视区）之后，原本贴底的人要重新贴回底部。
 *
 * 真页面读数（393×852，无锚定等价 iOS Safari；修前）：
 * - 贴底时在输入框里敲 6 行文字：输入条 48 → 130、列表可视高度 739 → 653（−82px），
 *   `scrollTop` 原地不动 ⇒ `dist = 82`（最后一条被裁掉），且此后再无任何贴底动作；
 * - 可视高度 852 → 700（−152px）：`ch` 735 → 583、`dist = 156`，同样没人管；
 * - 翻历史时（`dist = 6001`）变矮 → `scrollTop` 不动（正确，不许被拉走）。
 * PC 侧同一件事由 `useResizeObserver(streamRef)` 覆盖（`2777ffb1`），手机端此前只有软键盘回调滚过一次。
 *
 * 判据与 #641 同源（「变化**之前**是否贴底」），只是把高度差换成**视口**高度差：
 * 变化前距底 = `scrollHeight − scrollTop − 上次可视高度`；≤ `NEAR_BOTTOM_PX`(96) 才跟随。
 */
const CLIENT_HEIGHT = 735;
/** 末页（20 条纯文字）内容高度（room 40 真页面实测 scrollHeight）。 */
const CONTENT_HEIGHT = 12736;
/** 输入条多行长高把列表挤掉的量（真页面实测 82px）。 */
const COMPOSER_GROWTH = 82;
/** 可视区 852 → 700 时列表少掉的高度（真页面实测 152px）。 */
const VIEWPORT_SHRINK = 152;

function message(dbId: number): MessageInfo {
  return {
    db_id: dbId,
    sender_id: 3,
    sender_display_name: '小马哥',
    content: `消息 ${dbId}`,
    time: '2026-12-19 16:00:00',
    seq: dbId,
    insert_immediately: false,
  };
}

function page(count: number): MessageInfo[] {
  return Array.from({ length: count }, (_, index) => message(index + 1));
}

const stubs = {
  MarkdownContent: { props: ['content'], template: '<div class="md">{{ content }}</div>' },
};

async function mountList(nextProps: Record<string, unknown>) {
  const wrapper = mount(MobileMessageList, {
    props: nextProps as never,
    global: { plugins: [i18n], stubs },
  });
  await flushPromises();
  return wrapper;
}

/**
 * 滚动几何桩：`scrollHeight` 固定、`clientHeight` 可改（模拟列表可视高度变化），
 * `scrollTo` 按浏览器语义把 top 夹到 `[0, scrollHeight − clientHeight]`。
 */
function attachMetrics(viewport: HTMLElement, options: { scrollTop: number }) {
  let clientHeight = CLIENT_HEIGHT;
  let contentHeight = CONTENT_HEIGHT;
  let scrollTop = options.scrollTop;
  Object.defineProperty(viewport, 'scrollHeight', {
    configurable: true,
    get: () => contentHeight,
  });
  Object.defineProperty(viewport, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(viewport, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  const scrollTo = vi.fn((scrollOptions: ScrollToOptions) => {
    const max = Math.max(0, contentHeight - clientHeight);
    const top = typeof scrollOptions.top === 'number' ? scrollOptions.top : scrollTop;
    scrollTop = Math.min(Math.max(top, 0), max);
  });
  viewport.scrollTo = scrollTo as unknown as typeof viewport.scrollTo;
  scrollTo.mockClear();
  return {
    scrollTo,
    setClientHeight: (next: number) => {
      clientHeight = next;
    },
    growContent: (delta: number) => {
      contentHeight += delta;
    },
    getScrollTop: () => scrollTop,
    distanceToBottom: () => contentHeight - scrollTop - clientHeight,
  };
}

/**
 * 触发**视口**观察器（`MobileMessageList` 里在 `onMounted` 用 `createResizeObserver` 建的第一个）。
 * 内容观察器仍是最后一个（现有用例的 `triggerLastResizeObserver()` 指的就是它）。
 */
function triggerViewportObserver(): void {
  // 每挂载一个列表固定新增 2 个观察器：先是在 `onMounted` 里建的视口观察器，后是内容观察器
  // （现有用例的 `triggerLastResizeObserver()` 指的就是后者）。
  expect(FakeResizeObserver.instances.length % 2).toBe(0);
  const instances = FakeResizeObserver.instances;
  instances[instances.length - 2].trigger();
}

/** 装几何桩 → 触发一次（每次触发等价「浏览器报了一次尺寸」）。 */
async function setupAtBottom() {
  const wrapper = await mountList({ messages: page(20) });
  const viewport = wrapper.find('.mx-stream').element as HTMLElement;
  const metrics = attachMetrics(viewport, {
    scrollTop: CONTENT_HEIGHT - CLIENT_HEIGHT,
  });
  // 观察器启动后的第一次通知只记基线（不滚）。
  triggerViewportObserver();
  await flushPromises();
  expect(metrics.scrollTo).not.toHaveBeenCalled();
  return { wrapper, metrics };
}

beforeEach(() => {
  document.body.innerHTML = '';
  installFakeResizeObserver();
});

describe('#774 列表可视高度变化后，原本贴底的人重新贴底', () => {
  it('贴底时输入条多行长高（列表 735 → 653）：仍贴着底，最后一条不被裁掉', async () => {
    const { wrapper, metrics } = await setupAtBottom();
    expect(metrics.distanceToBottom()).toBe(0);

    metrics.setClientHeight(CLIENT_HEIGHT - COMPOSER_GROWTH); // 输入 6 行：48 → 130
    triggerViewportObserver();
    await flushPromises();

    expect(metrics.scrollTo).toHaveBeenCalled();
    expect(metrics.distanceToBottom()).toBe(0);
    expect(metrics.getScrollTop()).toBe(CONTENT_HEIGHT - (CLIENT_HEIGHT - COMPOSER_GROWTH));
    wrapper.unmount();
  });

  it('贴底时可视区变小后再变回（852 → 700 → 852）：两段都贴着底', async () => {
    const { wrapper, metrics } = await setupAtBottom();

    metrics.setClientHeight(CLIENT_HEIGHT - VIEWPORT_SHRINK);
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.distanceToBottom()).toBe(0);

    // 键收回 / 地址栏复位：视口变高时同样要补到新的底部，不能只认「变矮」。
    metrics.setClientHeight(CLIENT_HEIGHT);
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.distanceToBottom()).toBe(0);
    expect(metrics.getScrollTop()).toBe(CONTENT_HEIGHT - CLIENT_HEIGHT);
    wrapper.unmount();
  });

  it('正在翻历史（变化前距底 6001px）：变矮、变高都一次都不许滚，阅读位置不动', async () => {
    const wrapper = await mountList({ messages: page(20) });
    const viewport = wrapper.find('.mx-stream').element as HTMLElement;
    const metrics = attachMetrics(viewport, { scrollTop: 6000 });
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.distanceToBottom()).toBe(CONTENT_HEIGHT - 6000 - CLIENT_HEIGHT);

    metrics.setClientHeight(CLIENT_HEIGHT - VIEWPORT_SHRINK);
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.getScrollTop()).toBe(6000);

    metrics.setClientHeight(CLIENT_HEIGHT);
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.getScrollTop()).toBe(6000);
    wrapper.unmount();
  });

  it('边界：变化前距底 96px 跟随、97px 不跟随（与 #641 的跟手阈值同源）', async () => {
    const sticky = await mountList({ messages: page(20) });
    const stickyViewport = sticky.find('.mx-stream').element as HTMLElement;
    const near = attachMetrics(stickyViewport, {
      scrollTop: CONTENT_HEIGHT - CLIENT_HEIGHT - 96,
    });
    triggerViewportObserver();
    await flushPromises();
    expect(near.distanceToBottom()).toBe(96);
    near.setClientHeight(CLIENT_HEIGHT - COMPOSER_GROWTH);
    triggerViewportObserver();
    await flushPromises();
    expect(near.scrollTo).toHaveBeenCalled();
    expect(near.distanceToBottom()).toBe(0);
    sticky.unmount();

    const reading = await mountList({ messages: page(20) });
    const readingViewport = reading.find('.mx-stream').element as HTMLElement;
    const far = attachMetrics(readingViewport, {
      scrollTop: CONTENT_HEIGHT - CLIENT_HEIGHT - 97,
    });
    triggerViewportObserver();
    await flushPromises();
    expect(far.distanceToBottom()).toBe(97);
    far.setClientHeight(CLIENT_HEIGHT - COMPOSER_GROWTH);
    triggerViewportObserver();
    await flushPromises();
    expect(far.scrollTo).not.toHaveBeenCalled();
    expect(far.getScrollTop()).toBe(CONTENT_HEIGHT - CLIENT_HEIGHT - 97);
    reading.unmount();
  });

  it('观察器第一次通知只记基线：挂载后先变矮，不该白滚一次', async () => {
    const wrapper = await mountList({ messages: page(20) });
    const viewport = wrapper.find('.mx-stream').element as HTMLElement;
    const metrics = attachMetrics(viewport, {
      scrollTop: CONTENT_HEIGHT - CLIENT_HEIGHT - 500,
    });
    // 还没报过基线：这次「变矮」不能被当成「变化」（浏览器报的是当前尺寸）。
    metrics.setClientHeight(CLIENT_HEIGHT - VIEWPORT_SHRINK);
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.scrollTo).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('尺寸通知但可视高度没变 → 不白滚一次', async () => {
    const { wrapper, metrics } = await setupAtBottom();

    triggerViewportObserver();
    await flushPromises();

    expect(metrics.scrollTo).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('与内容观察器共存：视口变化贴底之后，图片异步长高（#641）照样跟随', async () => {
    const { wrapper, metrics } = await setupAtBottom();
    // 内容观察器也先报一次基线（真实浏览器里两个观察器都从挂载起就会通知）。
    triggerLastResizeObserver();
    await flushPromises();
    expect(metrics.scrollTo).not.toHaveBeenCalled();

    metrics.setClientHeight(CLIENT_HEIGHT - COMPOSER_GROWTH);
    triggerViewportObserver();
    await flushPromises();
    expect(metrics.distanceToBottom()).toBe(0);

    // 图片 Blob 就位把内容顶高 520px（内容观察器，仍然是最后一个观察器）。
    metrics.growContent(520);
    triggerLastResizeObserver();
    await flushPromises();
    expect(metrics.distanceToBottom()).toBe(0);
    expect(metrics.getScrollTop()).toBe(CONTENT_HEIGHT + 520 - (CLIENT_HEIGHT - COMPOSER_GROWTH));
    wrapper.unmount();
  });
});
