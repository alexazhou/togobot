/**
 * 桌面端拖放落点命中判定。
 *
 * 背景：Tauri 的 `onDragDropEvent` 是 **webview 级**事件，不带「命中哪个 DOM」的信息。
 * 虽然 Tauri JS 类型把 `payload.position` 标为 `PhysicalPosition`，但底层 `wry` 在各平台的单位并不一致：
 * - Windows（WebView2 `IDropTarget`）：物理像素 ⇒ 需除以 `window.devicePixelRatio`；
 * - macOS（WKWebView `draggingLocation` 为 Cocoa points）与 Linux（GTK）：已经是逻辑/CSS 像素 ⇒ 缩放因子为 `1`。
 *
 * 兜底原则是 **fail-closed**：拿不到 position、rect 尺寸为 0、DPR 非法 ⇒ 一律判「未命中」。
 * 宁可漏插（用户再拖一次），也不能乱插（把路径塞进用户没打算插入的草稿里）。
 *
 * 可选传入视口逻辑尺寸做量纲一致性校验（物理坐标不可能超过 `窗口逻辑尺寸 × scale`）。
 * 有意**不**做成「按逻辑/物理两种解释都试一遍」：那会把命中区放大一个 DPR 倍，同样是乱插。
 */

export type PhysicalPoint = { x: number; y: number };

export type CssRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/** 视口逻辑尺寸（CSS 像素），对应 `window.innerWidth` / `window.innerHeight`。 */
export type ViewportSize = {
  width: number;
  height: number;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 解析 Tauri `onDragDropEvent` 中 `payload.position` 换算到 CSS 像素的缩放因子。
 * - Windows（WebView2）：`wry` 返回物理像素 ⇒ 返回 `devicePixelRatio`；
 * - macOS（WKWebView）/ Linux（GTK）：`wry` 返回逻辑像素 ⇒ 返回 `1`。
 * 若 `devicePixelRatio` 非法或 <= 0，返回 `null`（fail-closed）。
 * 平台优先读 Rust 注入的 `window.tgconfig.platform`（编译期 `std::env::consts::OS`）；
 * 未注入时（旧壳 / 测试环境）退回 `navigator.userAgent` 嗅探。
 */
export function resolveTauriDropScale(devicePixelRatio: number | null | undefined): number | null {
  if (!isFiniteNumber(devicePixelRatio) || devicePixelRatio <= 0) {
    return null;
  }
  const platform = typeof window !== 'undefined' ? window.tgconfig?.platform : undefined;
  const isWindows = platform !== undefined
    ? platform === 'windows'
    : typeof window !== 'undefined' && /windows/i.test(window.navigator?.userAgent ?? '');
  return isWindows ? devicePixelRatio : 1;
}

/** 当前视口逻辑尺寸；拿不到/非法返回 `null`（调用方按「无校验信息」处理）。 */
export function currentViewportSize(): ViewportSize | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

/**
 * 物理像素坐标是否落在给定 CSS 像素矩形内（含边界）。
 *
 * @param position `payload.position`：**物理像素**；缺失/非法 ⇒ false
 * @param rect `getBoundingClientRect()` 的结果：CSS 像素；宽或高不为正 ⇒ false
 * @param devicePixelRatio `window.devicePixelRatio`；不为正/非法 ⇒ false
 * @param viewport 可选的窗口逻辑尺寸（CSS 像素）。给定时先做**量纲一致性校验**：
 *   `position` 是物理像素，最多到 `窗口逻辑尺寸 × DPR`；超出这个范围的坐标不可能是本次拖拽
 *   在窗口内的物理坐标（平台/版本量纲不一致或脏数据）⇒ 直接判未命中（fail-closed）。
 *   为 `null`/省略时跳过这条校验。
 */
export function isDropInsideRect(
  position: PhysicalPoint | null | undefined,
  rect: CssRect | null | undefined,
  devicePixelRatio: number | null | undefined,
  viewport: ViewportSize | null | undefined = null,
): boolean {
  if (!position || !rect) {
    return false;
  }
  if (!isFiniteNumber(position.x) || !isFiniteNumber(position.y)) {
    return false;
  }
  if (!isFiniteNumber(rect.left) || !isFiniteNumber(rect.top)) {
    return false;
  }
  if (!isFiniteNumber(rect.width) || !isFiniteNumber(rect.height)) {
    return false;
  }
  if (rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  if (!isFiniteNumber(devicePixelRatio) || devicePixelRatio <= 0) {
    return false;
  }

  if (viewport) {
    if (
      !isFiniteNumber(viewport.width)
      || !isFiniteNumber(viewport.height)
      || viewport.width <= 0
      || viewport.height <= 0
    ) {
      return false;
    }
    // 允许 1 CSS px 的取整余量：贴着窗口边缘的坐标在不同平台会有亚像素抖动。
    const maxPhysicalX = viewport.width * devicePixelRatio + 1;
    const maxPhysicalY = viewport.height * devicePixelRatio + 1;
    if (position.x > maxPhysicalX || position.y > maxPhysicalY) {
      return false;
    }
  }

  const cssX = position.x / devicePixelRatio;
  const cssY = position.y / devicePixelRatio;

  return (
    cssX >= rect.left &&
    cssX <= rect.left + rect.width &&
    cssY >= rect.top &&
    cssY <= rect.top + rect.height
  );
}
