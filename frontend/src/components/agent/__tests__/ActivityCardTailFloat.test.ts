import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * #719 手机端可折叠活动卡片「右侧留白过大」的静态样式契约。
 *
 * Operator 现场：手机端活动卡正文右侧空了一整列，看起来是折叠按钮占掉了一整列 —— 因为展开态
 * 给整块挂了 `padding-right: 36px`，每一行都少用 36px。
 *
 * 改法：整块让位带删掉，改成「尾部浮块」（36×32 的 `::after`，排进正文最后一个行盒），
 * 只有与右下角箭头同高的那一两行收窄。真实像素由浏览器实测取证（见交付说明），
 * 这里只钉住「哪条规则挂在哪」这类 happy-dom 量不到的静态口径。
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

const CHAT_REPLY_RULES = styleRulesOf('src/components/agent/activity/ActivityChatReply.vue');
const REASONING_RULES = styleRulesOf('src/components/agent/activity/ActivityReasoning.vue');
const MOBILE_PANEL = readFileSync('src/mobile/components/agent/MobileAgentActivityPanel.vue', 'utf8');

const declOf = (rules: Map<string, string>, selector: string): string => rules.get(selector) ?? '';
const selectorsWhere = (rules: Map<string, string>, pattern: RegExp): string[] =>
  [...rules.entries()].filter(([, decl]) => pattern.test(decl)).map(([selector]) => selector);

describe('#719 活动卡片展开态「尾部浮块」挂点', () => {
  it('发言正文：浮块只挂在末块链的叶子块上（容器块会让浮块掉到块后、白占 32px 高）', () => {
    const floats = selectorsWhere(CHAT_REPLY_RULES, /\bfloat:\s*right/);
    expect(floats.length).toBeGreaterThanOrEqual(4);

    // ① 末块自身是文本块（p / h1–h6）
    expect(floats.some((s) => /:deep\(> \.markdown-content > :last-child:not\(ul, ol, blockquote, table, div, pre, hr\)/.test(s))).toBe(true);
    // ② 末块是列表 → 落到最后一个 li
    expect(floats.some((s) => /:deep\(> \.markdown-content > ul:last-child > li:last-child/.test(s))).toBe(true);
    expect(floats.some((s) => /:deep\(> \.markdown-content > ol:last-child > li:last-child/.test(s))).toBe(true);
    // ③ 末块是引用块 → 落到它最后一个子块
    expect(floats.some((s) => /:deep\(> \.markdown-content > blockquote:last-child > :last-child/.test(s))).toBe(true);
    // ④ 松散列表（li 里包 <p>）→ 再下钻一层
    expect(floats.some((s) => /:deep\(> \.markdown-content > ul:last-child > li:last-child > p:last-child/.test(s))).toBe(true);
    // ⑤ 末块是表格 → 落到末行末格
    expect(floats.some((s) => /:deep\(> \.markdown-content > table:last-child > tbody:last-child > tr:last-child > td:last-child/.test(s))).toBe(true);

    // 挂着 `:last-child` 的「容器块」必须在挂点之前被排除掉：还套着块级子元素的元素不许当挂点
    // （否则浮块排到那个块之后 —— 实测会多占 32px 高且不让位）。
    for (const selector of floats) {
      // td 里是行内内容、p 里 markdown-it 不会嵌块级子元素：这两类挂点本身就是叶子，不需要 `:not(:has(...))`。
      if (/table:last-child/.test(selector) || /> p:last-child\)::after$/.test(selector)) continue;
      expect(selector, `${selector} 没有把「还套着块级子元素」的容器挡在外面`)
        .toMatch(/:not\(:has\(p, ul, ol,(?: li,)? blockquote, table, div, pre, hr\)\)\)::after$/);
    }
  });

  it('发言正文：末块是代码块时退回让位带（pre 不折行，浮块收窄不了行盒）', () => {
    const codeBlock = declOf(
      CHAT_REPLY_RULES,
      '.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > :last-child.markdown-code-block)',
    );
    expect(codeBlock).toMatch(/padding-right:\s*36px/);
    // 代码块本身不许再挂浮块（挂了也不会收窄，只会白占高度）
    for (const selector of selectorsWhere(CHAT_REPLY_RULES, /\bfloat:\s*right/)) {
      expect(selector).not.toMatch(/markdown-code-block/);
    }
  });

  it('发言正文：`.markdown-content` 在展开态变成 flow-root，包住尾部浮块', () => {
    const deepRoot = '.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content)';
    expect(declOf(CHAT_REPLY_RULES, deepRoot)).toContain('display: flow-root');
    // 折叠态不参与（保持改前行为）：flow-root 只许出现在「可折叠 + 未折叠」的选择器里
    const flowRoots = selectorsWhere(CHAT_REPLY_RULES, /display:\s*flow-root/);
    expect(flowRoots.length).toBeGreaterThan(0);
    for (const selector of flowRoots) {
      expect(selector, `${selector}：折叠态不该有 flow-root`).toMatch(/:not\([^)]*--collapsed\)/);
    }
    expect(selectorsWhere(REASONING_RULES, /display:\s*flow-root/)).toEqual([]);
  });

  it('思考正文：浮块挂在正文块自身的 ::after 上（pre-wrap 行内文本）', () => {
    const tail = declOf(
      REASONING_RULES,
      '.agent-activity-item__reasoning--collapsible:not(.agent-activity-item__reasoning--collapsed)::after',
    );
    expect(tail).toContain('float: right');
    expect(tail).toMatch(/width:\s*36px/);
    expect(tail).toMatch(/height:\s*32px/);
  });

  it('所有尾部浮块尺寸一致：36×32（不取自正文块高度 ⇒ 不会重演 #646 的溢出）', () => {
    for (const [file, rules] of [['chat-reply', CHAT_REPLY_RULES], ['reasoning', REASONING_RULES]] as const) {
      for (const selector of selectorsWhere(rules, /\bfloat:\s*right/)) {
        // 折叠态那条 #646 的 `::before` 是例外（保持原样）
        if (/--collapsed::before$/.test(selector) && !/--collapsible/.test(selector)) continue;
        const decl = declOf(rules, selector);
        expect(decl, `${file} ${selector} 宽度不是 36px`).toMatch(/width:\s*36px/);
        expect(decl, `${file} ${selector} 高度不是 32px`).toMatch(/height:\s*32px/);
        expect(decl, `${file} ${selector} 又用回了百分比高度`).not.toContain('height: 100%');
        expect(decl, `${file} ${selector} 又用回了 shape-outside`).not.toMatch(/shape-outside/);
      }
    }
  });
});

describe('#719 不被本单改动的既有行为', () => {
  it('展开态整块不再有 padding-right 让位带（主诉）', () => {
    expect(declOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed)')).toBe('');
    expect(declOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsible:not(.agent-activity-item__reasoning--collapsed)')).toBe('');
    expect(declOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply')).not.toMatch(/padding-right:\s*[1-9]\d*px/);
    expect(declOf(REASONING_RULES, '.agent-activity-item__reasoning')).not.toMatch(/padding-right:\s*[1-9]\d*px/);
    // 让位带只能留在「末块是代码块」那一条（`pre` 不折行，浮块收窄不了行盒）；
    // 换到别的选择器上（例如给 `.markdown-content` 加回 padding-right）等效于复活主诉，一律不许。
    for (const [rules, name] of [[CHAT_REPLY_RULES, 'chat-reply'], [REASONING_RULES, 'reasoning']] as const) {
      for (const selector of selectorsWhere(rules, /padding-right:\s*[1-9]\d*px/)) {
        expect(selector, `${name} ${selector}：这里不该再有整列让位带`).toMatch(/--collapsible.*markdown-code-block/);
      }
    }
  });

  it('折叠态原样：10em / 6em 截断 + overflow: hidden，且不挂尾部浮块', () => {
    const chatCollapsed = declOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply--collapsed');
    expect(chatCollapsed).toContain('max-height: 10em');
    expect(chatCollapsed).toContain('overflow: hidden');
    expect(chatCollapsed).not.toContain('padding-right');

    const reasoningCollapsed = declOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsed');
    expect(reasoningCollapsed).toContain('max-height: 6em');
    expect(reasoningCollapsed).toContain('overflow: hidden');

    // 折叠态的选择器里不许出现 `::after` 尾部浮块
    for (const [rules, name] of [[CHAT_REPLY_RULES, 'chat-reply'], [REASONING_RULES, 'reasoning']] as const) {
      for (const selector of selectorsWhere(rules, /\bfloat:\s*right/)) {
        expect(selector, `${name} ${selector}：折叠态不该挂尾部浮块`).not.toMatch(/--collapsed::after/);
      }
    }
  });

  it('手机端箭头覆盖未变：视觉 32px + ::after 44×44 命中区', () => {
    const toggle = MOBILE_PANEL.match(/\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle\)\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(toggle).toMatch(/width:\s*32px/);
    expect(toggle).toMatch(/height:\s*32px/);
    const hit = MOBILE_PANEL.match(/\.mx-activity :deep\(\.agent-activity-item__chat-reply-toggle::after\)\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(hit).toMatch(/width:\s*44px/);
    expect(hit).toMatch(/height:\s*44px/);
    // 箭头仍贴右下角（尾部浮块就是按这个定位算的 36×32）
    expect(declOf(styleRulesOf('src/components/agent/activity/ActivityCollapseToggle.vue'), '.agent-activity-item__chat-reply-toggle'))
      .toMatch(/right:\s*2px/);
  });
});
