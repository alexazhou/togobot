import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * #725：`ActivityToolResult`（工具结果）与 `ActivityEditDiff`（edit diff）展开态的右侧让位带。
 *
 * 背景：Operator 12-25 反馈手机端活动卡片右侧空白过多。#719 只改了被点名的「发言 / 思考」，
 * 同一套展开态 `padding-right: 36px` 让位带还挂在工具结果与 edit diff 上 —— 本单补齐。
 *
 * 这里只钉「哪条规则挂在哪」这类 happy-dom 量不到的静态口径；真实像素（压字 / 溢出 / 折叠态不变）
 * 由浏览器实测取证，见交付说明。
 */

/** 按顶层逗号切选择器（`:not(a, b)` / `:has(a, b)` 里的逗号不算分隔符）。 */
function splitSelectors(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      out.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.map((item) => item.replace(/\s+/g, ' ').trim()).filter((item) => item.length > 0);
}

/** 取某个 .vue 的 `<style>` 段（去掉注释），按选择器归并成「selector -> 声明块」。 */
function styleRulesOf(file: string): Map<string, string> {
  const source = readFileSync(file, 'utf8');
  const style = (source.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? '';
  const stripped = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map<string, string>();
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let matched = pattern.exec(stripped);
  while (matched) {
    for (const selector of splitSelectors(matched[1])) {
      rules.set(selector, `${rules.get(selector) ?? ''}\n${matched[2]}`);
    }
    matched = pattern.exec(stripped);
  }
  return rules;
}

const TOOL_RESULT_RULES = styleRulesOf('src/components/agent/activity/ActivityToolResult.vue');
const EDIT_DIFF_RULES = styleRulesOf('src/components/agent/activity/ActivityEditDiff.vue');
const EDIT_DIFF_SRC = readFileSync('src/components/agent/activity/ActivityEditDiff.vue', 'utf8');
const MOBILE_PANEL = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');

const declOf = (rules: Map<string, string>, selector: string): string => rules.get(selector) ?? '';
const selectorsWhere = (rules: Map<string, string>, pattern: RegExp): string[] =>
  [...rules.entries()].filter(([, decl]) => pattern.test(decl)).map(([selector]) => selector);

const TOOL_RESULT = '.agent-activity-item__tool-result';
const TOOL_MD = `${TOOL_RESULT}--markdown`;
const TOOL_EXPANDED = `${TOOL_RESULT}--expanded`;
const EDIT_DIFF = '.agent-activity-edit-diff';

describe('#725 工具结果（ActivityToolResult）展开态改用尾部浮块', () => {
  it('主诉：展开态不再给整块挂 padding-right 让位带；让位带只剩「末块代码块」一条', () => {
    // 展开态整块（含 wrap）不许再有 padding-right
    expect(declOf(TOOL_RESULT_RULES, TOOL_RESULT)).not.toMatch(/padding-right:\s*[1-9]\d*px/);
    expect(declOf(TOOL_RESULT_RULES, '.agent-activity-item__tool-result-wrap')).not.toMatch(
      /padding-right:\s*[1-9]\d*px/,
    );

    const banded = selectorsWhere(TOOL_RESULT_RULES, /padding-right:\s*[1-9]\d*px/);
    expect(banded.length).toBeGreaterThanOrEqual(1);
    for (const selector of banded) {
      // 只允许「markdown 末块是代码块」这一类（#731 起折叠态那条也让掉了）
      expect(selector, `${selector}：只允许 markdown 末块代码块的让位带`).toMatch(/markdown-code-block/);
    }
  });

  it('#731 折叠态也不再挂整列让位带（5 行裁切 / 10em 截断都用满卡片宽度）', () => {
    const collapsedBand = declOf(
      TOOL_RESULT_RULES,
      '.agent-activity-item__tool-result-wrap--collapsible .agent-activity-item__tool-result:not(.agent-activity-item__tool-result--expanded)',
    );
    expect(collapsedBand).not.toMatch(/padding-right:\s*[1-9]\d*px/);
    // 折叠态也不许改用浮块 / 底部让位（Operator 21:20：不得压字不再作为要求）
    expect(
      declOf(TOOL_RESULT_RULES, `${TOOL_MD}${TOOL_RESULT}--collapsed`),
    ).not.toMatch(/padding-bottom|padding-right/);
  });

  it('非 markdown 形态：展开态的浮块挂在 `<p>` 自身的 ::after 上（pre-wrap 自动折行）', () => {
    const tail = declOf(
      TOOL_RESULT_RULES,
      `${TOOL_EXPANDED}:not(${TOOL_MD})::after`,
    );
    expect(tail).toContain('float: right');
    expect(tail).toMatch(/width:\s*36px/);
    expect(tail).toMatch(/height:\s*32px/);
  });

  it('markdown 形态：`.markdown-content` 展开态变成 flow-root，浮块挂在末块链的叶子块上', () => {
    expect(declOf(TOOL_RESULT_RULES, `${TOOL_EXPANDED}${TOOL_MD} :deep(> .markdown-content)`)).toContain(
      'display: flow-root',
    );

    const floats = selectorsWhere(
      TOOL_RESULT_RULES,
      /\bfloat:\s*right/,
    ).filter((selector) => selector.includes(':deep('));
    expect(floats.length).toBeGreaterThanOrEqual(6);

    // 末块本身是文本块 / 列表末项 / 引用块末子块 / 松散列表末 p / 表格末格 —— 五条挂点链都在
    expect(floats.some((s) => /> \.markdown-content > :last-child:not\(ul, ol, blockquote, table, div, pre, hr\)/.test(s))).toBe(true);
    expect(floats.some((s) => /> \.markdown-content > ul:last-child > li:last-child/.test(s))).toBe(true);
    expect(floats.some((s) => /> \.markdown-content > blockquote:last-child > :last-child/.test(s))).toBe(true);
    expect(floats.some((s) => /> \.markdown-content > ul:last-child > li:last-child > p:last-child/.test(s))).toBe(true);
    expect(floats.some((s) => /> \.markdown-content > table:last-child > tbody:last-child > tr:last-child > td:last-child/.test(s))).toBe(true);

    // 还套着块级子元素的容器块不许当挂点（否则浮块排到块后：既不让位、白占 32px 高）
    for (const selector of floats) {
      if (/table:last-child/.test(selector) || /> p:last-child\)::after$/.test(selector)) continue;
      expect(selector, `${selector} 没有把容器块挡在外面`).toMatch(
        /:not\(:has\(p, ul, ol,(?: li,)? blockquote, table, div, pre, hr\)\)\)::after$/,
      );
    }
  });

  it('所有尾部浮块尺寸一致：36×32，且不回到 `height: 100%` / `shape-outside`', () => {
    for (const selector of selectorsWhere(TOOL_RESULT_RULES, /\bfloat:\s*right/)) {
      const decl = declOf(TOOL_RESULT_RULES, selector);
      expect(decl, `${selector} 宽度不是 36px`).toMatch(/width:\s*36px/);
      expect(decl, `${selector} 高度不是 32px`).toMatch(/height:\s*32px/);
      expect(decl, `${selector} 又用回了百分比高度`).not.toContain('height: 100%');
      expect(decl, `${selector} 又用回了 shape-outside`).not.toMatch(/shape-outside/);
    }
  });

  it('markdown 末块是代码块：退回该块内的 36px 让位带，且不给它挂浮块', () => {
    expect(
      declOf(
        TOOL_RESULT_RULES,
        `${TOOL_EXPANDED}${TOOL_MD} :deep(> .markdown-content > :last-child.markdown-code-block)`,
      ),
    ).toMatch(/padding-right:\s*36px/);
    for (const selector of selectorsWhere(TOOL_RESULT_RULES, /\bfloat:\s*right/)) {
      expect(selector).not.toMatch(/markdown-code-block/);
    }
  });
});

describe('#725 edit diff（ActivityEditDiff）展开态改底部让位', () => {
  it('#731 折叠态与展开态都不再有整列 padding-right：展开态只在底部给箭头让出 32px', () => {
    expect(declOf(EDIT_DIFF_RULES, EDIT_DIFF)).not.toMatch(/padding-right:\s*[1-9]\d*px/);

    // #731：折叠态那条也让掉了 —— 整份样式里不再有 padding-right 让位带
    const banded = selectorsWhere(EDIT_DIFF_RULES, /padding-right:\s*[1-9]\d*px/);
    expect(banded).toEqual([]);
    // 折叠态也不许改用底部让位 / 浮块
    expect(
      declOf(EDIT_DIFF_RULES, `${EDIT_DIFF}--collapsible${EDIT_DIFF}--collapsed`),
    ).not.toMatch(/padding-bottom|padding-right/);

    const expanded = declOf(EDIT_DIFF_RULES, `${EDIT_DIFF}--collapsible:not(${EDIT_DIFF}--collapsed)`);
    // 32px = 手机端箭头视觉高（桌面 28px 也够），箭头贴底（bottom: 0）
    expect(expanded).toMatch(/padding-bottom:\s*32px/);
    expect(expanded).not.toMatch(/padding-right/);
  });

  it('不用浮块 / shape-outside：diff 行是 `pre`（不折行）+ flex 行，浮块收窄不了行盒', () => {
    const style = [...EDIT_DIFF_RULES.values()].join('\n');
    expect(style).not.toMatch(/\bfloat:\s*right/);
    expect(style).not.toMatch(/shape-outside/);
  });

  it('模板给了 `--collapsed` 类钩子（折叠态与展开态必须能区分）', () => {
    expect(EDIT_DIFF_SRC).toMatch(/'agent-activity-edit-diff--collapsed':\s*collapsible && collapsed/);
    expect(EDIT_DIFF_SRC).toMatch(/'agent-activity-edit-diff--collapsible':\s*collapsible/);
  });

  it('#718 的配色 token 一个都没动（本单只碰布局）', () => {
    expect(EDIT_DIFF_SRC).toContain('background: var(--edit-diff-bg)');
    expect(EDIT_DIFF_SRC).toContain('color: var(--edit-diff-text)');
    expect(EDIT_DIFF_SRC).toContain('var(--edit-diff-border)');
    expect(EDIT_DIFF_SRC).toContain('var(--edit-diff-add-bg)');
    expect(EDIT_DIFF_SRC).toContain('var(--edit-diff-del-bg)');
  });

  it('箭头与手机端 44×44 命中区未被本单改动', () => {
    expect(MOBILE_PANEL).toMatch(/\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle\)\s*\{[^}]*width:\s*32px/);
    expect(MOBILE_PANEL).toMatch(
      /\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle::after\)\s*\{[^}]*width:\s*44px/,
    );
  });
});
