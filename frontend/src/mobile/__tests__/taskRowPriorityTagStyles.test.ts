/**
 * #671 守卫「手机端任务列表行的优先级 tag 按 priority 分档配色」。
 *
 * 背景：这个 tag 原来只写 `background: var(--surface-chip)` + `color: var(--text-secondary)`，
 * 深色主题下 `--surface-chip = --border-strong = #315a7e`（蓝底）+ `#8095ac` 亮字 = 2.35:1，
 * 且 HIGH / NORMAL / LOW 三档长得一样。
 *
 * 单元测试在 happy-dom 里跑，**scoped 样式不会被应用**，所以这里不做计算样式断言（真的
 * 对比度 / 计算值由 393px 浏览器实测取证，见验收报告）。这里只守住两件「改回去会红」的事：
 *
 * 1. tag 的配色**语义**：HIGH = danger 族、NORMAL = success 族、LOW（base）= text-secondary，
 *    并且与 PC 看板 `.task-kanban-card__priority` 同一套语义（不许自创第三套色）。
 * 2. 底色不再回到 `--surface-chip`（深色下它就是那条蓝底）。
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
const MOBILE_ROW = join(SRC_DIR, 'mobile', 'components', 'tasks', 'MobileTaskRow.vue');
const PC_KANBAN_CARD = join(SRC_DIR, 'components', 'console', 'tasks', 'TaskKanbanCard.vue');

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

/** 取 `color` 声明（排除 `background-color` 之类）。 */
function colorDecl(body: string | undefined): string {
  if (!body) {
    return '';
  }
  const match = body.match(/(?:^|[;\s])color:\s*([^;]+);/);
  return match ? match[1].trim() : '';
}

const dangerFamily = /var\(\s*--(?:state-)?danger\s*\)/;
const successFamily = /var\(\s*--(?:state-)?(?:success|good)\s*\)/;
const neutralFamily = /var\(\s*--text-secondary\s*\)/;

const mobileRules = parseRules(styleBlock(MOBILE_ROW));
const pcRules = parseRules(styleBlock(PC_KANBAN_CARD));

const MOBILE_TAG = '.mx-task-row__tag';
const MOBILE_HIGH = `${MOBILE_TAG}[data-priority='HIGH']`;
const MOBILE_NORMAL = `${MOBILE_TAG}[data-priority='NORMAL']`;
const LIGHT_HIGH = `:root[data-theme='light'] ${MOBILE_HIGH}`;
const LIGHT_NORMAL = `:root[data-theme='light'] ${MOBILE_NORMAL}`;

describe('#671 手机端任务行 · 优先级 tag 配色', () => {
  it('扫描到规则（防解析器失效导致整组断言假绿）', () => {
    expect(mobileRules.length).toBeGreaterThan(10);
    expect(ruleBody(mobileRules, MOBILE_TAG)).toBeTruthy();
    expect(pcRules.length).toBeGreaterThan(10);
    expect(ruleBody(pcRules, ".task-kanban-card__priority[data-priority='HIGH']")).toBeTruthy();
  });

  it('底色不再用 --surface-chip（深色下它就是 #315a7e 那条蓝底），也不再写死色值', () => {
    for (const selector of [MOBILE_TAG, MOBILE_HIGH, MOBILE_NORMAL]) {
      const body = ruleBody(mobileRules, selector);
      expect(body, selector).toBeTruthy();
      expect(body, selector).not.toContain('--surface-chip');
      expect(body, selector).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });

  it('三档语义：HIGH = danger 族、NORMAL = success 族、LOW（base）= text-secondary，且互不相同', () => {
    const high = colorDecl(ruleBody(mobileRules, MOBILE_HIGH));
    const normal = colorDecl(ruleBody(mobileRules, MOBILE_NORMAL));
    const base = colorDecl(ruleBody(mobileRules, MOBILE_TAG));

    expect(high).toMatch(dangerFamily);
    expect(normal).toMatch(successFamily);
    expect(base).toMatch(neutralFamily);

    expect(new Set([high, normal, base]).size).toBe(3);
  });

  it('与 PC 看板 .task-kanban-card__priority 是同一套语义色（不自创第三套）', () => {
    const pcHigh = colorDecl(ruleBody(pcRules, ".task-kanban-card__priority[data-priority='HIGH']"));
    const pcNormal = colorDecl(ruleBody(pcRules, ".task-kanban-card__priority[data-priority='NORMAL']"));
    const pcLow = colorDecl(ruleBody(pcRules, ".task-kanban-card__priority[data-priority='LOW']"));

    expect(pcHigh).toMatch(dangerFamily);
    expect(pcNormal).toMatch(successFamily);
    expect(pcLow).toMatch(neutralFamily);

    // 手机端与 PC 三档各自落在同一族（token 名可以不同：PC 走别名 --danger，手机走原名 --state-danger）
    expect(colorDecl(ruleBody(mobileRules, MOBILE_HIGH))).toMatch(dangerFamily);
    expect(colorDecl(ruleBody(mobileRules, MOBILE_NORMAL))).toMatch(successFamily);
    expect(colorDecl(ruleBody(mobileRules, MOBILE_TAG))).toMatch(neutralFamily);
  });

  it('浅色主题给 HIGH / NORMAL 的**文字**再压一档（10% 混色底是浅的，原色只有 3.24 / 2.81:1）', () => {
    const lightHigh = colorDecl(ruleBody(mobileRules, LIGHT_HIGH));
    const lightNormal = colorDecl(ruleBody(mobileRules, LIGHT_NORMAL));

    for (const [label, value, family] of [
      ['HIGH', lightHigh, dangerFamily],
      ['NORMAL', lightNormal, successFamily],
    ] as const) {
      expect(value, `${label} 浅色覆盖缺失`).toBeTruthy();
      expect(value, `${label} 浅色覆盖不再是语义色`).toMatch(family);
      // 必须是被 --text-primary 压深的混色，不是照抄原色
      expect(value, `${label} 浅色覆盖没压深`).toContain('color-mix(');
      expect(value, `${label} 浅色覆盖没压深`).toContain('--text-primary');
    }

    // 浅色覆盖必须真的不同于默认（深色）那条：否则等于没写
    expect(lightHigh).not.toBe(colorDecl(ruleBody(mobileRules, MOBILE_HIGH)));
    expect(lightNormal).not.toBe(colorDecl(ruleBody(mobileRules, MOBILE_NORMAL)));
  });
});
