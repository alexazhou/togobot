import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ActivityCollapseToggle from '../activity/ActivityCollapseToggle.vue';
import i18n from '../../../i18n';

/**
 * #614 活动卡片折叠控件的契约。
 *
 * Operator 现场：手机端活动卡正文被截断后，**下面一整行**居中写着「展开」两个字，
 * 只放了两个字就占掉一行高度。改成箭头图标后：
 * - 只有图标、没有文字（`text()` 为空），语义靠 `aria-label` / `title`；
 * - 折叠态朝下（`aria-expanded="false"`、无 `--expanded` 类），展开态旋转 180° 朝上；
 * - 点击仍然只 emit 一次 `toggle`（状态由父组件持有，与拆分前一致）。
 */
function mountToggle(collapsed: boolean) {
  return mount(ActivityCollapseToggle, {
    props: { collapsed },
    global: { plugins: [i18n] },
  });
}

describe('ActivityCollapseToggle 图标按钮', () => {
  it('折叠态：朝下的箭头图标 + aria-label/title=「展开」+ aria-expanded=false', () => {
    const wrapper = mountToggle(true);
    const button = wrapper.get('button');

    expect(button.text()).toBe('');
    expect(button.attributes('aria-label')).toBe('展开');
    expect(button.attributes('title')).toBe('展开');
    expect(button.attributes('aria-expanded')).toBe('false');
    expect(button.classes()).toContain('agent-activity-item__chat-reply-toggle');
    expect(button.classes()).not.toContain('agent-activity-item__chat-reply-toggle--expanded');

    const icon = button.find('svg.agent-activity-item__collapse-icon');
    expect(icon.exists()).toBe(true);
    // 图标本身对读屏隐藏（语义已在按钮上），只画一个箭头 path
    expect(icon.attributes('aria-hidden')).toBe('true');
    expect(icon.findAll('path')).toHaveLength(1);
  });

  it('展开态：aria-label/title=「收起」+ aria-expanded=true + --expanded 修饰类（图标反向）', () => {
    const wrapper = mountToggle(false);
    const button = wrapper.get('button');

    expect(button.attributes('aria-label')).toBe('收起');
    expect(button.attributes('title')).toBe('收起');
    expect(button.attributes('aria-expanded')).toBe('true');
    expect(button.classes()).toContain('agent-activity-item__chat-reply-toggle--expanded');
  });

  it('点击只 emit 一次 toggle', async () => {
    const wrapper = mountToggle(true);
    await wrapper.get('button').trigger('click');

    expect(wrapper.emitted('toggle')).toHaveLength(1);
  });

  it('「方向反转」写在 CSS 里：--expanded 的图标 rotate(180deg)', () => {
    const source = readFileSync(
      'src/components/agent/activity/ActivityCollapseToggle.vue',
      'utf8',
    );
    const style = source.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
    const stripped = style.replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /([^{}]+)\{([^{}]*)\}/g;
    const rotateRules: string[] = [];
    let matched = rule.exec(stripped);
    while (matched) {
      if (/rotate\(\s*180deg\s*\)/.test(matched[2])) {
        rotateRules.push(matched[1].trim());
      }
      matched = rule.exec(stripped);
    }
    // 折叠态（无 --expanded）不许再旋转回去，否则「方向反转」是假的
    expect(rotateRules).toHaveLength(1);
    expect(rotateRules[0]).toContain('--expanded');
  });
});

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

const TOGGLE_RULES = styleRulesOf('src/components/agent/activity/ActivityCollapseToggle.vue');
const CHAT_REPLY_RULES = styleRulesOf('src/components/agent/activity/ActivityChatReply.vue');
const REASONING_RULES = styleRulesOf('src/components/agent/activity/ActivityReasoning.vue');
const declarationsOf = (rules: Map<string, string>, selector: string): string => rules.get(selector) ?? '';

/** 展开态（可折叠 + 未折叠）选择器：`--collapsible:not(--collapsed)`。 */
const REASONING_EXPANDED = '.agent-activity-item__reasoning--collapsible:not(.agent-activity-item__reasoning--collapsed)';
const REASONING_TAIL_FLOAT = `${REASONING_EXPANDED}::after`;
const CHAT_REPLY_EXPANDED = '.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed)';

/**
 * #614/#620「箭头控件不占行」是纯 CSS 命中（happy-dom 没有布局引擎），
 * 所以按本仓惯例断言「规则确实写成了那样」；真实像素由浏览器实测取证。
 *
 * #620 的现场：展开态原来是「块级 + `margin-left: auto`」右对齐，于是正文下面
 * 单独多出一整行、一行里只有箭头。现在折叠态 / 展开态都绝对定位贴正文块右下角。
 */
describe('#614 #620 折叠控件落位（静态样式口径）', () => {
  it('折叠态/展开态都是绝对定位贴正文块右下角：不吃行高', () => {
    const base = declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle');
    expect(base).toContain('position: absolute');
    expect(base).toContain('right: 2px');
    expect(base).toContain('bottom: 0');
    // 反向对照：展开态不许再回到「块级 + margin-left: auto」那种独占一行的排布
    expect(base).not.toContain('margin-left');
  });

  it('方案 B：思考正文折叠 / 展开两种状态都不让位（无浮块、无让位带）', () => {
    // Operator 2026-12-26 方案 B：箭头留在右下角、接受压字、一律不再让位。
    // #646 折叠态 ::before 浮块、#719 展开态 ::after 尾部浮块都已删除。
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning'))
      .not.toMatch(/padding-right:\s*[1-9]\d*px/);
    expect(declarationsOf(REASONING_RULES, REASONING_EXPANDED)).toBe('');
    const all = [...REASONING_RULES.values()].join('\n');
    expect(all).not.toMatch(/\bfloat:\s*right/);
    expect(all).not.toMatch(/shape-outside/);
    expect(all).not.toMatch(/padding-left:\s*36px|padding-right:\s*36px|padding-bottom:\s*\d+px/);

    // 折叠态截断与「撑满剩余宽度」的既有口径不变
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsed'))
      .toContain('max-height: 6em');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('display: flex');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('flex-direction: row');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning')).toContain('flex: 1 1 auto');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning')).toContain('min-width: 0');
  });

  it('方案 B：发言正文折叠 / 展开两种状态都不让位（无浮块、无让位带）', () => {
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply'))
      .not.toMatch(/padding-right:\s*[1-9]\d*px/);
    expect(declarationsOf(CHAT_REPLY_RULES, CHAT_REPLY_EXPANDED)).toBe('');
    const all = [...CHAT_REPLY_RULES.values()].join('\n');
    expect(all).not.toMatch(/\bfloat:\s*right/);
    expect(all).not.toMatch(/shape-outside/);
    expect(all).not.toMatch(/display:\s*flow-root/);
    expect(all).not.toMatch(/padding-right:\s*[1-9]\d*px|padding-bottom:\s*\d+px/);

    // 正文子项仍是撑满剩余宽度的 flex 子项（长串 / 代码块不会把正文块顶宽）
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply')).toContain('display: flex');
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply :deep(> .markdown-content)'))
      .toContain('flex: 1 1 auto');
  });

  it('方案 B：箭头半透明（压在正文末行上也不挡阅读），悬停 / 聚焦恢复不透明', () => {
    const base = declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle');
    expect(base).toContain('width: 28px');
    expect(base).toContain('height: 28px');
    expect(base).toContain('color: var(--accent)');
    expect(base).toContain('background: var(--surface-activity-item)');
    expect(base).toContain('border-radius: 50%');

    const opacity = Number(base.match(/opacity:\s*([0-9.]+)/)?.[1] ?? '1');
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);

    // 悬停 / 聚焦两条各写一份（splitSelectors 按顶层逗号拆开）
    expect(declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle:hover'))
      .toMatch(/opacity:\s*1\b/);
    expect(declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle:focus-visible'))
      .toMatch(/opacity:\s*1\b/);
  });


  it('两个承载块都是定位块（chat-reply 基础规则 + reasoning-wrap）', () => {
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply')).toContain('position: relative');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('position: relative');
    // 定位块已上提到基础规则：折叠态规则里不该再单独声明（否则展开态会丢定位）
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply--collapsed'))
      .not.toContain('position: relative');
  });

  it('思考正文块与控件同层，正文自己不再撑满', () => {
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning')).toContain('min-width: 0');
  });

  it('折叠态内容占用：#614 的 10em / 四行保持不变', () => {
    const collapsed = declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply--collapsed');
    expect(collapsed).toContain('max-height: 10em');
    expect(collapsed).not.toContain('7.5em');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsed'))
      .toContain('max-height: 6em');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsed'))
      .not.toContain('-webkit-box');
  });
});
