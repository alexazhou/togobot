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

  it('#625 思考正文不整列留白：只在箭头那一小块（底部 32px × 右侧 36px）用浮块 shape 避让', () => {
    // ① 正文块自己不再有整列 `padding-right`（#620 那种每行都被顶短、右边空一大片的做法）
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning'))
      .not.toMatch(/padding-right:\s*[1-9]\d*px/);

    // ② 避让由正文内的浮块 `::before` 承担：36px 宽（手机端箭头视觉 32px + 2px 边距）、
    //    高度撑满（正文块被 flex 拉伸 ⇒ 高度确定）、shape 只留底部 32px 横条 ⇒
    //    只有和横条相交的末 1~2 行让出 36px，其余行占满可用宽度。
    const selector = '.agent-activity-item__reasoning::before';
    const decl = declarationsOf(REASONING_RULES, selector);
    expect(decl, `${selector} 没写浮块`).toContain('float: right');
    expect(decl, `${selector} 浮块宽度不是 36px`).toContain('width: 36px');
    expect(decl, `${selector} 浮块没撑满高度`).toContain('height: 100%');
    expect(decl, `${selector} shape 不是只在底部 32px`)
      .toMatch(/shape-outside:\s*inset\(calc\(100% - 32px\)\s+0\s+0\s+0\)/);

    // ③ 思考正文块必须是被 flex 拉伸的子项（浮块 `height: 100%` 才解析得出正文块高度）
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('display: flex');
    expect(declarationsOf(REASONING_RULES, '.agent-activity-item__reasoning-wrap')).toContain('flex-direction: row');

    // ④ 箭头自己的 right 偏移必须小于避让宽度，否则会压到正文
    const right = Number(
      declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle').match(/right:\s*(\d+)px/)?.[1] ?? '-1',
    );
    expect(right).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThan(32);
  });

  it('#640 发言正文不再用「百分比高度浮块」避让：展开态底部留固定 32px 让位带', () => {
    // ① 整列不留白（沿用 #625）：正文块没有整列 padding-right
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply'))
      .not.toMatch(/padding-right:\s*[1-9]\d*px/);

    // ② 不能再回到 #625 的 `::before` 浮块：那个浮块 `height: 100%` 取自正文块高度，而它的
    //    `shape-outside` 又反过来改变正文换行行数（末行被挤到下一行）—— 引擎按「未缩进」的正文
    //    算盒子高度，多出来那一行不参与盒高，正文就溢出卡片底边框（#640 手机端截图 393 现场：
    //    末行「别顺手改）。」压到边框之外）。整份样式里都不许再出现浮块写法。
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply :deep(> .markdown-content)::before'))
      .toBe('');
    const style = [...CHAT_REPLY_RULES.values()].join('\n');
    expect(style).not.toMatch(/\bfloat:\s*right/);
    expect(style).not.toMatch(/shape-outside/);

    // ③ 让位改由固定 `padding-bottom: 32px` 承担（盖住手机端 32px / 桌面 28px 的箭头视觉），
    //    且只挂在「可折叠 + 展开态」：折叠态（10em 截断 + 渐隐 + 箭头叠末行）与短消息（无箭头）都不加。
    const band = declarationsOf(
      CHAT_REPLY_RULES,
      '.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed)',
    );
    expect(band).toMatch(/padding-bottom:\s*32px/);
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply--collapsed'))
      .not.toContain('padding-bottom');
    expect(declarationsOf(CHAT_REPLY_RULES, '.agent-activity-item__chat-reply'))
      .not.toContain('padding-bottom');

    // ④ 箭头贴底（bottom: 0），right 偏移落在让位带里；带高必须盖得住手机端 32px 的箭头视觉
    const base = declarationsOf(TOGGLE_RULES, '.agent-activity-item__chat-reply-toggle');
    expect(base).toContain('bottom: 0');
    const right = Number(base.match(/right:\s*(\d+)px/)?.[1] ?? '-1');
    const bandPx = Number(band.match(/padding-bottom:\s*(\d+)px/)?.[1] ?? '0');
    expect(right).toBeGreaterThanOrEqual(0);
    expect(bandPx).toBeGreaterThan(right);
    expect(bandPx).toBeGreaterThanOrEqual(32);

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
