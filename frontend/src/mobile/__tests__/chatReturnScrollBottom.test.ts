import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import MobileChatPage from '../pages/MobileChatPage.vue';
import i18n from '../../i18n';
import {
  clearRuntimeStore,
  seedRoomMessages,
  seedTeamAgents,
  seedTeamRooms,
} from '../../realtime/runtimeStore';
import { installFakeResizeObserver, triggerLastResizeObserver } from '../../__tests__/testMocks';
import type { AgentInfo, MessageInfo, RoomState } from '../../types';

/**
 * #641：手机端从活动卡片（活动列表）返回对话页后，消息列表停在中间、没落到底部。
 *
 * 机理（真页面读数见交付报告）：页面最后一次 `scrollToBottom()` 跑在**图片附件还是占位**的时候；
 * 图片异步就位后内容一下长高（真页面实测 343–780px，随末页图片张数/尺寸变；本文用 520px 作代表值）。
 * Chrome 有 scroll anchoring
 * 会替你补掉这段位移，**iOS Safari 没有** —— scrollTop 原地不动，列表就停在底部之上。
 * 所以修法是：**内容异步长高之后，原本贴底的人重新贴底**（`MobileMessageList` 里对内容元素的
 * ResizeObserver）。
 *
 * 判据按「成对读数」写（与 #539 同一套写法）：该跟随的跟随、不该跟随的一次都不许滚：
 *   1. 返回（页面重新挂载、store 已有消息）+ 图片就位把内容顶高 → 仍贴底；
 *   2. 正在翻历史（距底远）+ 内容长高 → 一次都不滚，位置不动；
 *   3. 边界：长高**之前**距底 96px 跟随、97px 不跟随（与列表自身跟手口径同源）。
 */
const TEAM_ID = 1;
const ROOM_ID = 5;
const AGENT_ID = 3;

/** 占位态内容高度（scrollHeight）。 */
const PLACEHOLDER_HEIGHT = 1600;
/** 图片就位后的长高量（真页面实测 343–780px，取 520px 作代表值）。 */
const IMAGE_GROWTH = 520;
/** 列表可视高度。 */
const CLIENT_HEIGHT = 400;

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const loadRoomMessagesStateMock = vi.fn();
const loadOlderRoomMessagesStateMock = vi.fn();

vi.mock('../../realtime/runtimeActions', () => ({
  loadRoomMessagesState: (...args: unknown[]) => loadRoomMessagesStateMock(...args),
  loadOlderRoomMessagesState: (...args: unknown[]) => loadOlderRoomMessagesStateMock(...args),
}));

const teamIdRef = ref<number | null>(TEAM_ID);
vi.mock('../composables/useMobileRuntime', () => ({
  useMobileRuntime: () => ({
    teamId: teamIdRef,
    ready: ref(true),
    error: ref(null),
    bootstrap: vi.fn(),
    switchTeam: vi.fn(),
    teardown: vi.fn(),
  }),
}));

const stubs = {
  MarkdownContent: { props: ['content'], template: '<div class="md">{{ content }}</div>' },
};

/** 带一张图片附件的消息（缩略图在资源还没到时是占位）。 */
function message(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 1,
    sender_id: AGENT_ID,
    sender_display_name: '小马哥',
    content: '历史消息一',
    time: '2026-12-19 16:00:00',
    seq: 1,
    insert_immediately: false,
    ...overrides,
  };
}

function room(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: ROOM_ID,
    room_name: '研发群',
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    agents: [AGENT_ID],
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    ...overrides,
  };
}

function agent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: AGENT_ID,
    name: '小马哥',
    i18n: {},
    model: 'gpt-4o',
    team_id: TEAM_ID,
    status: 'idle',
    ...overrides,
  } as AgentInfo;
}

async function mountPage() {
  const wrapper = mount(MobileChatPage, {
    props: { roomId: ROOM_ID },
    global: { plugins: [i18n], stubs },
  });
  await flushPromises();
  return wrapper;
}

/**
 * 给 `.mx-stream` 装上可测的滚动几何（happy-dom 里 scrollHeight/clientHeight 恒为 0）。
 * `scrollTo` 按浏览器语义把 top 夹到 `[0, scrollHeight - clientHeight]`。
 */
function fakeScrollMetrics(
  element: HTMLElement,
  metrics: { scrollHeight: () => number; clientHeight: number; scrollTop: number },
) {
  let scrollTop = metrics.scrollTop;

  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => metrics.scrollHeight(),
  });
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });

  const scrollTo = vi.fn((options: ScrollToOptions) => {
    const max = Math.max(0, metrics.scrollHeight() - metrics.clientHeight);
    const top = typeof options.top === 'number' ? options.top : scrollTop;
    scrollTop = Math.min(Math.max(top, 0), max);
  });
  element.scrollTo = scrollTo as unknown as typeof element.scrollTo;

  return {
    scrollTo,
    getScrollTop: () => scrollTop,
    setScrollTop: (value: number) => {
      scrollTop = value;
    },
    distanceToBottom: () => metrics.scrollHeight() - scrollTop - metrics.clientHeight,
  };
}

/**
 * 装几何桩 + 让内容高度可变。
 * `scrollTop` 是「挂载那一次贴底之后的落点」（挂载贴底发生在装桩之前，桩装不上）。
 */
function attachMetrics(wrapper: Awaited<ReturnType<typeof mountPage>>, startHeight: number, scrollTop: number) {
  const viewport = wrapper.find('.mx-stream').element as HTMLElement;
  let contentHeight = startHeight;
  const metrics = fakeScrollMetrics(viewport, {
    scrollHeight: () => contentHeight,
    clientHeight: CLIENT_HEIGHT,
    scrollTop,
  });
  metrics.scrollTo.mockClear();
  return {
    metrics,
    setContentHeight: (next: number) => {
      contentHeight = next;
    },
  };
}

beforeEach(() => {
  clearRuntimeStore();
  loadRoomMessagesStateMock.mockReset();
  loadOlderRoomMessagesStateMock.mockReset();
  teamIdRef.value = TEAM_ID;
  installFakeResizeObserver();

  seedTeamAgents(TEAM_ID, [agent()]);
  seedTeamRooms(TEAM_ID, [room()]);
  loadRoomMessagesStateMock.mockImplementation(async (_teamId: number, roomId: number) => {
    const messages = [message()];
    seedRoomMessages(roomId, messages, { hasMoreHistory: false });
    return messages;
  });
});

describe('#641 内容异步长高（图片就位）后重新贴底', () => {
  it('从活动卡片返回（页面重新挂载、store 已有消息）→ 图片就位把内容顶高 520px 后仍贴底', async () => {
    // 返回 = 同一个房间的页面被重新挂载；此刻 store 里已经有上一页消息（`loadRoomMessagesState`
    // 重新取回同一页，条数没变 ⇒ `props.messages` 的 watch 不会再滚一次）。
    seedRoomMessages(ROOM_ID, [message()], { hasMoreHistory: false });
    const wrapper = await mountPage();
    const { metrics, setContentHeight } = attachMetrics(
      wrapper,
      PLACEHOLDER_HEIGHT,
      PLACEHOLDER_HEIGHT - CLIENT_HEIGHT,
    );
    // 观察器启动后浏览器先报一次**当前**尺寸：只建基线，不该引起任何滚动。
    triggerLastResizeObserver();
    await flushPromises();
    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.distanceToBottom()).toBe(0);

    // 图片就位：内容 1600 → 2120（占位 72 → 真图 260 那一段）。
    setContentHeight(PLACEHOLDER_HEIGHT + IMAGE_GROWTH);
    triggerLastResizeObserver();
    await flushPromises();

    expect(metrics.scrollTo).toHaveBeenCalled();
    expect(metrics.distanceToBottom()).toBe(0);
    expect(metrics.getScrollTop()).toBe(PLACEHOLDER_HEIGHT + IMAGE_GROWTH - CLIENT_HEIGHT);
  });

  it('正在翻历史（距底 1000px）时图片就位 → 一次都不许滚，位置一点不动', async () => {
    const wrapper = await mountPage();
    const { metrics, setContentHeight } = attachMetrics(wrapper, PLACEHOLDER_HEIGHT, 200);
    triggerLastResizeObserver();
    await flushPromises();
    expect(metrics.distanceToBottom()).toBe(PLACEHOLDER_HEIGHT - 200 - CLIENT_HEIGHT);

    setContentHeight(PLACEHOLDER_HEIGHT + IMAGE_GROWTH);
    triggerLastResizeObserver();
    await flushPromises();

    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.getScrollTop()).toBe(200);
  });

  it('边界：长高前距底 96px 跟随、97px 不跟随（与列表自身跟手口径同源）', async () => {
    // 96px：跟随
    const sticky = await mountPage();
    const near = attachMetrics(sticky, PLACEHOLDER_HEIGHT, PLACEHOLDER_HEIGHT - CLIENT_HEIGHT - 96);
    triggerLastResizeObserver();
    await flushPromises();
    expect(near.metrics.distanceToBottom()).toBe(96);
    near.setContentHeight(PLACEHOLDER_HEIGHT + IMAGE_GROWTH);
    triggerLastResizeObserver();
    await flushPromises();
    expect(near.metrics.scrollTo).toHaveBeenCalled();
    expect(near.metrics.distanceToBottom()).toBe(0);
    sticky.unmount();

    // 97px：不跟随
    clearRuntimeStore();
    seedTeamAgents(TEAM_ID, [agent()]);
    seedTeamRooms(TEAM_ID, [room()]);
    const reading = await mountPage();
    const far = attachMetrics(reading, PLACEHOLDER_HEIGHT, PLACEHOLDER_HEIGHT - CLIENT_HEIGHT - 97);
    triggerLastResizeObserver();
    await flushPromises();
    expect(far.metrics.distanceToBottom()).toBe(97);
    far.setContentHeight(PLACEHOLDER_HEIGHT + IMAGE_GROWTH);
    triggerLastResizeObserver();
    await flushPromises();
    expect(far.metrics.scrollTo).not.toHaveBeenCalled();
    expect(far.metrics.getScrollTop()).toBe(PLACEHOLDER_HEIGHT - CLIENT_HEIGHT - 97);
  });

  it('内容没长高（尺寸通知但高度没变）→ 不白滚一次', async () => {
    const wrapper = await mountPage();
    const { metrics } = attachMetrics(wrapper, PLACEHOLDER_HEIGHT, 200);
    triggerLastResizeObserver();
    await flushPromises();
    await nextTick();

    triggerLastResizeObserver();
    await flushPromises();

    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.getScrollTop()).toBe(200);
  });
});
