import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ConsoleChatPanel from '../ConsoleChatPanel.vue';
import i18n from '../../../i18n';
import { clearRuntimeStore } from '../../../realtime/runtimeStore';
import type { MessageInfo, RoomState } from '../../../types';

/**
 * #610：房间消息流「来新消息就滚到底」——Control 台这条链路的观测口径。
 *
 * 这条链路上有两道「不在底部不跟滚」的旧闸门：
 *   1. `MessageStream.vue` 的 `stickToBottom`（组件级，看自己的滚动容器）；
 *   2. `ConsoleChatPanel.vue` 的 `shouldFollowMessages`（面板级，watch `messages.length`）。
 * 这里直接从面板挂载，验的是「两道闸门之后用户看到的结果」。
 */
vi.mock('../../../api', () => ({
  postRoomMessage: vi.fn(),
  escalateMessageToImmediate: vi.fn(),
}));

function createRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: 9,
    room_name: 'Team大群',
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    agents: [-1, 101, 102, 103],
    tags: [],
    biz_id: null,
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    ...overrides,
  };
}

function createMessage(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 1,
    sender_id: 101,
    sender_display_name: '小马哥',
    content: '历史消息',
    time: '2026-12-17 02:00:00',
    seq: 1,
    insert_immediately: false,
    ...overrides,
  };
}

describe('ConsoleChatPanel #610：来新消息时不在底部也要滚到底', () => {
  beforeEach(() => {
    clearRuntimeStore();
    // rAF 同步执行：`scrollToBottom` 清 `programmaticScroll` 的那一帧要立刻落地，
    // 用户往上翻触发的 scroll 事件才会真的把贴底状态翻成 false。
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountPanel(messages: MessageInfo[]) {
    return mount(ConsoleChatPanel, {
      props: {
        currentRoom: createRoom(),
        agents: [],
        deptTree: null,
        roleTemplates: [],
        messages,
        hasMoreHistory: true,
        loadingOlderMessages: false,
        errorMessage: '',
        reloadingMessages: false,
        teamEnabled: true,
      },
      global: { plugins: [i18n] },
    });
  }

  /** happy-dom 没有布局：滚动几何量按「已渲染的消息行数」挂钩（每条 400px，视口 400px）。 */
  function stubScrollMetrics(
    element: HTMLElement,
    rows: () => number,
    initialScrollTop: number,
  ): { getScrollTop: () => number } {
    let scrollTop = initialScrollTop;
    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      get: () => 800 + 400 * rows(),
    });
    Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    return { getScrollTop: () => scrollTop };
  }

  it('用户往上翻历史（不在底部）时，末尾来新消息自动滚到底', async () => {
    const wrapper = mountPanel([createMessage({ db_id: 1, seq: 1 })]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    // 滚到最上面：旧口径下这一步会让面板与消息流都进入「不跟随」。
    await wrapper.find('.message-stream').trigger('scroll');
    expect(metrics.getScrollTop()).toBe(0);

    await wrapper.setProps({
      messages: [
        createMessage({ db_id: 1, seq: 1 }),
        createMessage({ db_id: 2, seq: 2, content: '新消息' }),
      ],
    });
    await flushPromises();

    // 两条消息 → scrollHeight 800 + 400*2 = 1600：滚到了新的底部。
    expect(metrics.getScrollTop()).toBe(1600);
  });

  it('向上加载更早历史（prepend）时视口保持原位，不跳到底部', async () => {
    const wrapper = mountPanel([createMessage({ db_id: 5, seq: 5, content: '原来最早' })]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    // 滚到顶部：触发「加载更早」，同时把此刻的 scrollHeight(1200)/scrollTop(0) 记成 prepend 锚点。
    await wrapper.find('.message-stream').trigger('scroll');
    expect(wrapper.emitted('loadOlderMessages')).toHaveLength(1);

    await wrapper.setProps({
      messages: [
        createMessage({ db_id: 2, seq: 2, content: '更早 A' }),
        createMessage({ db_id: 3, seq: 3, content: '更早 B' }),
        createMessage({ db_id: 4, seq: 4, content: '更早 C' }),
        createMessage({ db_id: 5, seq: 5, content: '原来最早' }),
      ],
    });
    await flushPromises();

    // 锚点 1200 → prepend 后 2400：新 scrollTop = 0 + (2400 - 1200) = 1200，
    // 视口仍停在「原来最早」那条上（底部是 2400 - 400 = 2000）。
    expect(metrics.getScrollTop()).toBe(2400 - 1200);
  });

  it('切换房间会重建 MessageStream 实例，不残留上一间房的滚动状态', async () => {
    const wrapper = mountPanel([createMessage({ db_id: 1, seq: 1 })]);
    const oldStreamEl = wrapper.find('.message-stream').element;

    await wrapper.setProps({
      currentRoom: createRoom({ room_id: 10, room_name: '新房间' }),
      messages: [createMessage({ db_id: 10, seq: 1, content: '新房间消息' })],
    });
    await flushPromises();

    const newStreamEl = wrapper.find('.message-stream').element;
    expect(newStreamEl).not.toBe(oldStreamEl);
  });
});
