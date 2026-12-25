import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 活动卡片「右侧/底部让位」契约 —— Operator 2026-12-26 方案 B 之后的版本。
 *
 * 背景：为了「折叠箭头不压字」，先后上过三套让位（#620 整列 padding-right、#625/#646
 * shape-outside 浮块、#719/#725 尾部浮块与底部留白）。每套都要按「正文形态 × 折叠状态」
 * 逐格算行盒高度，于是「右边空一列」「下面空一行」轮流复发。
 * Operator 2026-12-26 拍板**方案 B**：箭头留在正文右下角、接受压字、**正文一律不再让位**，
 * 箭头改成半透明。
 *
 * 本文件只钉静态口径（happy-dom 量不到像素）：ActivityToolResult / ActivityEditDiff 的样式里
 * 不许再出现任何让位写法，箭头必须是半透明。
 */

/** 取某个 .vue 的 `<style>` 段（去掉注释）。 */
function styleOf(file: string): string {
  const source = readFileSync(file, 'utf8');
  const style = (source.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? '';
  return style.replace(/\/\*[\s\S]*?\*\//g, '');
}

const TOOL_RESULT_STYLE = styleOf('src/components/agent/activity/ActivityToolResult.vue');
const EDIT_DIFF_STYLE = styleOf('src/components/agent/activity/ActivityEditDiff.vue');
const TOGGLE_STYLE = styleOf('src/components/agent/activity/ActivityCollapseToggle.vue');
const MOBILE_PANEL = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');

/** 让位写法黑名单：整列让位带 / 底部留白 / 浮块 / shape-outside / 为浮块包高度的 flow-root。 */
const GUTTER_PATTERNS: Array<[string, RegExp]> = [
  ['整列 padding-right 让位带', /padding-right:\s*[1-9]\d*px/],
  ['底部 padding-bottom 让位带', /padding-bottom:\s*[1-9]\d*px/],
  ['尾部浮块 float: right', /\bfloat:\s*right/],
  ['shape-outside', /shape-outside/],
  ['flow-root 包浮块', /display:\s*flow-root/],
];

describe('方案 B：活动卡片正文不再给折叠箭头让位', () => {
  for (const [name, style] of [
    ['工具结果（ActivityToolResult）', TOOL_RESULT_STYLE],
    ['edit diff（ActivityEditDiff）', EDIT_DIFF_STYLE],
  ] as const) {
    it(`${name}：样式里没有任何让位写法`, () => {
      for (const [label, pattern] of GUTTER_PATTERNS) {
        expect(style, `${name} 又写回了${label}`).not.toMatch(pattern);
      }
    });
  }

  it('工具结果：正文块仍用满整宽（只保留 22px 的左侧状态缩进）', () => {
    expect(TOOL_RESULT_STYLE).toMatch(/padding-left:\s*22px/);
    // 折叠态裁切靠 line-clamp / max-height，与让位无关，保持原样
    expect(TOOL_RESULT_STYLE).toMatch(/-webkit-line-clamp:\s*5/);
    expect(TOOL_RESULT_STYLE).toMatch(/max-height:\s*10em/);
  });
});

describe('方案 B：折叠箭头半透明', () => {
  it('箭头按钮 opacity < 1（压在末行右端时底下的字仍透得出来）', () => {
    const base = TOGGLE_STYLE.match(/\.agent-activity-item__chat-reply-toggle\s*\{([^}]*)\}/)?.[1] ?? '';
    const opacity = Number(base.match(/opacity:\s*([0-9.]+)/)?.[1] ?? '1');
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
  });

  it('悬停 / 聚焦回到不透明（点击目标看得清）', () => {
    const hover = TOGGLE_STYLE.match(
      /\.agent-activity-item__chat-reply-toggle:hover,\s*\.agent-activity-item__chat-reply-toggle:focus-visible\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(hover).toMatch(/opacity:\s*1\b/);
  });

  it('箭头位置与尺寸未动：贴右下角、桌面 28px、手机 32px + 44×44 命中区', () => {
    const base = TOGGLE_STYLE.match(/\.agent-activity-item__chat-reply-toggle\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(base).toContain('position: absolute');
    expect(base).toContain('right: 2px');
    expect(base).toContain('bottom: 0');
    expect(base).toContain('width: 28px');
    expect(base).toContain('height: 28px');

    expect(MOBILE_PANEL).toMatch(
      /\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle\)\s*\{[^}]*width:\s*32px/,
    );
    expect(MOBILE_PANEL).toMatch(
      /\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle::after\)\s*\{[^}]*width:\s*44px/,
    );
  });
});
