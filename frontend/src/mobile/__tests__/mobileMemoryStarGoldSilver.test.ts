/**
 * #763 守卫「手机端记忆星标 = PC 同款：单颗 ★ + 金/银分档配色」。
 *
 * 背景：Operator 2026-12-27 对 #758 的修正 ——「应该是金星和银星，不是两颗星」「参考 pc 端」。
 * 手机端原先用 `★★`（summary）/ `★`（title）两个符号表达档位；现在与 PC 一致：
 * 符号恒为单颗 `★`，档位改为 `data-star-level` 上的金/银配色，另用 `aria-label`/`title`
 * 补回档位文字（PC `starBadgeHint()` 同一批文案键）。
 *
 * 单测跑在 happy-dom 里、scoped 样式不生效，所以这里不比计算样式（真实浏览器读数与截图见
 * 交付说明与 `shared/763-证据-小程/`）。本文件守两类东西：
 *
 * A. 源码级（改回去会红）：
 *    1. `.mx-memory__star[data-star-level='summary']` 是**金** = `var(--state-warning)`（与 PC 同一 token）；
 *    2. `.mx-memory__star[data-star-level='title']` 是**银** = `color-mix(in srgb, var(--text-secondary) 55%, 近白 45%)`
 *       —— PC 同款公式，只是把 PC 写死的 `#ffffff` 换成近白 token `--text-on-accent`；
 *    3. 这三条规则体里不写死 hex（颜色**一律走 token**）；
 *    4. 手机端源码里不再出现 `★★`（退回双星会红）。
 * B. 数值级（从 `theme/tokens.css` 解开四套预设自己算 WCAG）：
 *    1. 深色两套（dark / dark-black）金、银对列表行底（`--surface-panel`）都 ≥ 4.5:1；
 *    2. 四套预设里金 ≠ 银（档位确实分得开）；
 *    3. 浅色两套的对比度与「PC 同款取色（#ffffff 版）」之差 ≤ 0.1 —— 守跨端一致，
 *       而不是手机端自己拍一个数。
 *
 * ⚠️ 浅色系金/银的**绝对值**只有 ~2.4:1（PC 浅色是 2.41 / 2.36，与手机端同档）——
 * 这是「与 PC 同款取色」的必然结果，所以这里**没有**写成 4.5 门槛（那会把 PC 同款取色本身判死）；
 * 要不要给浅色系另设更强的星标色（会偏离 PC 取色，或需要新 token）是 PM/设计决策。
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
const PANEL = join(SRC_DIR, 'mobile', 'components', 'agent', 'MobileAgentMemoryPanel.vue');
const VIEW = join(SRC_DIR, 'mobile', 'components', 'agent', 'agentCardView.ts');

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
    rules.push({ selectors: selectorText.split(',').map((part) => part.trim()), body: match[2] });
  }
  return rules;
}

function ruleBody(rules: Rule[], selector: string): string | undefined {
  const hit = rules.filter((rule) => rule.selectors.includes(selector));
  return hit.length > 0 ? hit.map((rule) => rule.body).join('\n') : undefined;
}

function decl(body: string | undefined, property: string): string {
  if (!body) {
    return '';
  }
  const match = body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`));
  return match ? match[1].trim() : '';
}

const panelRules = parseRules(styleBlock(PANEL));

const GOLD_SELECTOR = ".mx-memory__star[data-star-level='summary']";
const SILVER_SELECTOR = ".mx-memory__star[data-star-level='title']";
const BASE_SELECTOR = '.mx-memory__star';

describe('#763 手机端记忆星标 · 金/银分档源码守卫', () => {
  it('守卫自身有效：样式块能解析出规则，金/银/基三条规则都在（防解析失效假绿）', () => {
    expect(panelRules.length).toBeGreaterThan(5);
    expect(ruleBody(panelRules, BASE_SELECTOR), BASE_SELECTOR).toBeTruthy();
    expect(ruleBody(panelRules, GOLD_SELECTOR), GOLD_SELECTOR).toBeTruthy();
    expect(ruleBody(panelRules, SILVER_SELECTOR), SILVER_SELECTOR).toBeTruthy();
  });

  it('金（summary）= --state-warning，与 PC 同一 token', () => {
    expect(decl(ruleBody(panelRules, GOLD_SELECTOR), 'color')).toBe('var(--state-warning)');
    // 基规则（没带 data-star-level 时的兜底）也是金，不会退成别的色
    expect(decl(ruleBody(panelRules, BASE_SELECTOR), 'color')).toBe('var(--state-warning)');
  });

  it('银（title）= PC 同款公式 color-mix(text-secondary 55%, 近白 45%)，用 token 不用写死白', () => {
    const silver = decl(ruleBody(panelRules, SILVER_SELECTOR), 'color').replace(/\s+/g, ' ');
    expect(silver).toBe('color-mix(in srgb, var(--text-secondary) 55%, var(--text-on-accent) 45%)');
  });

  it('三条星标规则里不写死 hex（颜色一律走 token）', () => {
    for (const selector of [BASE_SELECTOR, GOLD_SELECTOR, SILVER_SELECTOR]) {
      expect(ruleBody(panelRules, selector) ?? '', selector).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });

  it('手机端的**代码**里不再出现「★★」：星标符号只有一种，档位交给颜色与文案', () => {
    // 注释里会拿「★★」当反例讲历史，所以先剥注释再看代码本身
    const stripCode = (file: string): string =>
      stripComments(readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, ''));
    expect(stripCode(PANEL)).not.toContain('★★');
    expect(stripCode(VIEW)).not.toContain('★★');
  });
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

function mix(a: Rgb, b: Rgb, bWeight: number): Rgb {
  return {
    r: a.r * (1 - bWeight) + b.r * bWeight,
    g: a.g * (1 - bWeight) + b.g * bWeight,
    b: a.b * (1 - bWeight) + b.b * bWeight,
  };
}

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

/**
 * 列表行星标背后的底：`.mx-memory` 落在 SettingsSection 里，底色是 `--surface-panel`
 * （浅色那两套是半透明白，叠在 `--surface-page` 上按最坏情况取纯白）。
 */
const PRESETS: Array<{ key: string; vars: Record<string, string>; dark: boolean }> = [
  { key: 'dark（默认）', vars: darkBase, dark: true },
  { key: 'light', vars: { ...darkBase, ...lightVars }, dark: false },
  { key: 'light-blue', vars: { ...darkBase, ...lightVars, ...lightBlueVars }, dark: false },
  { key: 'dark-black', vars: { ...darkBase, ...darkBlackVars }, dark: true },
];

/**
 * 行底 = `--surface-panel` 叠在 `--surface-page` 上的合成色。
 * 深色两套是纯 hex；浅色两套是 `rgba(255, 255, 255, 0.88)`（半透明，必须按 alpha 合成，
 * 直接拿 `--surface-page` 当底会把 light-blue 的 #edf3fb 算进去，读数偏低）。
 */
function panelBg(vars: Record<string, string>): Rgb {
  const page = parseHex(vars['--surface-page']);
  const raw = (vars['--surface-panel'] ?? '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(raw)) {
    return parseHex(raw);
  }
  const rgba = raw.match(/^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/);
  if (!rgba) {
    throw new Error(`解析不了 --surface-panel：${raw}`);
  }
  const alpha = Number(rgba[4]);
  const over = (channel: number, base: number): number => channel * alpha + base * (1 - alpha);
  return {
    r: over(Number(rgba[1]), page.r),
    g: over(Number(rgba[2]), page.g),
    b: over(Number(rgba[3]), page.b),
  };
}

describe('#763 记忆星标 · 四套主题预设的金/银可辨性', () => {
  it('深色两套：金、银对行底都 ≥ 4.5:1（AA 正文级）', () => {
    for (const preset of PRESETS.filter((p) => p.dark)) {
      const bg = panelBg(preset.vars);
      const gold = parseHex(preset.vars['--state-warning']);
      const silver = mix(parseHex(preset.vars['--text-secondary']), parseHex(preset.vars['--text-on-accent']), 0.45);
      expect(contrast(gold, bg), `${preset.key} 金星`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(silver, bg), `${preset.key} 银星`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('四套预设下金 ≠ 银（档位真的分得开，不是同一种颜色）', () => {
    for (const preset of PRESETS) {
      const gold = preset.vars['--state-warning'];
      const silver = mix(parseHex(preset.vars['--text-secondary']), parseHex(preset.vars['--text-on-accent']), 0.45);
      const silverHex = [silver.r, silver.g, silver.b]
        .map((v) => Math.round(v).toString(16).padStart(2, '0'))
        .join('');
      expect(silverHex, preset.key).not.toBe(gold.replace('#', '').toLowerCase());
    }
  });

  it('浅色两套：与 PC 同款取色（白写死 #ffffff 版）的对比度之差 ≤ 0.1（跨端一致）', () => {
    for (const preset of PRESETS.filter((p) => !p.dark)) {
      const bg = panelBg(preset.vars);
      const textSecondary = parseHex(preset.vars['--text-secondary']);
      const mobileSilver = mix(textSecondary, parseHex(preset.vars['--text-on-accent']), 0.45);
      const pcSilver = mix(textSecondary, { r: 255, g: 255, b: 255 }, 0.45);
      const diff = Math.abs(contrast(mobileSilver, bg) - contrast(pcSilver, bg));
      expect(diff, `${preset.key} 与 PC 取色的对比度差`).toBeLessThanOrEqual(0.1);
      // 地板（不是达标线）：浅色下银星至少得比纯白底明显，别回退成看不见的浅灰
      expect(contrast(mobileSilver, bg), `${preset.key} 银星地板`).toBeGreaterThanOrEqual(2.2);
    }
  });
});
