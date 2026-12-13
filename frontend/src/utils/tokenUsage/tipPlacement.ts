/**
 * 趋势图悬浮读数的「容器内夹取」位移（#544）。
 *
 * 为什么需要：提示框是按「相对某一列居中 + 向上浮起」定位的。宽屏（PC）列宽几十上百像素，
 * 提示框能整个落在图里；但手机 393 视口下列宽只有 30~40px，提示框本身约 170px 宽、90px 高，
 * 于是**靠右的列会溢出图表右边界、高柱的提示框会溢出图表上边界**。手机卡片是
 * `overflow: hidden`（圆角卡），溢出的部分被直接裁掉 —— 这正是「数值显示不全」的成因。
 *
 * 本函数只算**追加位移**：`dx` 水平（正 = 右）、`dy` 垂直（正 = 下）。提示框已经完整落在
 * 容器内时返回 `{ dx: 0, dy: 0 }`，调用方据此保持原来的 CSS 位置（PC 走的就是这条分支，
 * 所以它看到的排版与修复前逐像素一致）。
 *
 * 记法：`tip` / `container` 均为视口坐标系下的矩形（`getBoundingClientRect()` 的形状）。
 * 之所以接受任意矩形而不自己去查 DOM，是为了能在单测里直接构造几何，不依赖真实布局引擎。
 */
export type RectLike = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export type TipOffset = {
  /** 水平追加位移（px，正 = 右）。 */
  dx: number;
  /** 垂直追加位移（px，正 = 下）。 */
  dy: number;
};

/**
 * 计算把提示框收进容器所需的追加位移。
 *
 * @param tip       提示框当前（未修正）的矩形
 * @param container 允许显示的区域（趋势图的绘图区）
 * @param gapX      水平留白（px），避免提示框紧贴边界
 * @param gapY      垂直留白（px）
 */
export function clampTipOffset(
  tip: RectLike,
  container: RectLike,
  gapX = 2,
  gapY = 4,
): TipOffset {
  return {
    dx: clampAxis(tip.left, tip.right, container.left + gapX, container.right - gapX),
    dy: clampAxis(tip.top, tip.bottom, container.top + gapY, container.bottom - gapY),
  };
}

/**
 * 单轴夹取：把 `[start, end]` 整体平移进 `[min, max]`。
 *
 * 优先保证「起点可见」（容器比元素还窄/矮时只能让步，起点对齐留白），
 * 因为提示框的数值在行内右侧、标题与类别在左侧，起点被裁时连「这是哪天的哪一列」都读不出来。
 */
function clampAxis(start: number, end: number, min: number, max: number): number {
  const size = end - start;
  if (size > max - min) {
    return min - start;
  }
  if (start < min) {
    return min - start;
  }
  if (end > max) {
    return max - end;
  }
  return 0;
}
