import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MobileMessageList from '../components/chat/MobileMessageList.vue';
import i18n from '../../i18n';
import { installFakeResizeObserver, triggerLastResizeObserver } from '../../__tests__/testMocks';
import type { MessageInfo } from '../../types';

/**
 * #759：上翻加载更早一页（prepend）后，「内容异步长高」的观察器把阅读位置甩到底部。
 *
 * 成因：#641 的 `ResizeObserver` 用「`distanceToBottom() - grew ≤ NEAR_BOTTOM_PX(96)`」反推
 * 「长高之前是不是贴底」——这条等式只在**新增内容接在末尾**时成立（scrollTop 没动，新增高度全在距底里）。
 * 而 prepend 是**在头部插入**：`watch` 已经把 `scrollTop` 往下补了同样多（保住可视位置），
 * 此刻 `distanceToBottom()` 停在原位（用户在翻历史，距底很远），但 `grew` 是整页高度 ⇒
 * 相减变成负数，被误判成「贴底的人遇到长高」→ `scrollToBottom()` 把用户甩到底部。
 * 真页面读数（room 88，393×852，无锚定）：上翻到顶 sh 5325 → 加载更早一页后 sh 14197，
 * 期望 scrollTop 8872（保位），实测 scrollTop 13456 / dist 0（被甩到底）。
 *
 * 判据按「成对读数」写：
 *   1. prepend 后：一次都不许滚，scrollTop 钉在「按新增高度补过」的位置；
 *   2. prepend 之后回到贴底，图片异步就位长高 → 仍要贴回底部（不许因为豁免 prepend 而失灵）。
 */
const CLIENT_HEIGHT = 741;
/** 末页（20 条）占位态内容高度（room 88 实测 scrollHeight）。 */
const FIRST_PAGE_HEIGHT = 5325;
/** 更早一页（20 条）插进头部撑高的量（room 88 实测：sh 5325 → 14197）。 */
const OLDER_PAGE_GROWTH = 8872;
/** 图片就位后的长高量（#641 同一代表值）。 */
const IMAGE_GROWTH = 520;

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

function page(fromDbId: number, count: number): MessageInfo[] {
  return Array.from({ length: count }, (_, index) => message(fromDbId + index));
}

const stubs = {
  Teleport: true,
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
 * 装滚动几何：`scrollHeight` 随「已渲染条数是否超过首屏 20 条」变（进而模拟 prepend 后的 DOM 高度），
 * 并且可以再额外注入一段「图片就位」的长高。
 */
function attachMetrics(viewport: HTMLElement, options: { scrollTop: number }) {
  let imageGrowth = 0;
  let scrollTop = options.scrollTop;
  const scrollHeight = (): number => {
    const prepended = viewport.querySelectorAll('.mx-msg').length > 20;
    return FIRST_PAGE_HEIGHT + (prepended ? OLDER_PAGE_GROWTH : 0) + imageGrowth;
  };
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: scrollHeight });
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => CLIENT_HEIGHT });
  Object.defineProperty(viewport, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  const scrollTo = vi.fn((options_: ScrollToOptions) => {
    const max = Math.max(0, scrollHeight() - CLIENT_HEIGHT);
    const top = typeof options_.top === 'number' ? options_.top : scrollTop;
    scrollTop = Math.min(Math.max(top, 0), max);
  });
  viewport.scrollTo = scrollTo as unknown as typeof viewport.scrollTo;
  return {
    scrollTo,
    getScrollTop: () => scrollTop,
    distanceToBottom: () => scrollHeight() - scrollTop - CLIENT_HEIGHT,
    /** 模拟图片附件就位把内容顶高（内容异步长高）。 */
    growContent: (delta: number) => {
      imageGrowth += delta;
    },
  };
}

function prepended(): MessageInfo[] {
  return [...page(1, 20), ...page(101, 20)];
}

beforeEach(() => {
  document.body.innerHTML = '';
  installFakeResizeObserver();
});

describe('#759 prepend 后内容长高不许把读者甩到底', () => {
  it('上翻到顶加载更早一页（更早一页比当前页高一倍）→ 位置钉住，观察器不再滚', async () => {
    const wrapper = await mountList({ messages: page(101, 20), hasMoreHistory: true });
    const viewport = wrapper.find('.mx-stream').element as HTMLElement;
    const metrics = attachMetrics(viewport, { scrollTop: 0 });
    metrics.scrollTo.mockClear();

    // 观察器第一次通知只记基线（5325），不滚。
    triggerLastResizeObserver();
    await flushPromises();
    expect(metrics.scrollTo).not.toHaveBeenCalled();

    // 更早一页回来了：头部插入 20 条，DOM 高度 5325 → 14197。
    await wrapper.setProps({ messages: prepended() });
    await flushPromises();
    // 保位：scrollTop 按新增高度补到 8872（既有行为，见 chatMessageList.test.ts）。
    expect(metrics.getScrollTop()).toBe(OLDER_PAGE_GROWTH);

    // 浏览器紧接着把内容的高度变化通知给观察器（同一帧内、在保位之后）。
    triggerLastResizeObserver();
    await flushPromises();

    // 判据：这是「头部插入历史」不是「底部内容长高」——一次都不许滚，位置不许动。
    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.getScrollTop()).toBe(OLDER_PAGE_GROWTH);
    expect(metrics.distanceToBottom()).toBe(FIRST_PAGE_HEIGHT - CLIENT_HEIGHT);
  });

  it('prepend 之后回到贴底，图片就位再长高 → 仍重新贴回底部（跟随没有失灵）', async () => {
    const wrapper = await mountList({ messages: page(101, 20), hasMoreHistory: true });
    const viewport = wrapper.find('.mx-stream').element as HTMLElement;
    const metrics = attachMetrics(viewport, { scrollTop: 0 });
    metrics.scrollTo.mockClear();
    triggerLastResizeObserver();
    await flushPromises();

    await wrapper.setProps({ messages: prepended() });
    await flushPromises();
    triggerLastResizeObserver();
    await flushPromises();

    // 用户又滚回底部（贴底），随后图片附件就位把内容顶高 520px。
    viewport.scrollTop = FIRST_PAGE_HEIGHT + OLDER_PAGE_GROWTH - CLIENT_HEIGHT;
    metrics.scrollTo.mockClear();
    metrics.growContent(IMAGE_GROWTH);
    triggerLastResizeObserver();
    await flushPromises();

    expect(metrics.scrollTo).toHaveBeenCalled();
    expect(metrics.distanceToBottom()).toBe(0);
    expect(metrics.getScrollTop()).toBe(FIRST_PAGE_HEIGHT + OLDER_PAGE_GROWTH + IMAGE_GROWTH - CLIENT_HEIGHT);
  });
});
