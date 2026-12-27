/**
 * #756 守卫：edit diff 行底色要跟着「滚动内容宽」走，不能只在容器视口宽内铺。
 *
 * 背景：`.agent-activity-edit-diff__body` 是 `overflow-x: auto` 的滚动容器，行元素
 * `code.agent-activity-edit-diff__line` 是它的**块级**子元素 —— 块级子元素的盒子宽度只等于
 * 容器的内容盒宽（实测 323px），而滚动内容宽是 950px。往右滚时行盒随内容左移，右边界到不了
 * 内容右侧 ⇒ add / del 行的 `background` 中途断掉（Operator 2026-12-27 截图 482）。
 *
 * 修法是把 `__body` 改成单列网格 `grid-template-columns: minmax(max-content, 100%)`：列宽取
 * 「最宽行内容宽」与「容器宽」的较大者，所有行作为 grid item 一律 stretch 到列宽。
 *
 * 单测跑在 happy-dom 里**量不到布局**，所以这里守的是四件「改回去会红」的静态口径
 * （真实像素读数由 393px 浏览器实测取证，见交付报告与证据目录）：
 *
 * 1. `__body` 仍是横向滚动容器（`overflow-x: auto`），且被改成单列网格、列宽取 max-content；
 * 2. `__body` 的列宽**不是**把 `100%` 写在 minmax 第一位（`minmax(100%, max-content)` 会把
 *    base size 钉在容器宽、剩余空间 0，track 长不到内容宽 —— 实测行宽仍是 323px，等于没修）；
 * 3. 行元素自己不许写 `width: max-content`（那样每行按各自文字宽撑开，短行底色参差不齐），
 *    且它必须是可拉伸的块级/flex 盒子（不许退回 inline）；
 * 4. add / del 的底色仍然挂在行盒上、仍走 `--edit-diff-*` token（不写死色值）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
const COMPONENT = join(SRC_DIR, 'components', 'agent', 'activity', 'ActivityEditDiff.vue');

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

const BODY = '.agent-activity-edit-diff__body';
const LINE = '.agent-activity-edit-diff__line';

const rules = parseRules(styleBlock(COMPONENT));
const bodyBody = ruleBody(rules, BODY);
const lineBody = ruleBody(rules, LINE);

describe('#756 edit diff 行底色跟着滚动内容宽', () => {
  it('扫描到规则（防解析器失效导致整组断言假绿）', () => {
    expect(rules.length).toBeGreaterThan(5);
    expect(bodyBody, '未找到 __body 规则').toBeTruthy();
    expect(lineBody, '未找到 __line 规则').toBeTruthy();
  });

  it('__body 是横向滚动容器，且改成单列网格、列宽取 max-content', () => {
    const body = bodyBody ?? '';
    expect(decl(body, 'overflow-x').replace(/\s+/g, '')).toBe('auto');
    expect(decl(body, 'display').replace(/\s+/g, '')).toBe('grid');
    const columns = decl(body, 'grid-template-columns').replace(/\s+/g, '');
    expect(columns, '列宽必须用 max-content 撑到最宽行').toContain('max-content');
    // 单列（不许写死像素/百分比列宽）
    expect(columns.replace(/\s+/g, '')).not.toMatch(/grid-template-columns:\s*\d/);
  });

  it('列宽不是 `minmax(100%, max-content)`（base size 被 100% 钉死，track 长不到内容宽）', () => {
    const columns = decl(bodyBody, 'grid-template-columns').replace(/\s+/g, '');
    expect(columns, '100% 不能写在 minmax 的第一位').not.toBe('minmax(100%,max-content)');
    // 允许的写法：minmax(max-content, 100%)（最宽行 vs 容器宽取大者）
    expect(columns).toBe('minmax(max-content,100%)');
  });

  it('行元素不许自己写 width: max-content（短行底色会参差不齐），且仍是可拉伸的块级盒子', () => {
    const line = lineBody ?? '';
    expect(line).not.toContain('max-content');
    expect(decl(line, 'width')).toBe('');
    const display = decl(line, 'display').replace(/\s+/g, '');
    expect(['flex', 'block', 'grid']).toContain(display);
  });

  it('add / del 的底色仍挂在行盒上并走 --edit-diff-* token（不写死色值）', () => {
    for (const [kind, bg] of [
      ['add', '--edit-diff-add-bg'],
      ['del', '--edit-diff-del-bg'],
    ] as const) {
      const body = ruleBody(rules, `${LINE}[data-kind='${kind}']`);
      expect(body, `${kind} 行规则缺失`).toBeTruthy();
      expect(decl(body, 'background')).toBe(`var(${bg})`);
    }
    expect(styleBlock(COMPONENT)).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
