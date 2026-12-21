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

const TOGGLE_RULES = styleRulesOf('src/components/agent/activity/ActivityCollapseToggle.vue');
const CHAT_REPLY_RULES = styleRulesOf('src/components/agent/activity/ActivityChatReply.vue');
const REASONING_RULES = styleRulesOf('src/components/agent/activity/ActivityReasoning.vue');
const declarationsOf = (rules: Map<string, string>, selector: string): string => rules.get(selector) ?? '';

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

  it('#646 思考正文展开态不再用「百分比高度浮块」避让：底部留固定 32px 让位带', () => {
    // ① 整列不留白（沿用 #625）：正文块没有整列 padding-right
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning'))
      .not.toMatch(/padding-right:\s*[1-9]\d*px/);

    // ② 基础规则（折叠态之外，也就是展开态）不再有 `::before` 浮块：那个浮块 `height: 100%` 取自
    //    正文块高度，而它的 `shape-outside` 又反过来改变正文换行行数（末行被挤到下一行）——
    //    引擎按「未缩进」的正文算盒子高度，多出来那一行不参与盒高，展开态正文就溢出块/卡片
    //    底边框（Chrome 378–412px 约 16px），WebKit 下折叠箭头压住末行。
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning::before')).toBe('');

    // ③ 浮块只允许留在折叠态（6em + overflow: hidden，块高被 max-height 钉死 ⇒ 被挤出的行本来
    //    就被裁掉、不产生可见溢出）：保留它，折叠态的可见行数 / 截断点、以及
    //    `scrollHeight - clientHeight` 的「要不要给展开按钮」判定才与改前一致。
    const collapsedFloat = declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsed::before');
    expect(collapsedFloat).toContain('float: right');
    expect(collapsedFloat).toContain('width: 36px');
    expect(collapsedFloat).toContain('height: 100%');
    expect(collapsedFloat).toMatch(/shape-outside:\s*inset\(calc\(100% - 32px\)\s+0\s+0\s+0\)/);

    // ④ 除折叠态那一条外，整份样式里不许再出现浮块写法（否则展开态又会复现溢出）
    for (const [selector, decl] of REASONING_RULES) {
      if (selector === '.agent-activity-item__reasoning--collapsed::before') continue;
      expect(decl, `${selector} 又写回了浮块`).not.toMatch(/\bfloat:\s*right/);
      expect(decl, `${selector} 又写回了 shape-outside`).not.toMatch(/shape-outside/);
    }

    // ⑤ 展开态让位改由固定 `padding-right: 36px` 承担（盖住手机端 32px / 桌面 28px 的箭头宽度 + right 偏移），
    //    不再用 `padding-bottom: 32px` 多占一行；且只挂在「可折叠 + 展开态」：折叠态与短思考（无箭头）都不加。
    const band = declarationsOf(
      REASONING_RULES,
      '.agent-activity-item__reasoning--collapsible:not(.agent-activity-item__reasoning--collapsed)',
    );
    expect(band).toMatch(/padding-right:\s*36px/);
    expect(band).not.toContain('padding-bottom');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning--collapsed'))
      .not.toContain('padding-right');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning'))
      .not.toContain('padding-right');

    // ⑥ 箭头贴底（bottom: 0），right 偏移与箭头宽度落在右侧让位带里（>= 36px）
    const base = declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle');
    expect(base).toContain('bottom: 0');
    const right = Number(base.match(/right:\s*(\d+)px/)?.[1] ?? '-1');
    const bandPx = Number(band.match(/padding-right:\s*(\d+)px/)?.[1] ?? '0');
    expect(right).toBeGreaterThanOrEqual(0);
    expect(bandPx).toBeGreaterThan(right);
    expect(bandPx).toBeGreaterThanOrEqual(36);

    // ⑦ 思考正文块仍是撑满剩余宽度的 flex 子项（长串不会把正文块顶宽；wrap 仍是 flex 容器）
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('display: flex');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('flex-direction: row');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning')).toContain('flex: 1 1 auto');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning')).toContain('min-width: 0');
  });

  it('发言正文不再用「百分比高度浮块」或 padding-bottom：展开态右侧留固定 36px 让位带', () => {
    // ① 整列不留白：未展开/短消息没有整列 padding-right
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply'))
      .not.toMatch(/padding-right:\s*[1-9]\d*px/);

    // ② 不能再回到 #625 的 `::before` 浮块：那个浮块 `height: 100%` 取自正文块高度，而它的
    //    `shape-outside` 又反过来改变正文换行行数（末行被挤到下一行）—— 引擎按「未缩进」的正文
    //    算盒子高度，多出来那一行不参与盒高，正文就溢出卡片底边框。整份样式里都不许再出现浮块写法。
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply :deep(> .markdown-content)::before'))
      .toBe('');
    const style = [...CHAT_REPLY_RULES.values()].join('\n');
    expect(style).not.toMatch(/\bfloat:\s*right/);
    expect(style).not.toMatch(/shape-outside/);

    // ③ 展开态让位改由固定 `padding-right: 36px` 承担（盖住手机端 32px / 桌面 28px 的箭头宽度 + right 偏移），
    //    不再用 `padding-bottom: 32px` 多占一行；且只挂在「可折叠 + 展开态」：折叠态与短消息（无箭头）都不加。
    const band = declarationsOf(
      CHAT_REPLY_RULES,
      '.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed)',
    );
    expect(band).toMatch(/padding-right:\s*36px/);
    expect(band).not.toContain('padding-bottom');
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply--collapsed'))
      .not.toContain('padding-right');
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply'))
      .not.toContain('padding-right');

    // ④ 箭头贴底（bottom: 0），right 偏移与箭头宽度落在右侧让位带里（>= 36px）
    const base = declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle');
    expect(base).toContain('bottom: 0');
    const right = Number(base.match(/right:\s*(\d+)px/)?.[1] ?? '-1');
    const bandPx = Number(band.match(/padding-right:\s*(\d+)px/)?.[1] ?? '0');
    expect(right).toBeGreaterThanOrEqual(0);
    expect(bandPx).toBeGreaterThan(right);
    expect(bandPx).toBeGreaterThanOrEqual(36);

    // ⑤ 正文子项仍是撑满剩余宽度的 flex 子项（长串 / 代码块不会把正文块顶宽）
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply')).toContain('display: flex');
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply :deep(> .markdown-content)'))
      .toContain('flex: 1 1 auto');
  });

  it('视觉 28px 图标按钮 + 卡片底色圆底（压在正文末行上不糊字）', () => {
    const base = declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle');
    expect(base).toContain('width: 28px');
    expect(base).toContain('height: 28px');
    expect(base).toContain('color: var(--accent)');
    expect(base).toContain('background: var(--surface-activity-item)');
    expect(base).toContain('border-radius: 50%');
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
