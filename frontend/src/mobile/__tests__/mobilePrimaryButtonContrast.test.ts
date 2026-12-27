/**
 * #757 守卫「手机端两处主按钮（新建房间提交 / 登录页提交）的配色」。
 *
 * 背景：两处主按钮原先都是 `background: var(--state-info)` **实心** + 近白字
 * （`.mx-sheet__submit` 用 `--text-on-accent`，`.mx-login__submit` 还写死了 `#fff`）。
 * 浅色系没问题（#2f6fb2 底 + #fbfbfb 字 5.03:1），深色系 `--state-info` 是亮蓝 #78b8ee，
 * 近白字压上去只有 **1.95 / 2.12:1**（WCAG AA 要 4.5:1）。
 *
 * #757 的改法：**底色不动**（仍是 info 蓝实心，主 CTA 的主次层级不变），只把深色系的
 * 字色换成墨字 `var(--surface-page)`；浅色系字色走 `var(--text-on-accent)`（顺带去掉
 * 登录页写死的 `#fff`）。不改 `--state-info` / `--text-on-accent` 的全局取值。
 *
 * 单测跑在 happy-dom 里、scoped 样式不生效，所以这里不做计算样式断言（真实浏览器实测
 * 数值与截图见交付报告 `757-交付说明-xiao_mei.md`）。本文件守两件事：
 *
 * A. 源码级（改回去会红）：
 *    1. 底色仍是 `var(--state-info)` 实心（不许为了对比度把主按钮改成淡染/透明/灰）；
 *    2. 浅色基线字色是 `var(--text-on-accent)`，深色分支 `:root:not([data-theme='light'])`
 *       的字色是 `var(--surface-page)`；
 *    3. 两处按钮的样式块里不许出现写死 hex（`#fff` 这种）；
 *    4. 字重仍是 600（主按钮没被削）；
 * B. 数值级：从 `theme/tokens.css` 读出四套主题预设的实际 token，按上面的映射算 WCAG
 *    对比度，断言 ≥ 4.5:1 —— 以后谁改 token 或改字色映射把它压到 4.5 以下，这里会红。
 *
 * 读源码用 `node:fs` 而不是 vite 的 `?raw`：CSS 在 vitest 里被 stub 成空串
 * （同 `reused-pc-styles.test.ts` / `taskFilterChipActiveStyles.test.ts` 的注释）。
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
const TOKENS = join(SRC_DIR, 'theme', 'tokens.css');
const SHEET = join(SRC_DIR, 'mobile', 'components', 'MobileNewRoomSheet.vue');
const LOGIN = join(SRC_DIR, 'mobile', 'pages', 'MobileLoginPage.vue');

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function styleBlock(file: string): string {
  const source = readFileSync(file, 'utf8');
  const match = source.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  return stripComments(match ? match[1] : '');
}

interface Rule {
  selectors: string[];
  body: string;
}

/** 极简规则切分：只认「选择器 {声明}」，at-rule（`@media` 之类）跳过。 */
function parseRules(css: string): Rule[] {
  const rules: Rule[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectorText = match[1].trim().replace(/\s+/g, ' ');
    if (selectorText.startsWith('@')) {
      continue;
    }
    rules.push({
      selectors: selectorText.split(',').map((part) => part.trim()),
      body: match[2],
    });
  }
  return rules;
}

/** 取某条选择器的声明体；找不到返回 undefined（断言会红，不会假绿）。 */
function ruleBody(rules: Rule[], selector: string): string | undefined {
  const hit = rules.filter((rule) => rule.selectors.includes(selector));
  return hit.length > 0 ? hit.map((rule) => rule.body).join('\n') : undefined;
}

/** 取某条声明的值（如 `background` / `color`；不会误命中 `background-color`）。 */
function decl(body: string | undefined, property: string): string {
  if (!body) {
    return '';
  }
  const match = body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`));
  return match ? match[1].trim() : '';
}

const DARK_GUARD = ":root:not([data-theme='light'])";

const sheetRules = parseRules(styleBlock(SHEET));
const loginRules = parseRules(styleBlock(LOGIN));

const TARGETS = [
  { name: '新建房间提交按钮', file: SHEET, rules: sheetRules, selector: '.mx-sheet__submit' },
  { name: '登录页提交按钮', file: LOGIN, rules: loginRules, selector: '.mx-login__submit' },
] as const;

describe('#757 手机端主按钮配色 · 源码守卫（两处主按钮同规格）', () => {
  for (const target of TARGETS) {
    const baseBody = ruleBody(target.rules, target.selector);
    const darkBody = ruleBody(target.rules, `${DARK_GUARD} ${target.selector}`);

    it(`${target.name}：扫描到规则（防解析器失效导致整组断言假绿）`, () => {
      expect(target.rules.length, target.file).toBeGreaterThan(5);
      expect(baseBody, `${target.selector} 基线规则`).toBeTruthy();
      expect(darkBody, `${target.selector} 深色分支规则`).toBeTruthy();
    });

    it(`${target.name}：底色仍是 info 实心（主 CTA 不降级成淡染 / 透明 / 灰）`, () => {
      const bg = decl(baseBody, 'background').replace(/\s+/g, '');
      expect(bg).toBe('var(--state-info)');
      // 深色分支只改字色，不许顺手把底色也改掉
      expect(decl(darkBody, 'background')).toBe('');
    });

    it(`${target.name}：浅色字色走 --text-on-accent、深色字色走 --surface-page`, () => {
      expect(decl(baseBody, 'color')).toBe('var(--text-on-accent)');
      expect(decl(darkBody, 'color')).toBe('var(--surface-page)');
    });

    it(`${target.name}：颜色一律走 token，不写死 hex（#fff 也算）`, () => {
      expect(baseBody ?? '').not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(darkBody ?? '').not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    });

    it(`${target.name}：字重仍是 600（主按钮没被削），尺寸声明仍在`, () => {
      expect(decl(baseBody, 'font-weight')).toBe('600');
      // 尺寸/形状不属本单改动范围：height（弹层）或 min-height（登录页）必须还在
      const size = decl(baseBody, 'height') || decl(baseBody, 'min-height');
      expect(size, '按钮高度声明').toBeTruthy();
    });
  }
});

/* -------------------------------------------------------------------------- *
 * 数值级：把 tokens.css 的四套预设解开，算真实对比度
 * -------------------------------------------------------------------------- */

type Rgb = { r: number; g: number; b: number };

function parseHex(value: string): Rgb {
  const raw = value.trim().replace(/^#/, '');
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    throw new Error(`不是可解析的 hex 色值：${value}`);
  }
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

function luminance({ r, g, b }: Rgb): number {
  const channel = (c: number): number => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 把 tokens.css 的 `:root` 变量表按选择器收成 Map（只认纯 hex 值，alias 跳过）。 */
function tokenRules(): Rule[] {
  return parseRules(stripComments(readFileSync(TOKENS, 'utf8')));
}

function varsOf(rules: Rule[], selector: string): Record<string, string> {
  const body = ruleBody(rules, selector);
  if (!body) {
    throw new Error(`tokens.css 里找不到选择器 ${selector}`);
  }
  const out: Record<string, string> = {};
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    out[match[1].trim()] = match[2].trim();
  }
  return out;
}

const tokenRuleList = tokenRules();
const darkBase = varsOf(tokenRuleList, ':root');
const lightVars = varsOf(tokenRuleList, ":root[data-theme='light']");
const lightBlueVars = varsOf(tokenRuleList, ":root[data-theme='light'][data-theme-preset='light-blue']");
const darkBlackVars = varsOf(tokenRuleList, ":root[data-theme='dark'][data-theme-preset='dark-black']");

/** 四套主题预设的 token 叠加结果（深色以 `:root` 为底、浅色再加 light 块）。 */
const PRESETS: Array<{ key: string; vars: Record<string, string>; ink: string }> = [
  { key: 'dark（默认）', vars: darkBase, ink: '--surface-page' },
  { key: 'light', vars: { ...darkBase, ...lightVars }, ink: '--text-on-accent' },
  {
    key: 'light-blue',
    vars: { ...darkBase, ...lightVars, ...lightBlueVars },
    ink: '--text-on-accent',
  },
  {
    key: 'dark-black',
    vars: { ...darkBase, ...darkBlackVars },
    ink: '--surface-page',
  },
];

describe('#757 手机端主按钮配色 · 四套主题预设的 WCAG 对比度', () => {
  it('两处主按钮的「字 / 底」对比度都 ≥ 4.5:1（AA 正文级）', () => {
    for (const preset of PRESETS) {
      const fill = preset.vars['--state-info'];
      const ink = preset.vars[preset.ink];
      expect(fill, `${preset.key} --state-info`).toBeTruthy();
      expect(ink, `${preset.key} ${preset.ink}`).toBeTruthy();
      const ratio = contrast(parseHex(ink), parseHex(fill));
      // 深色系亮蓝底 + 墨字、浅色系深蓝底 + 近白字，两套都要过 4.5
      expect(ratio, `${preset.key}：${ink} 压 --state-info (${fill})`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('共享 token 没被本单改掉：--state-info / --text-on-accent 的深色取值仍是原值', () => {
    // 这两条是「不许改共享 token 全局取值」的回归网（改了会波及全站）
    expect(darkBase['--state-info']).toBe('#78b8ee');
    expect(lightVars['--state-info']).toBe('#2f6fb2');
    expect(darkBase['--text-on-accent']).toBe('#eef6ff');
    expect(lightVars['--text-on-accent']).toBe('#fbfbfb');
  });
});
