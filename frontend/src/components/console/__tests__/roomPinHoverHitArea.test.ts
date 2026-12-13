/**
 * #556：已置顶图钉 hover 出「上移 / 下移」时的**命中面**契约。
 *
 * 缺陷形态（真机 + CDP 六落点实测）：光标落在图钉盒右半边（> 8px）时，
 * hover 后 `.room-pin-mark` 被 `display: none`，cluster 命中区只剩过渡中的
 * `.room-pin-actions`（`max-width: 0 → 64px`），展开条还没长到光标处 hover 就丢了，
 * 图钉重现 → 死循环，`clientWidth` 卡在 8px，上移/下移永远出不来。
 *
 * 修法的承重点是「图钉消失的那 140ms 内仍有一块命中面」，即 `.room-pin-cluster::before`。
 * jsdom 不做布局，量不到 12×20 的盒子，所以这里钉的是**承重结构**：
 *   ① 兜底命中面必须真实存在且可命中（absolute 覆盖在原位、非 none、不禁用指针）；
 *   ② 它的宽高必须与「收起态图钉盒宽 / cluster 高」**同一个变量源**，
 *      不允许各写一份数字（否则改图钉尺寸就会悄悄与热区脱钩）；
 *   ③ 图钉本体要压在兜底面之上，否则工具提示与点击落点会被透明层截走。
 * 几何本身（六落点 hover 不翻转、三按钮不被裁、收起后整行不跳位）由 CDP 量具佐证。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SECTION_FILE = 'src/components/console/RoomListSection.vue';
const MARK_W_VAR = '--room-pin-mark-w';
const CLUSTER_H_VAR = '--room-pin-cluster-h';

const source = readFileSync(SECTION_FILE, 'utf8');
/** 注释里也会出现选择器名（本组件注释很密），解析前先剥掉注释，避免指到注释上。 */
const css = source.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * 取出含该选择器的规则的声明体：从选择器出现处向后找第一个 `{`，再配到 `}`。
 * （选择器可能是一组里的一个，如 `.a:hover .b, .a:focus-within .b { ... }`。）
 * 本组件样式不嵌套。找不到直接失败。
 */
function block(selector: string): string {
  const at = css.indexOf(selector);
  expect(at, `样式表里找不到选择器 ${selector}（#556 的承重结构被删了？）`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  expect(open, `选择器 ${selector} 后面没有规则体`).toBeGreaterThanOrEqual(0);
  expect(close, `选择器 ${selector} 的规则体没有闭合`).toBeGreaterThan(open);
  return css.slice(open + 1, close);
}

/** 取某条声明（含自定义属性）的值。 */
function decl(body: string, prop: string): string | undefined {
  const matched = body.match(new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+);`, 'm'));
  return matched?.[1]?.trim();
}

/** `var(--x)` → 变量名；普通值返回 undefined。 */
function varRef(value: string | undefined): string | undefined {
  return value?.match(/^var\((--[a-z0-9-]+)\)$/i)?.[1];
}

function px(value: string | undefined): number {
  const matched = value?.match(/^(-?\d+(?:\.\d+)?)px$/);
  expect(matched, `期望一个 px 数值，实际是 ${JSON.stringify(value)}`).not.toBeNull();
  return Number(matched![1]);
}

const cluster = block('.room-pin-cluster');
const before = block('.room-pin-cluster::before');
const mark = block('.room-pin-mark');
const glyph = block('.room-pin-glyph--pin');

describe('#556 置顶图钉 hover 命中面（收起态不塌）', () => {
  it('图钉 hover 后仍是「原地换形」：`display: none` 收起（正是它把命中区搞塌的，所以才需要兜底面）', () => {
    const hoverBlock = block('.room-pin-cluster:hover .room-pin-mark');
    expect(decl(hoverBlock, 'display')).toBe('none');
  });

  it('cluster 有一块兜底命中面：::before 存在、有 content、绝对定位对齐原位', () => {
    expect(decl(before, 'content')).toBe("''");
    expect(decl(before, 'position')).toBe('absolute');
    // 对齐 cluster 左上角：覆盖「图钉原本占的那块」，不往行内挤位置
    expect(decl(before, 'left')).toBe('0');
    expect(decl(before, 'top')).toBe('0');
  });

  it('兜底命中面不可被隐藏、不可禁用指针（否则等于没兜）', () => {
    expect(decl(before, 'display')).not.toBe('none');
    expect(decl(before, 'visibility')).not.toBe('hidden');
    expect(decl(before, 'pointer-events')).not.toBe('none');
    expect(decl(before, 'opacity')).not.toBe('0');
  });

  it('兜底命中面尺寸与「收起态图钉盒宽 / cluster 高」同一个变量源（唯一来源）', () => {
    expect(varRef(decl(before, 'width'))).toBe(MARK_W_VAR);
    expect(varRef(decl(before, 'height'))).toBe(CLUSTER_H_VAR);
    // 同一对变量也必须就是图钉本体宽度与 cluster 高度的来源：改一处则两处同步
    expect(varRef(decl(mark, 'width'))).toBe(MARK_W_VAR);
    expect(varRef(decl(cluster, 'height'))).toBe(CLUSTER_H_VAR);
  });

  it('两个变量在 cluster 上给出正尺寸，且热区宽度不小于图钉图形盒宽', () => {
    const markWidth = px(decl(cluster, MARK_W_VAR));
    const clusterHeight = px(decl(cluster, CLUSTER_H_VAR));
    expect(markWidth).toBeGreaterThan(0);
    expect(clusterHeight).toBeGreaterThan(0);
    // 热区必须盖得住整枚图钉：宽度不得小于图钉 svg 盒宽（#555 二者同为 12px）
    expect(markWidth).toBeGreaterThanOrEqual(px(decl(glyph, 'width')));
    // cluster 高度要容得下图钉盒高度 + translateY(1px)，命中面才不会上下漏一条
    expect(clusterHeight).toBeGreaterThanOrEqual(px(decl(mark, 'height')) + 1);
  });

  it('图钉本体压在兜底命中面之上：position: relative + z-index ≥ 1', () => {
    expect(decl(mark, 'position')).toBe('relative');
    expect(Number(decl(mark, 'z-index'))).toBeGreaterThanOrEqual(1);
  });

  it('兜底命中面不在视觉上留下痕迹（无背景、无边框、无圆角填充）', () => {
    expect(decl(before, 'background')).toBeUndefined();
    expect(decl(before, 'background-color')).toBeUndefined();
    expect(decl(before, 'border')).toBeUndefined();
    expect(decl(before, 'box-shadow')).toBeUndefined();
  });
});
