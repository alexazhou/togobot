import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../../locales/zh-CN.json';
import en from '../../../locales/en.json';
import type { TokenUsageItem } from '../../../api/stats';
import TokenUsageTrendChart from '../tokenUsage/TokenUsageTrendChart.vue';

/**
 * #544：手机端趋势图的读数（tooltip）。
 *
 * 手机没有 hover，原实现只靠 `:hover` / `:focus-visible`，手指点击 `:focus-visible` 不成立；
 * 但触屏点击会带出 sticky `:hover`，读数**其实弹出来了** —— 真实病是**位置越界被卡片裁掉一半、
 * 而且点不掉**（BASE 实测 7 列全部上溢 54.9px、第 5 列还右溢 12.4px），不是「读不到」。
 * 判据钉在两条可观察行为上：
 * 1. 触屏点某一列 ⇒ 那一列 `is-active`（CSS 里 `is-active` 才显示读数），再点同一列收起；
 * 2. 鼠标指针 ⇒ 一概不激活（PC 走 CSS hover，本单不动它）；
 * 3. 点开之后位移变量被写进 style（夹取链路真的跑了，不是只加了个 class）。
 *
 * 几何本身（位移数值是否真的把框收进容器）在 `utils/__tests__/tipPlacement.test.ts`
 * 里用纯函数钉；这里只看「DOM 读数 → 夹取 → 写回样式」这段接线是否通。
 */

const ITEMS: TokenUsageItem[] = [
  { key: '2026-12-07', label: '2026-12-07', prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, count: 3, legacy_count: 0 },
  { key: '2026-12-08', label: '2026-12-08', prompt_tokens: 2000, completion_tokens: 900, total_tokens: 2900, count: 5, legacy_count: 0 },
  { key: '2026-12-09', label: '2026-12-09', prompt_tokens: 3000, completion_tokens: 700, total_tokens: 3700, count: 8, legacy_count: 0 },
];

const PLOT_RECT = { left: 0, right: 311, top: 100, bottom: 300, width: 311, height: 200, x: 0, y: 100, toJSON: () => ({}) };
// 中间那列的读数：宽 170 高 90，居中后右边到 370（超出 311）；顶在 60（高于绘图区上边 100）
const TIP_RECT = { left: 200, right: 370, top: 60, bottom: 150, width: 170, height: 90, x: 200, y: 60, toJSON: () => ({}) };

function mountChart(extraProps: { containTip?: boolean } = {}) {
  const i18n = createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
  return mount(TokenUsageTrendChart, {
    props: { items: ITEMS, maxAxisLabels: 5, ...extraProps },
    global: { plugins: [i18n] },
  });
}

type ChartWrapper = ReturnType<typeof mountChart>;

/** happy-dom 里 PointerEvent 的构造参数不可靠，这里直接补上 `pointerType`。 */
function dispatchPointer(el: Element, type: string, pointerType: string): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  el.dispatchEvent(event);
}

/** 手指点一下：pointerdown + pointerup + 等一次渲染。 */
async function tap(wrapper: ChartWrapper, el: Element): Promise<void> {
  dispatchPointer(el, 'pointerdown', 'touch');
  dispatchPointer(el, 'pointerup', 'touch');
  await wrapper.vm.$nextTick();
}

describe('#544 趋势图读数（触屏）', () => {
  let rectSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // happy-dom 不做布局，矩形恒为 0；这里按元素类型给假矩形，专门喂「右溢出 + 上溢出」这一档。
    // 提示框的假矩形会跟着已写入的 --tip-dx 平移，模拟真实 transform —— 这样「重复点开时是否
    // 拿未修正位置重算」才测得出来（不清零的实现会算出 0，等于越点越跑）。
    rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('token-chart__plot')) {
        return PLOT_RECT as unknown as DOMRect;
      }
      const shift = parseFloat(this.style.getPropertyValue('--tip-dx') || '0') || 0;
      const rect = {
        ...TIP_RECT,
        left: TIP_RECT.left + shift,
        right: TIP_RECT.right + shift,
        x: TIP_RECT.x + shift,
      };
      return rect as unknown as DOMRect;
    });
  });

  afterEach(() => {
    rectSpy.mockRestore();
  });

  it('默认没有任何列处于激活态（读数是隐藏的）', () => {
    const wrapper = mountChart();
    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(0);
  });

  it('触屏点某一列 ⇒ 该列激活，并把夹取位移写进读数样式', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    await tap(wrapper, cols[1]!.element);

    expect(cols[1]!.classes()).toContain('is-active');
    const style = wrapper.findAll('.token-chart__tip')[1]!.attributes('style') ?? '';
    // 右溢出 ⇒ 左移；上溢出 ⇒ 下移（具体数值由纯函数测试钉）
    expect(style).toMatch(/--tip-dx:\s*-61px/);
    expect(style).toMatch(/--tip-dy:\s*44px/);
  });

  it('再点同一列 ⇒ 收起（手机上必须能关掉，否则读数一直挂在图上）', async () => {
    const wrapper = mountChart();
    const col = wrapper.findAll('.token-chart__col')[1]!;

    await tap(wrapper, col.element);
    expect(col.classes()).toContain('is-active');

    await tap(wrapper, col.element);
    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(0);
  });

  it('点另一列 ⇒ 切换（同时只有一列激活）', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    await tap(wrapper, cols[0]!.element);
    await tap(wrapper, cols[2]!.element);

    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(1);
    expect(cols[2]!.classes()).toContain('is-active');
    expect(cols[0]!.classes()).not.toContain('is-active');
  });

  it('反复点开同一列 ⇒ 位移不累积（每次都从「未修正位置」重算）', async () => {
    const wrapper = mountChart();
    const col = wrapper.findAll('.token-chart__col')[1]!;
    const tip = () => wrapper.findAll('.token-chart__tip')[1]!;

    await tap(wrapper, col.element);
    expect(tip().attributes('style')).toMatch(/--tip-dx:\s*-61px/);

    await tap(wrapper, col.element); // 收起
    await tap(wrapper, col.element); // 再开：若拿上一次修正后的位置当基准，这里会算成 0

    expect(tip().attributes('style')).toMatch(/--tip-dx:\s*-61px/);
    expect(tip().attributes('style')).toMatch(/--tip-dy:\s*44px/);
  });

  it('鼠标指针 ⇒ 不激活（PC 仍走 CSS hover，本单不改 PC 行为）', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    dispatchPointer(cols[1]!.element, 'pointerup', 'mouse');
    await wrapper.vm.$nextTick();

    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(0);
  });

  it('点图表外面 ⇒ 收起', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    await tap(wrapper, cols[1]!.element);
    expect(cols[1]!.classes()).toContain('is-active');

    dispatchPointer(document.body, 'pointerdown', 'touch');
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(0);
  });

  it('点图表内部（另一列）不算「点外面」：先收起再开新的，最终仍是新列激活', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    await tap(wrapper, cols[0]!.element);
    await tap(wrapper, cols[2]!.element);

    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(1);
    expect(cols[2]!.classes()).toContain('is-active');
  });

  it('Esc 收起（键盘用户也能关）', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    await tap(wrapper, cols[1]!.element);
    await wrapper.find('.token-chart').trigger('keydown', { key: 'Escape' });

    expect(wrapper.findAll('.token-chart__col.is-active')).toHaveLength(0);
  });

  it('卸载后不再监听 document（不留下野监听）', async () => {
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const wrapper = mountChart();
    await tap(wrapper, wrapper.findAll('.token-chart__col')[0]!.element);

    wrapper.unmount();

    expect(removeSpy.mock.calls.some(([type]) => type === 'pointerdown')).toBe(true);
    removeSpy.mockRestore();
  });

  it('containTip=true 时鼠标 hover（pointerenter）也夹取读数位移且不激活 is-active', async () => {
    const wrapper = mountChart({ containTip: true });
    const cols = wrapper.findAll('.token-chart__col');

    dispatchPointer(cols[1]!.element, 'pointerenter', 'mouse');
    await wrapper.vm.$nextTick();

    expect(cols[1]!.classes()).not.toContain('is-active');
    const style = wrapper.findAll('.token-chart__tip')[1]!.attributes('style') ?? '';
    expect(style).toMatch(/--tip-dx:\s*-61px/);
    expect(style).toMatch(/--tip-dy:\s*44px/);
  });

  it('默认 containTip=false 时鼠标 pointerenter 不改写读数位移（保持 PC 原样）', async () => {
    const wrapper = mountChart();
    const cols = wrapper.findAll('.token-chart__col');

    dispatchPointer(cols[1]!.element, 'pointerenter', 'mouse');
    await wrapper.vm.$nextTick();

    const style = wrapper.findAll('.token-chart__tip')[1]!.attributes('style') ?? '';
    expect(style).toBe('');
  });
});
