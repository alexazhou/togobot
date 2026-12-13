import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { AgentInfo, RoomState } from '../../types';
import MobileRoomRow from '../components/MobileRoomRow.vue';

/**
 * #554：超长房间名时，星标与时间戳被压到盒距 0（墨迹 2.50px，改前 7.50px）。
 *
 * 这一条**没法用 happy-dom 判**（没有布局引擎，所有 `getBoundingClientRect` 全是 0），
 * 所以本文件只守两件事：
 * 1. **结构口径**：行尾吸右必须由 `.mx-row__time-gap` 这个弹性占位承担，且最小 5px；
 *    时间戳自己不许再用 `margin-left: auto`（那正是被压到 0 的成因）。
 * 2. **DOM 关系**：占位必须在时间戳之前、且对读屏隐去（不是可见元素、不改变行内其它结构）。
 * 真实像素读数（320/393 两档的墨迹间距）由浏览器量具取证，见交付报告。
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
  return { id, name, i18n: {}, model: 'test-model', status: 'idle', ...role };
}

const LONG_NAME = '一个非常非常长的私聊房间名字用来验证省略号与行尾间距不会互相挤压';

function room(overrides: Partial<RoomState> = {}): RoomState {
  return {
    i18n: {},
    state: 'IDLE',
    need_scheduling: false,
    agents: [],
    current_turn_agent_id: null,
    preview: '预览文案',
    unread: 0,
    last_message_time: '2026-12-13 10:00:00',
    ...overrides,
  } as RoomState;
}

function mountRow(target: RoomState) {
  return mount(MobileRoomRow, {
    props: {
      room: target,
      agents: [agent(101, '主助手', { isMainBot: true })],
      active: false,
    },
    global: { plugins: [makeI18n()] },
  });
}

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

describe('#554 长名行行尾间距：结构口径', () => {
  it('弹性占位存在，且「吸收剩余 + 最小 5px」两个条件都在', () => {
    const gapRule = declarationsOf('.mx-row__time-gap');
    expect(gapRule, '占位必须能吸收剩余空间（否则时间戳不再右顶）').toMatch(/flex:\s*1 1 auto/);
    expect(gapRule, '占位必须能缩到 5px 为止（否则长名行的间距仍会被压到 0）').toMatch(/min-width:\s*5px/);
  });

  it('时间戳不再用 auto margin（#554 缺陷的成因，不许回来）', () => {
    const timeRule = declarationsOf('.mx-row__time');
    expect(timeRule).toMatch(/margin-left:\s*0/);
    expect(timeRule).not.toMatch(/margin-left:\s*auto/);
  });

  it('行内仍不用 gap 定基准（#553 的统一左间距制没有被本单改回去）', () => {
    const headRule = declarationsOf('.mx-row__head');
    expect(headRule).toMatch(/gap:\s*0/);
    expect(headRule).not.toMatch(/gap:\s*5px/);
  });

  it('5px 这个值与 #553 的既有间距同源（不是新造的口径）', () => {
    for (const selector of ['.mx-row__role', '.mx-row__pin', '.mx-row__group-badge']) {
      expect(declarationsOf(selector)).toMatch(/margin-left:\s*5px/);
    }
    expect(declarationsOf('.mx-row__time-gap')).toMatch(/min-width:\s*5px/);
  });
});

describe('#554 长名行行尾间距：DOM 关系', () => {
  it('占位紧挨在时间戳之前，且对读屏隐去', () => {
    const wrapper = mountRow(room({
      room_id: 1,
      room_name: LONG_NAME,
      room_type: 'private',
      agents: [101],
    }));

    const time = wrapper.find('.mx-row__time');
    const gap = wrapper.find('.mx-row__time-gap');
    expect(gap.exists()).toBe(true);
    expect(gap.attributes('aria-hidden')).toBe('true');
    expect(time.exists()).toBe(true);
    // 占位必须是时间戳的前一个兄弟（顺序反了就吸不到剩余空间）
    expect(gap.element.nextElementSibling).toBe(time.element);
    // 占位是空元素，不承载任何文案
    expect(gap.text()).toBe('');
  });

  it('长名行仍显示省略号所需的规则齐全（不回退#553 的既有行为）', () => {
    const nameRule = declarationsOf('.mx-row__name');
    expect(nameRule).toMatch(/overflow:\s*hidden/);
    expect(nameRule).toMatch(/text-overflow:\s*ellipsis/);
    expect(nameRule).toMatch(/white-space:\s*nowrap/);
  });

  it('未读角标与预览仍在（不在本单改动范围内）', () => {
    const wrapper = mountRow(room({
      room_id: 2,
      room_name: LONG_NAME,
      room_type: 'private',
      agents: [101],
      unread: 7,
      preview: '最后一条消息',
    }));
    expect(wrapper.find('.mx-row__unread').text()).toBe('7');
    expect(wrapper.find('.mx-row__preview').text()).toBe('最后一条消息');
  });
});
