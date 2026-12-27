/**
 * #754 守卫「手机端任务列表页 · 顶部筛选 chip 选中态配色」。
 *
 * 背景：`.mx-filters__chip--active` 原先是 `background: var(--state-info)` 实心 +
 * `color: var(--text-on-accent, #fff)` 近白字（#508）。深色主题下 `--state-info`
 * = #78b8ee、`--text-on-accent` = #eef6ff → 对比度只有 1.95:1，且一整块高亮蓝在深色页头里
 * 非常突兀（Operator 2026-12-26 反馈）。#754 改成「info 淡染底 + `--text-primary` 文字 +
 * info 混边框」，字重 600 保留。
 *
 * 单测跑在 happy-dom 里，**scoped 样式不会被应用**，所以这里不做计算样式断言（真的对比度
 * 与截图取证见交付报告）。这里只守住「改回去会红」的四件事：
 *
 * 1. 选中态底色**不再是 info 实心**——必须是 `color-mix(... var(--state-info) ...)` 的淡染；
 * 2. 选中态文字不再是 `--text-on-accent`（近白色，压浅底等于隐形），而是 `--text-primary`；
 * 3. 不许写死 hex（`--text-on-accent, #fff` 这种 fallback 也算）；
 * 4. 未选中态仍是透明底 + 选中态仍是加粗，保证选中 / 未选中一眼分得清、选中仍最醒目。
 *
 * 读源码用 `node:fs` 而不是 vite 的 `?raw`：CSS 在 vitest 里被 stub 成空串
 * （同 `reused-pc-styles.test.ts` 的注释）。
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
const TASKS_PAGE = join(SRC_DIR, 'mobile', 'pages', 'MobileTasksPage.vue');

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

const CHIP = '.mx-filters__chip';
const CHIP_ACTIVE = `${CHIP}--active`;

const rules = parseRules(styleBlock(TASKS_PAGE));
const chipBody = ruleBody(rules, CHIP);
const activeBody = ruleBody(rules, CHIP_ACTIVE);

describe('#754 手机端任务列表 · 筛选 chip 选中态配色', () => {
  it('扫描到规则（防解析器失效导致整组断言假绿）', () => {
    expect(rules.length).toBeGreaterThan(10);
    expect(chipBody, '未选中态规则').toBeTruthy();
    expect(activeBody, '选中态规则').toBeTruthy();
  });

  it('选中态底色不再是 `--state-info` 实心，而是 info 淡染（color-mix + --surface-pill）', () => {
    const bg = decl(activeBody, 'background');
    expect(bg).toBeTruthy();
    // 实心：background 直接就是 var(--state-info)（#508 的写法）——必须不再是它
    expect(bg.replace(/\s+/g, '')).not.toBe('var(--state-info)');
    expect(bg).toContain('color-mix(');
    expect(bg).toContain('--state-info');
    expect(bg).toContain('--surface-pill');
  });

  it('选中态文字用 `--text-primary`，不再用 `--text-on-accent`（深色下近白压浅底=隐形）', () => {
    const color = decl(activeBody, 'color');
    expect(color).toBe('var(--text-primary)');
    expect(activeBody).not.toContain('--text-on-accent');
  });

  it('不写死 hex（`--text-on-accent, #fff` 这种 fallback 也算），颜色一律走 token', () => {
    expect(activeBody).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(chipBody).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('选中 / 未选中仍一眼分得清：未选中透明底 + 选中态有填充且加粗', () => {
    const idleBg = decl(chipBody, 'background');
    const activeBg = decl(activeBody, 'background');
    expect(idleBg.replace(/\s+/g, '')).toBe('transparent');
    expect(activeBg.replace(/\s+/g, '')).not.toBe('transparent');
    expect(activeBg).not.toBe(idleBg);
    expect(decl(activeBody, 'font-weight')).toBe('600');
    // 文字也不是同一个 token（选中态更亮 / 未选中态更灰）
    expect(decl(activeBody, 'color')).not.toBe(decl(chipBody, 'color'));
    // 选中态有明确边框（淡染底在浅色主题下必须靠它把边勾出来），且不再是 transparent
    expect(decl(activeBody, 'border-color').replace(/\s+/g, '')).not.toBe('transparent');
  });
});
