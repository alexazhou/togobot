import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { AgentInfo, RoomState } from '../../types';
import MobileRoomRow from '../components/MobileRoomRow.vue';

/**
 * #553 判据：手机端房间行同步 PC 的角色五角星 + 统一左间距。
 *
 * 三层各守一件事，缺一层就会漏掉一类回归：
 * 1. **角色判定**：私聊房按成员角色出金/银星，群聊与普通成员不出 —— 语义与 PC
 *    `RoomListSection.privateRoomRoleBadge()` 同一口径（只认单聊房 + 恰 1 名成员）。
 * 2. **点按可见**：手机没有 hover，PC 那套 `:hover` 提示在本端是死规则。这里断言「点按后气泡的
 *    `is-open` 状态真的翻了、且点星标不会顺带打开房间」，以及 3s 自动收起。
 *    （DOM 里的可见性靠 `is-open` 类 → 浏览器实测量在交付报告的截图/读数里。）
 * 3. **静态口径**：`gap` 归零 + 各元素 `margin-left` 的统一左间距制不许被顺手改回去；
 *    列表页的数据源必须是富化 selector（换回 `useTeamAgents` 会让星标静默消失，不报错）。
 */

function makeI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
}

type AgentWithRole = AgentInfo & { isMainBot?: boolean; isDepartmentLeader?: boolean };

function agent(id: number, name: string, role: Partial<AgentWithRole> = {}): AgentWithRole {
  return {
    id,
    name,
    i18n: {},
    model: 'test-model',
    status: 'idle',
    ...role,
  };
}

function room(overrides: Partial<RoomState> & Pick<RoomState, 'room_id' | 'room_name' | 'room_type'>): RoomState {
  return {
    i18n: {},
    state: 'IDLE',
    need_scheduling: false,
    agents: [],
    current_turn_agent_id: null,
    preview: '预览文案',
    unread: 0,
    last_message_time: null,
    ...overrides,
  } as RoomState;
}

function mountRow(target: RoomState, agents: AgentWithRole[] = []) {
  return mount(MobileRoomRow, {
    props: { room: target, agents, active: false },
    global: { plugins: [makeI18n()] },
  });
}

describe('#553 角色星标：判定口径', () => {
  it('私聊 + 主 Bot → 金色星标（main-bot），aria-label 为主Bot', () => {
    const target = room({ room_id: 11, room_name: '主助手', room_type: 'private', agents: [201] });
    const wrapper = mountRow(target, [agent(201, '主助手', { isMainBot: true })]);

    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');
    expect(badge.exists()).toBe(true);
    expect(badge.classes()).toContain('mx-row__role--main-bot');
    expect(badge.attributes('aria-label')).toBe(zhCN.agent.mainBot);
    expect(badge.attributes('aria-expanded')).toBe('false');
    // 视觉主体是 SVG 五角星（PC 已把「主 Bot」文本胶囊改成图标）；文字只存在于默认隐藏的说明气泡里
    expect(badge.find('svg.mx-row__role__icon').exists()).toBe(true);
    const tip = badge.find('.mx-row__role__tip');
    expect(tip.exists()).toBe(true);
    expect(tip.classes(), '说明气泡默认必须是收起态，否则等于把文本 pill 留在行内').not.toContain('is-open');
  });

  it('私聊 + 部门主管 → 银色星标（leader），aria-label 为部门主Bot', () => {
    const target = room({ room_id: 12, room_name: '小马哥', room_type: 'private', agents: [202] });
    const wrapper = mountRow(target, [agent(202, '小马哥', { isDepartmentLeader: true })]);

    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');
    expect(badge.exists()).toBe(true);
    expect(badge.classes()).toContain('mx-row__role--leader');
    expect(badge.attributes('aria-label')).toBe(zhCN.agent.deptMainBot);
  });

  it('主 Bot 与部门主管同时成立时按主 Bot 呈现（与 PC 的判定顺序一致）', () => {
    const target = room({ room_id: 13, room_name: '双角色', room_type: 'private', agents: [203] });
    const wrapper = mountRow(target, [
      agent(203, '双角色', { isMainBot: true, isDepartmentLeader: true }),
    ]);

    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');
    expect(badge.classes()).toContain('mx-row__role--main-bot');
    expect(badge.classes()).not.toContain('mx-row__role--leader');
  });

  it('群聊不出角色星标（PC 群聊也不显示）', () => {
    const target = room({ room_id: 14, room_name: '总部', room_type: 'group', agents: [201, 202] });
    const wrapper = mountRow(target, [
      agent(201, '主助手', { isMainBot: true }),
      agent(202, '小马哥', { isDepartmentLeader: true }),
    ]);
    expect(wrapper.find('[data-testid="mx-room-role-badge"]').exists()).toBe(false);
  });

  it('私聊但成员是普通成员 → 不出星标', () => {
    const target = room({ room_id: 15, room_name: '阿张', room_type: 'private', agents: [204] });
    const wrapper = mountRow(target, [agent(204, '阿张')]);
    expect(wrapper.find('[data-testid="mx-room-role-badge"]').exists()).toBe(false);
  });

  it('富化字段缺失（数据源退化成 useTeamAgents）时不伪造角色，宁可不显示', () => {
    const target = room({ room_id: 16, room_name: '主助手', room_type: 'private', agents: [201] });
    const wrapper = mountRow(target, [agent(201, '主助手')]);
    expect(wrapper.find('[data-testid="mx-room-role-badge"]').exists()).toBe(false);
  });
});

describe('#553 角色星标：手机上真的能点出来', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('点按星标 → 气泡 is-open + aria-expanded=true，且不冒泡打开房间', async () => {
    const target = room({ room_id: 21, room_name: '主助手', room_type: 'private', agents: [201] });
    const wrapper = mountRow(target, [agent(201, '主助手', { isMainBot: true })]);
    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');

    expect(wrapper.find('.mx-row__role__tip').classes()).not.toContain('is-open');

    await badge.trigger('click');

    expect(badge.attributes('aria-expanded')).toBe('true');
    const tip = wrapper.find('.mx-row__role__tip');
    expect(tip.classes()).toContain('is-open');
    expect(tip.text()).toBe(zhCN.agent.mainBot);
    // 星标只是标记不是入口：点它不能顺带进房间
    expect(wrapper.emitted('open')).toBeUndefined();
  });

  it('再点一次立即收起（不需要等超时）', async () => {
    const target = room({ room_id: 22, room_name: '小马哥', room_type: 'private', agents: [202] });
    const wrapper = mountRow(target, [agent(202, '小马哥', { isDepartmentLeader: true })]);
    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');

    await badge.trigger('click');
    await badge.trigger('click');

    expect(badge.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('.mx-row__role__tip').classes()).not.toContain('is-open');
  });

  it('不点则 3s 后自动收起（手机没有「移开鼠标」，必须自己收）', async () => {
    vi.useFakeTimers();
    const target = room({ room_id: 23, room_name: '主助手', room_type: 'private', agents: [201] });
    const wrapper = mountRow(target, [agent(201, '主助手', { isMainBot: true })]);
    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');

    await badge.trigger('click');
    expect(wrapper.find('.mx-row__role__tip').classes()).toContain('is-open');

    vi.advanceTimersByTime(2999);
    expect(wrapper.find('.mx-row__role__tip').classes()).toContain('is-open');

    vi.advanceTimersByTime(1);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.mx-row__role__tip').classes()).not.toContain('is-open');
    expect(badge.attributes('aria-expanded')).toBe('false');
  });

  it('键盘可达：Enter 同样能开（与 PC 的 aria-label 语义对齐）', async () => {
    const target = room({ room_id: 24, room_name: '主助手', room_type: 'private', agents: [201] });
    const wrapper = mountRow(target, [agent(201, '主助手', { isMainBot: true })]);
    const badge = wrapper.find('[data-testid="mx-room-role-badge"]');

    await badge.trigger('keydown', { key: 'Enter' });
    expect(wrapper.find('.mx-row__role__tip').classes()).toContain('is-open');
  });
});

/* ── 静态口径：样式规则与数据源 ── */

function styleBlockOf(file: string): string {
  const raw = readFileSync(file, 'utf8');
  const matched = raw.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  return matched ? matched[1] : '';
}

function parseRules(css: string): Array<{ selectors: string[]; body: string }> {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Array<{ selectors: string[]; body: string }> = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let matched = pattern.exec(stripped);
  while (matched) {
    rules.push({
      selectors: matched[1].split(',').map((item) => item.trim()).filter(Boolean),
      body: matched[2],
    });
    matched = pattern.exec(stripped);
  }
  return rules;
}

const ROW_CSS = styleBlockOf('src/mobile/components/MobileRoomRow.vue');

function declarationsOf(selector: string): string {
  return parseRules(ROW_CSS)
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join('\n');
}

describe('#553 统一左间距制（静态口径）', () => {
  it('行内 gap 归零，不再靠 gap 定基准', () => {
    const head = declarationsOf('.mx-row__head');
    expect(head).toMatch(/gap:\s*0;/);
    expect(head, '旧值 gap: 5px 必须消失（否则等于没改）').not.toMatch(/gap:\s*5px/);
  });

  it('每个行内元素各自声明 margin-left，没有负 margin 抵账', () => {
    for (const selector of ['.mx-row__role', '.mx-row__pin', '.mx-row__group-badge']) {
      expect(declarationsOf(selector), `${selector} 缺少 margin-left`).toMatch(/margin-left:\s*5px/);
      expect(declarationsOf(selector), `${selector} 不该再出现负 margin`).not.toMatch(/margin(-left|-right)?:\s*-/);
    }
  });

  it('#554：行尾吸右改由弹性占位承担，时间戳不再用 auto margin（auto 在长名行会被压到 0）', () => {
    const gapRule = declarationsOf('.mx-row__time-gap');
    expect(gapRule, '.mx-row__time-gap 必须是可伸缩占位').toMatch(/flex:\s*1 1 auto/);
    expect(gapRule, '.mx-row__time-gap 的最小间距必须与旧 gap 等量').toMatch(/min-width:\s*5px/);
    const timeRule = declarationsOf('.mx-row__time');
    expect(timeRule).toMatch(/margin-left:\s*0/);
    // 反向对照：#553 的 auto 写法是 #554 缺陷的成因，不许回来
    expect(timeRule, 'auto margin 会让长名行的间距被压到 0（#554）').not.toMatch(/margin-left:\s*auto/);
  });

  it('星标尺寸与 PC 同规格：14×14 盒 / 13px 星体 / 命中区 30×30', () => {
    expect(declarationsOf('.mx-row__role')).toMatch(/width:\s*14px/);
    expect(declarationsOf('.mx-row__role')).toMatch(/height:\s*14px/);
    expect(declarationsOf('.mx-row__role__icon')).toMatch(/width:\s*13px/);
    const hitArea = declarationsOf('.mx-row__role::after');
    expect(hitArea).toMatch(/width:\s*30px/);
    expect(hitArea).toMatch(/height:\s*30px/);
    // 命中区是居中外扩，不是单向偏移
    expect(hitArea).toContain('translate(-50%, -50%)');
  });

  it('气泡可见性由 is-open 驱动，**不写 hover**（触摸设备上 hover 是死规则）', () => {
    expect(declarationsOf('.mx-row__role__tip.is-open')).toMatch(/visibility:\s*visible/);
    const hoverRules = parseRules(ROW_CSS).filter(
      (rule) => rule.selectors.some((selector) => selector.includes(':hover') && selector.includes('mx-row__role')),
    );
    expect(hoverRules, '角色星标不该用 hover 控制提示').toHaveLength(0);
  });
});

describe('#553 数据源（静态口径）', () => {
  const PAGE_SOURCE = readFileSync('src/mobile/pages/MobileRoomListPage.vue', 'utf8');

  it('列表页用富化 selector 取 agents，且拉一次组织树', () => {
    expect(PAGE_SOURCE).toContain('useTeamAgentsWithDepartmentPath');
    expect(PAGE_SOURCE, '角色字段来自组织树，页面必须 loadDeptTree').toContain('loadDeptTree');
    // 反向对照：不许再出现裸 useTeamAgents（那会让星标静默消失）
    expect(PAGE_SOURCE).not.toMatch(/useTeamAgents\s*\(/);
  });
});

describe('#553 既有行行为不回退', () => {
  it('未读角标、时间戳、摘要仍在；长名字仍省略不换行', async () => {
    const target = room({
      room_id: 31,
      room_name: '一个非常非常长的房间名字用来验证省略号与不换行行为',
      room_type: 'private',
      agents: [201],
      unread: 5,
      preview: '最后一条消息',
      last_message_time: '2026-12-13T10:00:00+08:00',
    });
    const wrapper = mountRow(target, [agent(201, '主助手', { isMainBot: true })]);

    expect(wrapper.find('.mx-row__unread').text()).toBe('5');
    expect(wrapper.find('.mx-row__preview').text()).toBe('最后一条消息');
    expect(wrapper.find('.mx-row__time').text()).not.toBe('');
    // 名字的省略/不换行规则必须在（这是既有行为，不能因为插了星标被挤成换行）
    const nameRule = declarationsOf('.mx-row__name');
    expect(nameRule).toMatch(/text-overflow:\s*ellipsis/);
    expect(nameRule).toMatch(/white-space:\s*nowrap/);
    expect(nameRule).toMatch(/overflow:\s*hidden/);
  });
});
