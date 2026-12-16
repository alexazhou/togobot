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
    expect(stripped).not.toMatch(/(^|[^-\w])agent-activity-item__chat-reply-toggle\s*\{/);
  });
});

/** 取某个 .vue 的 `<style>` 段（去掉注释），按选择器归并成「selector -> 声明块」。 */
function styleRulesOf(file: string): Map<string, string> {
  const source = readFileSync(file, 'utf8');
  const style = (source.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? '';
  const stripped = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map<string, string>();
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let matched = pattern.exec(stripped);
  while (matched) {
    for (const selector of matched[1].split(',').map((item) => item.replace(/\s+/g, ' ').trim())) {
      rules.set(selector, `${rules.get(selector) ?? ''}\n${matched[2]}`);
    }
    matched = pattern.exec(stripped);
  }
  return rules;
}

const ITEM_RULES = styleRulesOf('src/components/agent/AgentActivityItem.vue');
const declarationsOf = (selector: string): string => ITEM_RULES.get(selector) ?? '';

/**
 * #614 折叠态「不占整行」这件事是纯 CSS 行为（happy-dom 没有布局），
 * 所以这里按本仓惯例断言「规则确实写成了那样」，真实像素由浏览器实测取证。
 */
describe('#614 折叠控件落位（静态样式口径）', () => {
  it('视觉 28px 图标按钮，展开态靠 margin-left: auto 右对齐', () => {
    const base = declarationsOf(':deep(.agent-activity-item__chat-reply-toggle)');
    expect(base).toContain('width: 28px');
    expect(base).toContain('height: 28px');
    expect(base).toContain('margin-left: auto');
    expect(base).toContain('color: var(--accent)');
  });

  it('折叠态：控件绝对定位叠在正文右下角（两处折叠同一形态）', () => {
    for (const selector of [
      ':deep(.agent-activity-item__chat-reply--collapsed .agent-activity-item__chat-reply-toggle)',
      '.agent-activity-item__reasoning-wrap--collapsed .agent-activity-item__reasoning-toggle',
    ]) {
      const body = declarationsOf(selector);
      expect(body, `${selector} 未绝对定位（折叠态会继续占一整行）`).toContain('position: absolute');
      expect(body).toContain('right: 0');
      expect(body).toContain('bottom: 0');
      expect(body).toContain('margin-left: 0');
    }
  });

  it('思考正文块是定位块（否则折叠态箭头会定位到别处）', () => {
    const wrap = declarationsOf('.agent-activity-item__reasoning-wrap');
    expect(wrap).toContain('position: relative');
    // 正文块与控件在同一层，正文块自己不再单独 flex 撑满
    expect(declarationsOf('.agent-activity-item__reasoning')).toContain('min-width: 0');
  });

  it('折叠态内容占用：省下来的那行还给正文（10em / 四行），旧的 7.5em 已消失', () => {
    const collapsed = declarationsOf(':deep(.agent-activity-item__chat-reply--collapsed)');
    expect(collapsed).toContain('max-height: 10em');
    expect(collapsed).not.toContain('7.5em');
    expect(declarationsOf('.agent-activity-item__reasoning--collapsed'))
      .toContain('-webkit-line-clamp: 4');
  });
});
