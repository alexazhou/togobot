/**
 * #772 守卫「手机端左气泡边框与桌面端共用 `--chat-bubble-left-border`」。
 *
 * 背景：桌面端 `4cc2ac65` 把 `.bubble` 的边框换成主题变量 `--chat-bubble-left-border`
 * （暗色 `rgba(255, 255, 255, 0.08)`；浅色就是原来的 `color-mix(border-default 18%)`），
 * 手机端 `ChatMessageItem.vue` 还是写死的表达式 ⇒ 两端暗色观感不一致。
 *
 * 单元测试在 happy-dom 里跑，scoped 样式不生效，所以这里读源码守「改回去会红」的事：
 * 1. 手机端左气泡的边框走同一个 token（带原表达式作兜底），不写死；
 * 2. 只挂左气泡：右侧（自己的消息）仍是 `transparent`，居中系统消息的规则里不出现该 token；
 * 3. `tokens.css` 明暗两套都定义了 `--chat-bubble-left-border`，浅色取值与改前一致；
 * 4. 桌面端 `.bubble` 仍用同一 token（防一边改口径）。
 *
 * 读源码用 `node:fs` 而不是 vite 的 `?raw`：CSS 在 vitest 里被 stub 成空串
 * （同 `taskRowPriorityTagStyles.test.ts` 的做法）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** vitest 的 root 在 frontend/，但也兼容从仓库根跑（cwd/frontend/src）。 */
function resolveSrcDir(): string {
  for (const candidate of [join(process.cwd(), 'src'), join(process.cwd(), 'frontend', 'src')]) {
    try {
      if (readFileSync(join(candidate, 'App.vue'), 'utf8').length > 0) {
        return candidate;
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  throw new Error('找不到 frontend/src 目录：请在 frontend/ 下运行 vitest');
}

const SRC_DIR = resolveSrcDir();
const MOBILE_BUBBLE = join(SRC_DIR, 'mobile', 'components', 'chat', 'ChatMessageItem.vue');
const DESKTOP_STREAM = join(SRC_DIR, 'components', 'chat', 'MessageStream.vue');
const TOKENS_CSS = join(SRC_DIR, 'theme', 'tokens.css');

const FALLBACK_BORDER = 'color-mix(in srgb, var(--border-default) 18%, transparent)';

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function styleBlock(file: string): string {
  const source = readFileSync(file, 'utf8');
  const match = source.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  return stripComments(match ? match[1] : '');
}

/** 取某个选择器（按空白归一后精确相等）的所有声明体，合并成一行。 */
function ruleBody(css: string, selector: string): string {
  const wanted = selector.replace(/\s+/g, ' ').trim();
  const bodies: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectorText = match[1].replace(/\s+/g, ' ').trim();
    if (selectorText === wanted) {
      bodies.push(match[2].replace(/\s+/g, ' ').trim());
    }
  }
  return bodies.join(' ; ');
}

describe('移动端聊天气泡边框与桌面端共用 --chat-bubble-left-border（#772）', () => {
  const mobileCss = styleBlock(MOBILE_BUBBLE);
  const desktopCss = styleBlock(DESKTOP_STREAM);
  const tokensCss = stripComments(readFileSync(TOKENS_CSS, 'utf8'));

  it('左气泡边框改用主题变量，并保留原表达式作兜底', () => {
    const left = ruleBody(mobileCss, '.mx-msg--left .mx-msg__bubble');
    expect(left).toContain(`var(--chat-bubble-left-border, ${FALLBACK_BORDER})`);
  });

  it('基础规则（居中系统消息也用）仍是原来的写死边框，不被 token 改写', () => {
    const base = ruleBody(mobileCss, '.mx-msg__bubble');
    expect(base).toContain(`border: 1px solid ${FALLBACK_BORDER}`);
    expect(base).not.toContain('--chat-bubble-left-border');
  });

  it('自己的消息与居中系统消息不受影响', () => {
    const right = ruleBody(mobileCss, '.mx-msg--right .mx-msg__bubble');
    expect(right).toContain('border-color: transparent');
    expect(right).not.toContain('--chat-bubble-left-border');

    const center = ruleBody(mobileCss, '.mx-msg--center .mx-msg__bubble');
    expect(center).toContain('border-style: dashed');
    expect(center).not.toContain('--chat-bubble-left-border');
  });

  it('桌面端 .bubble 仍用同一个 token', () => {
    const bubble = ruleBody(desktopCss, '.bubble');
    expect(bubble).toContain(`var(--chat-bubble-left-border, ${FALLBACK_BORDER})`);
  });

  it('tokens.css 明暗两套都定义该变量，浅色取值与改前一致', () => {
    const dark = ruleBody(tokensCss, ':root');
    const light = ruleBody(tokensCss, ":root[data-theme='light']");
    expect(dark).toContain('--chat-bubble-left-border: rgba(255, 255, 255, 0.08)');
    expect(light).toContain(`--chat-bubble-left-border: ${FALLBACK_BORDER}`);
  });
});
