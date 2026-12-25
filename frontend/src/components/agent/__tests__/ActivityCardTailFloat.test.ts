import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 发言/回复与思考正文的「右侧让位」契约 —— Operator 2026-12-26 方案 B 之后的版本。
 *
 * 背景：#719 起这两处展开态用「尾部浮块」（36×32 的 `::after`）给折叠箭头让位；浮块比一行正文
 * 高时会把卡片撑出一行空白，短末行时又把箭头顶到空白里 —— 同一套让位在「右边空一列 / 下面空一行」
 * 之间来回复发。Operator 2026-12-26 拍板**方案 B**：箭头留在正文右下角、接受压字、**正文一律
 * 不再让位**，箭头改成半透明（见 ActivityCardRightGutter 的半透明契约）。
 *
 * 本文件钉静态口径：这两份样式里不许再出现任何让位写法；折叠态截断与手机端命中区保持原样。
 */

/** 取某个 .vue 的 `<style>` 段（去掉注释）。 */
function styleOf(file: string): string {
  const source = readFileSync(file, 'utf8');
  const style = (source.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? '';
  return style.replace(/\/\*[\s\S]*?\*\//g, '');
}

const CHAT_REPLY_STYLE = styleOf('src/components/agent/activity/ActivityChatReply.vue');
const REASONING_STYLE = styleOf('src/components/agent/activity/ActivityReasoning.vue');
const MOBILE_PANEL = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');

const GUTTER_PATTERNS: Array<[string, RegExp]> = [
  ['整列 padding-right 让位带', /padding-right:\s*[1-9]\d*px/],
  ['底部 padding-bottom 让位带', /padding-bottom:\s*[1-9]\d*px/],
  ['尾部浮块 float: right', /\bfloat:\s*right/],
  ['shape-outside', /shape-outside/],
  ['flow-root 包浮块', /display:\s*flow-root/],
];

describe('方案 B：发言/思考正文不给折叠箭头让位', () => {
  for (const [name, style] of [
    ['发言正文（ActivityChatReply）', CHAT_REPLY_STYLE],
    ['思考正文（ActivityReasoning）', REASONING_STYLE],
  ] as const) {
    it(`${name}：折叠态与展开态都没有任何让位写法`, () => {
      for (const [label, pattern] of GUTTER_PATTERNS) {
        expect(style, `${name} 又写回了${label}`).not.toMatch(pattern);
      }
    });
  }

  it('折叠态截断保持原样：10em / 6em + overflow: hidden', () => {
    const chatCollapsed = CHAT_REPLY_STYLE.match(/\.agent-activity-item__chat-reply--collapsed\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(chatCollapsed).toContain('max-height: 10em');
    expect(chatCollapsed).toContain('overflow: hidden');

    const reasoningCollapsed =
      REASONING_STYLE.match(/\.agent-activity-item__reasoning--collapsed\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(reasoningCollapsed).toContain('max-height: 6em');
    expect(reasoningCollapsed).toContain('overflow: hidden');
  });

  it('正文仍撑满剩余宽度（长串 / 代码块不会把正文块顶宽）', () => {
    expect(CHAT_REPLY_STYLE).toMatch(/\.agent-activity-item__chat-reply\s*\{[^}]*display:\s*flex/);
    expect(CHAT_REPLY_STYLE).toMatch(/\.agent-activity-item__chat-reply\s*\{[^}]*position:\s*relative/);
    expect(CHAT_REPLY_STYLE).toMatch(/:deep\(> \.markdown-content\)\s*\{[^}]*flex:\s*1 1 auto/);
    expect(REASONING_STYLE).toMatch(/\.agent-activity-item__reasoning-wrap\s*\{[^}]*position:\s*relative/);
    expect(REASONING_STYLE).toMatch(/\.agent-activity-item__reasoning\s*\{[^}]*flex:\s*1 1 auto/);
    expect(REASONING_STYLE).toMatch(/\.agent-activity-item__reasoning\s*\{[^}]*min-width:\s*0/);
  });

  it('手机端箭头覆盖未变：视觉 32px + ::after 44×44 命中区', () => {
    const toggle = MOBILE_PANEL.match(
      /\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle\)\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(toggle).toMatch(/width:\s*32px/);
    expect(toggle).toMatch(/height:\s*32px/);

    const hit = MOBILE_PANEL.match(
      /\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle::after\)\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(hit).toMatch(/width:\s*44px/);
    expect(hit).toMatch(/height:\s*44px/);
  });
});
