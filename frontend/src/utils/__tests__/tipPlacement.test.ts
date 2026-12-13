import { describe, expect, it } from 'vitest';
import { clampTipOffset } from '../tokenUsage/tipPlacement';

/**
 * #544：趋势图读数（tooltip）的容器内夹取。
 *
 * 这些判据都钉在「修正后的边界」上，而不是钉在某个具体数字上 —— 数字来自布局，
 * 换个宽度就会变；但「修正后必须落在 [容器 + 留白] 之内」是恒定契约。
 */

const PLOT = { left: 100, right: 411, top: 200, bottom: 400 };
const TIP_W = 170;
const TIP_H = 90;

function tipAt(left: number, top: number) {
  return { left, right: left + TIP_W, top, bottom: top + TIP_H };
}

function moved(tip: ReturnType<typeof tipAt>, offset: { dx: number; dy: number }) {
  return {
    left: tip.left + offset.dx,
    right: tip.right + offset.dx,
    top: tip.top + offset.dy,
    bottom: tip.bottom + offset.dy,
  };
}

describe('clampTipOffset', () => {
  it('已经完整落在容器内 ⇒ 位移为 0（PC 宽屏走的就是这条路，位置不变）', () => {
    const tip = tipAt(200, 210);
    expect(clampTipOffset(tip, PLOT, 2, 4)).toEqual({ dx: 0, dy: 0 });
  });

  it('右溢出 ⇒ 左移，修正后右边贴到「容器右边 - 留白」', () => {
    const tip = tipAt(300, 210); // right = 470 > 411
    const offset = clampTipOffset(tip, PLOT, 2, 4);
    expect(offset.dx).toBeLessThan(0);
    expect(offset.dy).toBe(0);
    expect(moved(tip, offset).right).toBe(PLOT.right - 2);
  });

  it('左溢出 ⇒ 右移，修正后左边贴到「容器左边 + 留白」', () => {
    const tip = tipAt(40, 210); // left = 40 < 102
    const offset = clampTipOffset(tip, PLOT, 2, 4);
    expect(offset.dx).toBeGreaterThan(0);
    expect(moved(tip, offset).left).toBe(PLOT.left + 2);
  });

  it('上溢出（高柱的读数顶到图表上边界）⇒ 下移，修正后上边贴到「容器上边 + 留白」', () => {
    const tip = tipAt(200, 60); // top = 60 < 204
    const offset = clampTipOffset(tip, PLOT, 2, 4);
    expect(offset.dy).toBeGreaterThan(0);
    expect(offset.dx).toBe(0);
    expect(moved(tip, offset).top).toBe(PLOT.top + 4);
    expect(moved(tip, offset).bottom).toBeLessThanOrEqual(PLOT.bottom - 4);
  });

  it('下溢出 ⇒ 上移', () => {
    const tip = tipAt(200, 380); // bottom = 470 > 396
    const offset = clampTipOffset(tip, PLOT, 2, 4);
    expect(offset.dy).toBeLessThan(0);
    expect(moved(tip, offset).bottom).toBe(PLOT.bottom - 4);
  });

  it('两端同时溢出（右 + 上）⇒ 两个方向各自修正，互不干扰', () => {
    const tip = tipAt(350, 60);
    const offset = clampTipOffset(tip, PLOT, 2, 4);
    expect(offset.dx).toBeLessThan(0);
    expect(offset.dy).toBeGreaterThan(0);
    const after = moved(tip, offset);
    expect(after.right).toBe(PLOT.right - 2);
    expect(after.top).toBe(PLOT.top + 4);
  });

  it('容器比读数还窄 ⇒ 放弃右对齐，保住起点（否则连「这是哪天」都读不到）', () => {
    const tip = tipAt(200, 210);
    const narrow = { ...PLOT, right: PLOT.left + 120 }; // 可用宽度 120 < 读数宽 170
    const offset = clampTipOffset(tip, narrow, 2, 4);
    expect(moved(tip, offset).left).toBe(narrow.left + 2);
  });

  it('刚好贴边（不算溢出）⇒ 不加位移，避免无意义的抖动', () => {
    const tip = tipAt(PLOT.left + 2, PLOT.top + 4);
    expect(clampTipOffset(tip, PLOT, 2, 4)).toEqual({ dx: 0, dy: 0 });
  });
});
