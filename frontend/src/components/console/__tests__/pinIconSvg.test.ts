import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConsoleRoomListPanel from '../ConsoleRoomListPanel.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore, seedTeamRooms } from '../../../realtime/runtimeStore';
import type { RoomState } from '../../../types';

vi.mock('../../../api/rooms', () => ({
  setTeamRoomPinned: vi.fn(),
  moveTeamRoomPin: vi.fn(),
}));

const TEAM_ID = 31;

/** 图钉 path 的 `d`：本单要求**逐字不变**，所以在这里钉成字面量（改它必须先改这条用例）。 */
const PIN_PATH_D = 'M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3Z';
/** 「取消置顶」那根斜线（装饰件），同样钉字面量。 */
const SLASH_PATH_D = 'M4 3.6L20.4 20';

const SRC_ROOT = 'src';
const SECTION_FILE = 'src/components/console/RoomListSection.vue';
const PIN_ICON_FILE = 'src/assets/icons/pin.svg';
const SLASH_ICON_FILE = 'src/assets/icons/pin-slash.svg';

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      walk(full, out);
    } else if (/\.(vue|ts|svg|css)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** 去掉空白后比较：`d` 里的换行/缩进不影响 SVG 语义，但**字符**必须一一相同。 */
function squash(text: string): string {
  return text.replace(/\s+/g, '');
}

function styleBlockOf(file: string): string {
  const raw = read(file);
  const matched = raw.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  return matched ? matched[1] : '';
}

/** 模板里「上移 / 下移」两个按钮的内联 svg 开标签。 */
function SECTION_TEMPLATE_ARROWS(): string[] {
  const raw = read(SECTION_FILE);
  return ['room-pin-move-up', 'room-pin-move-down'].map((testid) => {
    const start = raw.indexOf(`data-testid="${testid}"`);
    const svgStart = raw.indexOf('<svg', start);
    return raw.slice(svgStart, raw.indexOf('>', svgStart) + 1);
  });
}

function declarationsOf(css: string, selector: string): string {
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
  return rules
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join('\n');
}

/**
 * #556：`.room-pin-mark` 宽度的**解析值** —— `var(--room-pin-mark-w)` 这类引用会回到
 * `.room-pin-cluster` 上的变量定义。只看字面量会被「12px 还写在别处」骗过，
 * 判据必须跟到最终数值。
 */
function markWidthOf(markBody: string): string | undefined {
  const declared = /width:\s*([^;]+);/.exec(markBody)?.[1]?.trim();
  const ref = declared?.match(/^var\((--[a-z0-9-]+)\)$/i)?.[1];
  if (!ref) {
    return declared;
  }
  const clusterBody = declarationsOf(SECTION_CSS, '.room-pin-cluster');
  return new RegExp(`${ref}\\s*:\\s*([^;]+);`).exec(clusterBody)?.[1]?.trim();
}

const SECTION_CSS = styleBlockOf(SECTION_FILE);

/**
 * #555：置顶图钉从 `.vue` 内联 `<svg><path/></svg>` 抽成独立文件。
 *
 * 这个文件守两件事（happy-dom 没有布局引擎，像素读数一律由浏览器量具取证）：
 * 1. **一份定义**：图钉 path 全仓只出现在 `src/assets/icons/pin.svg`，`.vue` 模板里不再内联；
 * 2. **结构可复用**：`?raw` 导入 + v-html 渲染后，DOM 里仍有真实 `<svg>`，尺寸由 CSS（`:deep`）控制。
 */
describe('#555 图钉图标独立文件：静态口径', () => {
  it('图钉 path 在 .vue 模板里已消失（不再内联）', () => {
    const section = squash(read(SECTION_FILE));
    expect(section).not.toContain(squash(PIN_PATH_D));
  });

  it('pin.svg 存在，且 path 与改前逐字相同', () => {
    const svg = read(PIN_ICON_FILE);
    expect(squash(svg)).toContain(`d="${squash(PIN_PATH_D)}"`);
    expect(squash(svg)).toContain('fill="currentColor"');
    // 尺寸由 CSS 决定，文件里不许写死宽高（写死会让 :deep 的百分比尺寸失效）
    expect(svg).not.toMatch(/<svg[^>]*\swidth=/);
    expect(svg).not.toMatch(/<svg[^>]*\sheight=/);
  });

  it('本组件侧（组件 + assets）只有 pin.svg 含图钉 path —— 一份定义', () => {
    // 扫描范围只到「PC 组件目录 + assets」：跨端（移动端 MobileRoomRow 的同类图钉）是另一份复制，
    // 本单边界是「该组件里」，不越界动移动端 —— 事实与边界写在交付报告里。
    const files = [...walk('src/components'), ...walk('src/assets')]
      .filter((file) => !file.includes('__tests__'));
    const holders = files
      .filter((file) => squash(read(file)).includes(squash(PIN_PATH_D)))
      .map((file) => file.replace(/^[.][/\\]/, ''))
      .sort();
    expect(holders, `图钉 path 只应出现在 ${PIN_ICON_FILE}`).toEqual([PIN_ICON_FILE]);
  });

  it('斜线抽成独立装饰文件，且不含图钉 path（两份图形不重叠）', () => {
    const slash = read(SLASH_ICON_FILE);
    expect(squash(slash)).toContain(`d="${squash(SLASH_PATH_D)}"`);
    expect(slash).toContain('stroke="currentColor"');
    expect(squash(slash)).not.toContain(squash(PIN_PATH_D));
  });

  it('v-html 注入的 svg 必须靠 :deep 才能被 scoped 样式选中', () => {
    expect(SECTION_CSS).toMatch(/\.room-pin-glyph\s+:deep\(svg\)/);
    expect(declarationsOf(SECTION_CSS, '.room-pin-glyph :deep(svg)')).toMatch(/width:\s*100%/);
    // 旧的 `.room-pin-*-svg` 直选规则在 v-html 之后匹配不到任何节点，属于死规则，不许留。
    // 先去掉注释再判：注释里会引用这些选择器名做说明，那不是规则。
    const cssNoComment = SECTION_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssNoComment).not.toMatch(/\.room-pin-mark\s+svg\s*\{/);
    expect(cssNoComment).not.toMatch(/\.room-pin-toggle\s+svg\s*\{/);
    expect(cssNoComment).not.toMatch(/\.room-pin-action\s+svg\s*\{/);
  });

  it('上移 / 下移内联 svg 必须有显式尺寸（否则按 300×150 布局，箭头被展开条裁掉）', () => {
    const arrowSvgs = SECTION_TEMPLATE_ARROWS();
    expect(arrowSvgs.length, '上移 / 下移各一枚箭头 svg').toBe(2);
    for (const svg of arrowSvgs) {
      expect(svg).toMatch(/class="room-pin-arrow"/);
    }
    const arrow = declarationsOf(SECTION_CSS, '.room-pin-arrow');
    expect(arrow).toMatch(/width:\s*13px/);
    expect(arrow).toMatch(/height:\s*13px/);
  });

  it('容器按图形收起：#555 之后 mark 不再是 16px 宽（图形墨迹 9px + 少量余量）', () => {
    const mark = declarationsOf(SECTION_CSS, '.room-pin-mark');
    // #556：宽度改由 `--room-pin-mark-w` 单一来源给出（hover 时的兜底命中面读同一个变量，
    // 免得「图钉改了尺寸、热区没跟着改」）。判据强度不变：解析成具体值必须仍是 12px，
    // 16px「盒子画大了」照样不许回来。
    expect(markWidthOf(mark), 'mark 宽度必须解析为 12px（#555 定下的盒宽）').toBe('12px');
    expect(mark, '16px 的"盒子画大了"是 #555 要修的缺陷，不许回来').not.toMatch(/width:\s*16px/);
    // 垂直居中仍是 18px 盒承担（收窄宽度不影响行内垂直对齐）
    expect(mark).toMatch(/height:\s*18px/);
  });

  it('未置顶入口与已置顶标记同宽同姿态（钉上/钉下不换形）', () => {
    expect(declarationsOf(SECTION_CSS, '.room-pin-glyph--pin')).toMatch(/transform:\s*rotate\(45deg\)/);
    expect(declarationsOf(SECTION_CSS, '.room-pin-glyph--pin')).toMatch(/width:\s*12px/);
    const toggle = SECTION_CSS.slice(SECTION_CSS.indexOf('.room-card:hover .room-pin-toggle'));
    expect(toggle.slice(0, 300)).toMatch(/width:\s*12px/);
  });
});

function createRoom(overrides: Partial<RoomState> & { room_id: number }): RoomState {
  return {
    room_name: `room-${overrides.room_id}`,
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    current_turn_agent_id: null,
    agents: [-1, 1],
    preview: 'hello',
    unread: 0,
    last_message_time: '2025-12-01 10:00:00',
    ...overrides,
  };
}

function mountPanel() {
  // seed 与既有 `ConsoleRoomListPanel.test.ts` 同构（群聊 + 成员含 Operator + last_message_time），
  // 本文件只关心图标结构；「私聊 + 角色星标 + 图钉同时在场」的视觉读数由浏览器量具取证。
  seedTeamRooms(TEAM_ID, [
    createRoom({ room_id: 1, room_name: 'pinned-room', pin_order: 0 }),
    createRoom({ room_id: 2, room_name: 'normal-room' }),
  ]);
  return mount(ConsoleRoomListPanel, {
    props: { teamId: TEAM_ID, loading: false, currentRoomId: null },
    global: { plugins: [i18n] },
  });
}

describe('#555 图钉图标独立文件：渲染后的结构', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRuntimeStore();
  });

  it('已置顶行：收起态仍有真实 <svg>（v-html 注入成功），且对读屏隐去、不可聚焦', async () => {
    clearRuntimeStore();
    const wrapper = mountPanel();
    await flushPromises();

    const mark = wrapper.find('[data-testid="room-pin-mark"]');
    expect(mark.exists()).toBe(true);
    expect(mark.findAll('svg')).toHaveLength(1);
    const glyph = mark.find('.room-pin-glyph');
    expect(glyph.exists()).toBe(true);
    expect(glyph.attributes('aria-hidden')).toBe('true');
    expect(mark.findAll('[tabindex]')).toHaveLength(0);
  });

  it('未置顶行：置顶入口里同样是独立文件渲染出来的 <svg>', async () => {
    clearRuntimeStore();
    const wrapper = mountPanel();
    await flushPromises();

    const toggle = wrapper.find('[data-testid="room-pin-toggle"]');
    expect(toggle.exists()).toBe(true);
    expect(toggle.findAll('svg')).toHaveLength(1);
    expect(toggle.find('.room-pin-glyph--pin').exists()).toBe(true);
  });

  it('「取消置顶」是两层叠加（图钉 + 斜线），共 2 个 <svg>，图钉仍只有一份定义', async () => {
    clearRuntimeStore();
    const wrapper = mountPanel();
    await flushPromises();

    const unpin = wrapper.find('[data-testid="room-pin-unpin"]');
    expect(unpin.exists()).toBe(true);
    const stack = unpin.find('.room-pin-glyph--stack');
    expect(stack.exists()).toBe(true);
    expect(stack.findAll('.room-pin-glyph__layer')).toHaveLength(2);
    expect(stack.findAll('svg')).toHaveLength(2);
    // 第一层是图钉（同一份文件），第二层是斜线：各自只含自己的 path
    const layers = stack.findAll('.room-pin-glyph__layer');
    expect(layers[0].findAll('path')).toHaveLength(1);
    expect(layers[1].findAll('path')).toHaveLength(1);
  });
});
