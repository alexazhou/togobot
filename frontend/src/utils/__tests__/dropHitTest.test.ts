import { describe, expect, it, vi } from 'vitest';
import { currentViewportSize, isDropInsideRect, resolveTauriDropScale } from '../dropHitTest';

/** 一个 200×100 的输入框矩形（CSS 像素）。 */
const RECT = { left: 100, top: 50, width: 200, height: 100 };

describe('isDropInsideRect', () => {
  it('DPR = 1：点在矩形内 ⇒ 命中', () => {
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 1)).toBe(true);
  });

  it('DPR = 1：点落在矩形外（右 / 下 / 左 / 上）⇒ 未命中', () => {
    expect(isDropInsideRect({ x: 301, y: 100 }, RECT, 1)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 151 }, RECT, 1)).toBe(false);
    expect(isDropInsideRect({ x: 99, y: 100 }, RECT, 1)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 49 }, RECT, 1)).toBe(false);
  });

  it('边界（左上角 / 右下角）算命中', () => {
    expect(isDropInsideRect({ x: 100, y: 50 }, RECT, 1)).toBe(true);
    expect(isDropInsideRect({ x: 300, y: 150 }, RECT, 1)).toBe(true);
  });

  it('DPR = 2：物理像素先除以 DPR 再比较（(400,200) ⇒ css (200,100)）', () => {
    expect(isDropInsideRect({ x: 400, y: 200 }, RECT, 2)).toBe(true);
  });

  it('DPR = 2：同一物理坐标若按 CSS 像素直比会误判，这里必须判未命中', () => {
    // css (200,100) 在矩形内；物理 (400,200) 若被当成 CSS 就会落到 (400,200) 之外
    expect(isDropInsideRect({ x: 620, y: 200 }, RECT, 2)).toBe(false);
    // 物理 (400,200) ⇒ css (200,100) ⇒ 命中（与上一条对照，说明除的是 DPR 而不是别的）
    expect(isDropInsideRect({ x: 400, y: 200 }, RECT, 2)).toBe(true);
  });

  it('DPR = 1.5（缩放屏）：按实际 DPR 换算', () => {
    // css 目标点 (200,100) ⇒ 物理 (300,150)
    expect(isDropInsideRect({ x: 300, y: 150 }, RECT, 1.5)).toBe(true);
    expect(isDropInsideRect({ x: 460, y: 150 }, RECT, 1.5)).toBe(false);
  });

  it('无 position（undefined / null）⇒ fail-closed', () => {
    expect(isDropInsideRect(undefined, RECT, 1)).toBe(false);
    expect(isDropInsideRect(null, RECT, 1)).toBe(false);
  });

  it('position 含非有限数 ⇒ fail-closed', () => {
    expect(isDropInsideRect({ x: Number.NaN, y: 100 }, RECT, 1)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: Number.POSITIVE_INFINITY }, RECT, 1)).toBe(false);
  });

  it('无 rect / rect 尺寸不为正 ⇒ fail-closed（未挂载或不可见）', () => {
    expect(isDropInsideRect({ x: 150, y: 100 }, null, 1)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 100 }, { ...RECT, width: 0 }, 1)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 100 }, { ...RECT, height: 0 }, 1)).toBe(false);
  });

  it('DPR 非法（0 / NaN / undefined）⇒ fail-closed', () => {
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 0)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, Number.NaN)).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, undefined)).toBe(false);
  });

  it('矩形在滚动/偏移后的位置（left/top 为负）也按同一坐标系比较', () => {
    const scrolled = { left: -40, top: -20, width: 200, height: 100 };
    expect(isDropInsideRect({ x: 0, y: 0 }, scrolled, 1)).toBe(true);
    expect(isDropInsideRect({ x: -41, y: 0 }, scrolled, 1)).toBe(false);
  });
});

describe('#734 isDropInsideRect 视口量纲校验（可选第 4 参）', () => {
  const VIEWPORT = { width: 1024, height: 768 };

  it('给了视口：坐标在「视口逻辑尺寸 × DPR」范围内照常判定', () => {
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 1, VIEWPORT)).toBe(true);
    expect(isDropInsideRect({ x: 400, y: 200 }, RECT, 2, VIEWPORT)).toBe(true);
  });

  it('给了视口：物理坐标超出「视口 × DPR」⇒ 量纲不可信，判未命中', () => {
    // 即使换成 CSS 后「正好」落在矩形内，也要按脏数据拒掉
    expect(isDropInsideRect({ x: 5000, y: 100 }, RECT, 1, VIEWPORT)).toBe(false);
    // DPR = 2 时上限是 2048 / 1536
    expect(isDropInsideRect({ x: 2049, y: 200 }, RECT, 2, VIEWPORT)).toBe(false);
    expect(isDropInsideRect({ x: 400, y: 1537 }, RECT, 2, VIEWPORT)).toBe(false);
  });

  it('给了视口：贴着窗口边缘留 1 CSS px 取整余量', () => {
    expect(isDropInsideRect({ x: 1025, y: 100 }, RECT, 1, VIEWPORT)).toBe(false);
    expect(isDropInsideRect({ x: 1024, y: 100 }, RECT, 1, { width: 1024, height: 768 })).toBe(false);
    // y 轴方向验证余量：视口高 100、点 y=101 ⇒ 允许（余量 1）
    const shortViewport = { width: 1024, height: 100 };
    const tallRect = { left: 0, top: 0, width: 100, height: 200 };
    expect(isDropInsideRect({ x: 50, y: 101 }, tallRect, 1, shortViewport)).toBe(true);
    expect(isDropInsideRect({ x: 50, y: 102 }, tallRect, 1, shortViewport)).toBe(false);
  });

  it('给了视口：视口尺寸非法 ⇒ fail-closed', () => {
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 1, { width: 0, height: 768 })).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 1, { width: 1024, height: -1 })).toBe(false);
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 1, { width: Number.NaN, height: 768 })).toBe(false);
  });

  it('不给视口（null / 省略）⇒ 保持 #340 行为，不做量纲校验', () => {
    expect(isDropInsideRect({ x: 150, y: 100 }, RECT, 1, null)).toBe(true);
    expect(isDropInsideRect({ x: 5000, y: 100 }, { left: 4990, top: 50, width: 100, height: 100 }, 1)).toBe(true);
  });
});

describe('#734 currentViewportSize', () => {
  it('返回当前窗口的 innerWidth / innerHeight', () => {
    const size = currentViewportSize();
    expect(size).not.toBeNull();
    expect(size!.width).toBe(window.innerWidth);
    expect(size!.height).toBe(window.innerHeight);
  });

  it('窗口尺寸非法（<= 0）⇒ null', () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 0, configurable: true });
    try {
      expect(currentViewportSize()).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
    }
  });
});

describe('resolveTauriDropScale', () => {
  it('DPR 非法或 <= 0 ⇒ null（fail-closed）', () => {
    expect(resolveTauriDropScale(0)).toBeNull();
    expect(resolveTauriDropScale(-1)).toBeNull();
    expect(resolveTauriDropScale(Number.NaN)).toBeNull();
    expect(resolveTauriDropScale(undefined)).toBeNull();
  });

  it('非 Windows（macOS / Linux）即使 DPR = 2 也返回 1（wry 返回逻辑像素）', () => {
    expect(resolveTauriDropScale(2)).toBe(1);
  });

  it('Windows（tgconfig.platform === "windows"）返回 devicePixelRatio', () => {
    const prev = window.tgconfig;
    window.tgconfig = { ...prev, platform: 'windows' };
    try {
      expect(resolveTauriDropScale(2)).toBe(2);
    } finally {
      window.tgconfig = prev;
    }
  });

  it('tgconfig.platform 优先于 UA 嗅探：platform=macos 且 UA 含 Windows 仍返回 1', () => {
    const prev = window.tgconfig;
    window.tgconfig = { ...prev, platform: 'macos' };
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0; Win64; x64');
    try {
      expect(resolveTauriDropScale(2)).toBe(1);
    } finally {
      uaSpy.mockRestore();
      window.tgconfig = prev;
    }
  });

  it('未注入 tgconfig.platform 时退回 UA 嗅探：UA 含 Windows ⇒ dpr', () => {
    const prev = window.tgconfig;
    window.tgconfig = { ...prev, platform: undefined };
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    try {
      expect(resolveTauriDropScale(2)).toBe(2);
    } finally {
      uaSpy.mockRestore();
      window.tgconfig = prev;
    }
  });
});
