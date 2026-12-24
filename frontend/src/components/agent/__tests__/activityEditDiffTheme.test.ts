/**
 * #718 守卫：edit diff 卡片的配色必须走主题 token，且两种主题下都可读。
 *
 * 背景：`9500b80f` 为了让 diff「默认展开 + 白底」，把 `ActivityEditDiff.vue` 的
 * `background` / `color` / 行号 / meta / 增删行**全写死成浅色那组字面量**
 * （`#ffffff` / `#213244` / `#6a7d93` / `#51647a` / `#1f7a45` / `#b42318`）。
 * 浅色看着没问题，暗色整块白 —— 单元测试全绿，只有截图看得见。
 *
 * 所以这里不测「有没有改」，测三件可观察的事：
 * 1. 组件样式里**没有写死色值**（只能 `var(--edit-diff-*)`）；写死一个字面量就会红；
 * 2. 两套主题都定义齐了这批 token，且**浅色解析出来仍等于改前那组字面量**（浅色不动）；
 * 3. 两种主题的对比度都够：正文 ≥ 7:1、行号 / meta / 增删行 ≥ 4.5:1；
 *    暗色卡片底色必须真的不是白的（亮度阈值），增删行底色与卡片底色可区分。
 *
 * 判据里的对比度是自己算的（WCAG 相对亮度），不依赖任何库。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function resolveSrcDir(): string {
  for (const candidate of [join(process.cwd(), 'src'), join(process.cwd(), 'frontend', 'src')]) {
    try {
      if (readFileSync(join(candidate, 'components/agent/activity/ActivityEditDiff.vue'), 'utf8')) {
        return candidate;
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  throw new Error('找不到 frontend/src：请在 frontend/ 下运行 vitest');
}

const SRC_DIR = resolveSrcDir();
const TOKENS = readFileSync(join(SRC_DIR, 'theme', 'tokens.css'), 'utf8');
const COMPONENT = readFileSync(
  join(SRC_DIR, 'components', 'agent', 'activity', 'ActivityEditDiff.vue'),
  'utf8',
);
const COMPONENT_STYLE = [...COMPONENT.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
  .map((m) => m[1])
  .join('\n');

const EDIT_DIFF_TOKENS = [
  '--edit-diff-bg',
  '--edit-diff-text',
  '--edit-diff-line-no',
  '--edit-diff-meta',
  '--edit-diff-border',
  '--edit-diff-add-bg',
  '--edit-diff-add-text',
  '--edit-diff-del-bg',
  '--edit-diff-del-text',
] as const;

/** 取 `selector { ... }` 的声明体（本文件只用它读两套主题块，不需要通用 CSS 解析）。 */
function blockBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) {
    throw new Error(`tokens.css 里找不到 ${selector} 块`);
  }
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') {
      depth += 1;
    } else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return css.slice(open + 1, i);
      }
    }
  }
  throw new Error(`${selector} 块没闭合`);
}

/** 从声明体里抽 `--name: value;`（value 允许带分号前的整行）。 */
function declarations(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(match[1], match[2].trim());
  }
  return map;
}

/**
 * 两套主题的 token 表：
 * - dark = `:root`（默认块，深色是默认主题）+ 其后的深色补充（`--backend-selected-*` 等与本单无关）；
 * - light = dark 作为底 + `:root[data-theme='light']` 覆盖。
 * 这样写是因为 tokens.css 的结构就是「:root 是暗色默认，light 块覆盖」。
 */
const DARK_TOKENS = declarations(blockBody(TOKENS, ':root'));
const LIGHT_TOKENS = new Map(DARK_TOKENS);
for (const [name, value] of declarations(blockBody(TOKENS, ":root[data-theme='light']"))) {
  LIGHT_TOKENS.set(name, value);
}

function parseHex(hex: string): [number, number, number] {
  const raw = hex.replace('#', '').trim();
  const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function toHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

function mixHex(a: string, b: string, ratioA: number): string {
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  return toHex([ar * ratioA + br * (1 - ratioA), ag * ratioA + bg * (1 - ratioA), ab * ratioA + bb * (1 - ratioA)]);
}

/** 把 token 值解析成 `#rrggbb`：支持字面量、`var(--x)`、`color-mix(in srgb, A p%, B)`（不含透明混色）。 */
function resolveColor(value: string, table: Map<string, string>, depth = 0): string {
  if (depth > 10) {
    throw new Error(`token 解析层数过深: ${value}`);
  }
  const text = value.trim();
  if (/^#[0-9a-f]{3,6}$/i.test(text)) {
    return toHex(parseHex(text));
  }
  const varMatch = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(text);
  if (varMatch) {
    const next = table.get(varMatch[1]);
    if (!next) {
      throw new Error(`token 未定义: ${varMatch[1]}`);
    }
    return resolveColor(next, table, depth + 1);
  }
  if (/^color-mix\(/i.test(text)) {
    // color-mix(in srgb, A p%, B) 或 color-mix(in srgb, A p%, B q%)（本仓两种写法都有）
    const inner = text.slice(text.indexOf('(') + 1, text.lastIndexOf(')'));
    const parts = inner.split(',').map((part) => part.trim());
    if (parts.length !== 3 || !/^in srgb$/i.test(parts[0])) {
      throw new Error(`只支持 color-mix(in srgb, …) : ${value}`);
    }
    const parseOperand = (operand: string): { color: string; percent: number | null } => {
      const match = /^(.*)\s+(\d+(?:\.\d+)?)%$/.exec(operand);
      if (match) {
        return { color: match[1].trim(), percent: Number(match[2]) };
      }
      return { color: operand.trim(), percent: null };
    };
    const left = parseOperand(parts[1]);
    const right = parseOperand(parts[2]);
    const ratioA =
      left.percent === null && right.percent === null
        ? 0.5
        : left.percent === null
          ? 1 - (right.percent as number) / 100
          : right.percent === null
            ? left.percent / 100
            : left.percent / (left.percent + right.percent);
    const a = resolveColor(left.color, table, depth + 1);
    const b = resolveColor(right.color, table, depth + 1);
    return mixHex(a, b, ratioA);
  }
  throw new Error(`解析不了的 token 取值: ${value}`);
}

function token(colorToken: string, table: Map<string, string>): string {
  const raw = table.get(colorToken);
  if (!raw) {
    throw new Error(`主题里缺 ${colorToken}`);
  }
  return resolveColor(raw, table);
}

function channelLuminance(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const [r, g, b] = parseHex(hex);
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('#718 edit diff 卡片配色跟随主题', () => {
  it('组件样式里不写死色值，九组颜色全部走 --edit-diff-* token', () => {
    // 去掉注释再查，注释里的示例色值不该算数
    const css = COMPONENT_STYLE.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
    for (const name of EDIT_DIFF_TOKENS) {
      expect(css, `组件样式必须用到 ${name}`).toContain(`var(${name})`);
    }
  });

  it('两套主题都定义齐了 --edit-diff-* token', () => {
    for (const table of [DARK_TOKENS, LIGHT_TOKENS]) {
      for (const name of EDIT_DIFF_TOKENS) {
        expect(table.has(name), `缺 ${name}`).toBe(true);
      }
    }
  });

  it('浅色解析出来仍是 9500b80f 那组白底取值（本单一个字没改浅色）', () => {
    expect(token('--edit-diff-bg', LIGHT_TOKENS)).toBe('#ffffff');
    expect(token('--edit-diff-text', LIGHT_TOKENS)).toBe('#213244');
    expect(token('--edit-diff-line-no', LIGHT_TOKENS)).toBe('#6a7d93');
    expect(token('--edit-diff-meta', LIGHT_TOKENS)).toBe('#51647a');
    expect(token('--edit-diff-add-text', LIGHT_TOKENS)).toBe('#1f7a45');
    expect(token('--edit-diff-del-text', LIGHT_TOKENS)).toBe('#b42318');
    // 增删行底色仍是「16% 状态色 + 白」的混色（#dbefea / #f9e3e1）
    expect(token('--edit-diff-add-bg', LIGHT_TOKENS)).toBe('#dbefea');
    expect(token('--edit-diff-del-bg', LIGHT_TOKENS)).toBe('#f9e3e1');
    // 浅色卡片仍无描边（transparent 不参与对比度计算）
    expect(LIGHT_TOKENS.get('--edit-diff-border')).toBe('transparent');
  });

  it('暗色不再是白底：卡片底色是深面，整块亮度远低于白', () => {
    const bg = token('--edit-diff-bg', DARK_TOKENS);
    expect(bg).not.toBe('#ffffff');
    expect(luminance(bg)).toBeLessThan(0.05);
    // 与所在活动条目面（--surface-activity-item）不是同一个色：卡片要读得出是「卡片」
    const activityBg = resolveColor(DARK_TOKENS.get('--surface-activity-item') ?? '', DARK_TOKENS);
    expect(bg).not.toBe(activityBg);
    expect(contrast(bg, activityBg)).toBeGreaterThan(1.1);
  });

  it('暗色对比度：正文 ≥ 7:1，行号 / meta / 增删行 ≥ 4.5:1', () => {
    const bg = token('--edit-diff-bg', DARK_TOKENS);
    expect(contrast(token('--edit-diff-text', DARK_TOKENS), bg)).toBeGreaterThanOrEqual(7);
    expect(contrast(token('--edit-diff-line-no', DARK_TOKENS), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('--edit-diff-meta', DARK_TOKENS), bg)).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(token('--edit-diff-add-text', DARK_TOKENS), token('--edit-diff-add-bg', DARK_TOKENS)),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(token('--edit-diff-del-text', DARK_TOKENS), token('--edit-diff-del-bg', DARK_TOKENS)),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('浅色对比度不低于改前（正文 ≥ 7:1、meta/删除行 ≥ 4.5:1、行号与新增行 ≥ 4.2:1 现状）', () => {
    // 浅色取值就是 9500b80f 现状、本单不动；这里只钉「不许退化」的下限
    // （现状实测：正文 13.09、meta 6.08、删除行 5.35、行号 4.23、新增行 4.47）。
    const bg = token('--edit-diff-bg', LIGHT_TOKENS);
    expect(contrast(token('--edit-diff-text', LIGHT_TOKENS), bg)).toBeGreaterThanOrEqual(7);
    expect(contrast(token('--edit-diff-meta', LIGHT_TOKENS), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('--edit-diff-line-no', LIGHT_TOKENS), bg)).toBeGreaterThanOrEqual(4.2);
    expect(
      contrast(token('--edit-diff-add-text', LIGHT_TOKENS), token('--edit-diff-add-bg', LIGHT_TOKENS)),
    ).toBeGreaterThanOrEqual(4.2);
    expect(
      contrast(token('--edit-diff-del-text', LIGHT_TOKENS), token('--edit-diff-del-bg', LIGHT_TOKENS)),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('两套主题里增删行底色都能与卡片底色区分开（≥ 1.15:1）', () => {
    for (const [name, table] of [
      ['dark', DARK_TOKENS],
      ['light', LIGHT_TOKENS],
    ] as const) {
      const bg = token('--edit-diff-bg', table);
      expect(contrast(token('--edit-diff-add-bg', table), bg), `${name} add 行`).toBeGreaterThanOrEqual(1.15);
      expect(contrast(token('--edit-diff-del-bg', table), bg), `${name} del 行`).toBeGreaterThanOrEqual(1.15);
    }
  });
});
