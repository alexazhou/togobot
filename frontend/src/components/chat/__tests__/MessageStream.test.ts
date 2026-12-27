import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MessageStream from '../MessageStream.vue';
import i18n from '../../../i18n';
import type { MessageInfo, RoomMemberProfile } from '../../../types';

const memberProfiles: RoomMemberProfile[] = [
  {
    id: 7,
    name: 'alice',
    i18n: {},
    employee_number: 1,
    role_template_name: 'Engineer',
    is_leader: false,
  },
];

function createMessage(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 1,
    sender_id: 7,
    sender_display_name: 'Alice',
    content: 'plain text',
    time: '2026-05-08T00:00:00Z',
    seq: 1,
    insert_immediately: false,
    ...overrides,
  };
}

function createMember(overrides: Partial<RoomMemberProfile> = {}): RoomMemberProfile {
  return {
    id: 8,
    name: 'worker',
    i18n: {},
    employee_number: 2,
    role_template_name: 'Operator',
    is_leader: false,
    ...overrides,
  };
}

describe('MessageStream', () => {
  it('renders published messages with markdown formatting', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          createMessage({
            content: '**bold**\n\n```ts\nconst answer = 42;\n```',
          }),
        ],
        memberProfiles,
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('.bubble strong').text()).toBe('bold');
    expect(wrapper.find('.bubble pre code').text()).toContain('const answer = 42;');
  });

  it('keeps floating message previews as plain text summaries', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          // 浮动待读区只放「私聊 + Operator 发 + Agent 未读」的消息。
          createMessage({
            db_id: 2,
            sender_id: -1,
            seq: 5,
            content: 'Queue **now** with `code` and [link](https://example.com)',
          }),
        ],
        memberProfiles,
        isPrivate: true,
        agentReadSeq: 5,
      },
      global: {
        plugins: [i18n],
      },
    });

    const preview = wrapper.find('.pending-message-content').text();
    expect(preview).toContain('Queue now with code and link');
    expect(preview).not.toContain('**');
    expect(preview).not.toContain('`');
  });

  it('emits clickAgent when a sender avatar is clicked', async () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [createMessage()],
        memberProfiles,
      },
      global: {
        plugins: [i18n],
      },
    });

    await wrapper.find('.sender-avatar').trigger('click');

    expect(wrapper.emitted('clickAgent')).toEqual([[7]]);
  });

  it('双 AI 单聊：Agent 1 发给 Agent 2 的未读消息进浮动待读区，读游标推进后移入主流并显示 ⚡', async () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          createMessage({
            db_id: 10,
            sender_id: 1,
            seq: 5,
            insert_immediately: true,
            content: 'urgent: stop and re-check',
          }),
        ],
        memberProfiles,
        isPrivate: true,
        roomAgents: [1, 2],
        agentReadIndex: { '2': 5 },
      },
      global: {
        plugins: [i18n],
      },
    });

    // Agent 2 尚未读到 seq=5（游标语义：等于游标也还没读）→ 应挂在浮动待读区
    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);
    expect(wrapper.findAll('.message-row').length).toBe(0);

    // Agent 2 读游标推进到 6 → 该消息转入主流，并保留「已立即注入」标记
    await wrapper.setProps({ agentReadIndex: { '2': 6 } });

    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
    expect(wrapper.findAll('.message-row').length).toBe(1);
    expect(wrapper.find('.msg-status--immediate').exists()).toBe(true);
  });

  it('Operator + AI 单聊：AI 发给 Operator 的消息始终在主流，不进浮动待读区', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          createMessage({ db_id: 11, sender_id: 1, seq: 7, content: 'report to operator' }),
        ],
        memberProfiles,
        isPrivate: true,
        roomAgents: [-1, 1],
        agentReadIndex: { '1': 0 },
      },
      global: {
        plugins: [i18n],
      },
    });

    // AI → Operator 方向没有 AI 接收方，恒视为已读
    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
    expect(wrapper.findAll('.message-row').length).toBe(1);
  });

  it('Operator + AI 单聊：Operator 发给 AI 的未读消息仍进浮动待读区', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          createMessage({ db_id: 12, sender_id: -1, seq: 5, content: 'operator guidance' }),
        ],
        memberProfiles,
        isPrivate: true,
        roomAgents: [-1, 1],
        agentReadIndex: { '1': 5 },
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);
    expect(wrapper.findAll('.message-row').length).toBe(0);
  });

  it('Operator + AI 单聊：按接收方读游标判定已读（Operator 消息已读后不进浮动区）', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          createMessage({ db_id: 13, sender_id: -1, seq: 5, content: 'already read guidance' }),
        ],
        memberProfiles,
        isPrivate: true,
        roomAgents: [-1, 1],
        agentReadIndex: { '1': 9 },
      },
      global: {
        plugins: [i18n],
      },
    });

    // 接收方 AI(1) 的读游标已是 9 > 5，该消息已读，应进主流
    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
    expect(wrapper.findAll('.message-row').length).toBe(1);
  });

  it('docks the working indicator to the bottom when there are no floating messages', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [createMessage()],
        memberProfiles,
        workingAgent: createMember({ id: 9 }),
      },
      global: {
        plugins: [i18n],
      },
    });

    expect(wrapper.find('.working-indicator').classes()).toContain('working-indicator--dock-bottom');
    expect(wrapper.find('.working-indicator').classes()).not.toContain('working-indicator--above-queue');
  });

  it('does not dock the working indicator when floating messages are shown above the dock', () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [
          createMessage(),
          createMessage({
            db_id: 3,
            sender_id: -1,
            seq: 6,
            content: 'queued task',
          }),
        ],
        memberProfiles,
        workingAgent: createMember({ id: 9 }),
        isPrivate: true,
        agentReadSeq: 6,
      },
      global: {
        plugins: [i18n],
      },
    });

    const indicator = wrapper.find('.working-indicator');
    expect(indicator.exists()).toBe(true);
    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);
    expect(indicator.classes()).not.toContain('working-indicator--dock-bottom');
    // 处理中行直接压在待读队列上方：两块要收成一组（间距由 22px 收到 10px）。
    expect(indicator.classes()).toContain('working-indicator--above-queue');
  });

  it('容器隐藏（clientHeight === 0）时不触发 loadOlderMessages，避免切换 tab 后死循环拉取历史', async () => {
    const wrapper = mount(MessageStream, {
      props: {
        messages: [createMessage()],
        memberProfiles,
        hasMoreHistory: true,
        loadingOlderMessages: false,
      },
      global: {
        plugins: [i18n],
      },
    });

    const stream = wrapper.find('.message-stream').element as HTMLElement;
    Object.defineProperty(stream, 'clientHeight', { value: 0, configurable: true });
    Object.defineProperty(stream, 'scrollHeight', { value: 0, configurable: true });

    await wrapper.setProps({ hasMoreHistory: false });
    await wrapper.setProps({ hasMoreHistory: true });
    await wrapper.find('.message-stream').trigger('scroll');

    expect(wrapper.emitted('loadOlderMessages')).toBeUndefined();
  });
});

/**
 * #610：房间里「发生消息」（收到或自己发出）时，当前查看位置不在最底部也要自动滚到底；
 * 但向上加载更早历史（prepend）时视口必须保持原位，存量消息的深变化也不能抢走阅读位置。
 */
describe('MessageStream #610：来新消息时不在底部也要滚到底', () => {
  beforeEach(() => {
    // rAF 同步执行：`scrollToBottom` 用来清 `programmaticScroll` 的那一帧要立刻落地，
    // 否则「用户往上翻」触发的 scroll 事件会被当成程序滚动，贴底状态翻不过来（用例就测不到真实路径）。
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** happy-dom 里没有布局：把滚动几何量按「已渲染的消息行数」挂钩，量到的才是真实 DOM 的样子。 */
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

  function mountStream(
    messages: MessageInfo[],
    extraProps: Record<string, unknown> = {},
  ) {
    return mount(MessageStream, {
      props: { messages, memberProfiles, ...extraProps },
      global: { plugins: [i18n] },
    });
  }

  it('用户往上翻历史（不在底部）时，末尾来新消息自动滚到底', async () => {
    const wrapper = mountStream([createMessage({ db_id: 1, seq: 1 })]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    // 用户滚到最上面：scroll 事件把贴底状态翻成 false（此时 scrollTop 0，远不在底部）。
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

  it('自己发出的消息（右侧气泡）追加到末尾时同样滚到底', async () => {
    const wrapper = mountStream([createMessage({ db_id: 1, seq: 1 })]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    await wrapper.find('.message-stream').trigger('scroll');
    expect(metrics.getScrollTop()).toBe(0);

    await wrapper.setProps({
      messages: [
        createMessage({ db_id: 1, seq: 1 }),
        createMessage({ db_id: 2, seq: 2, sender_id: -1, content: '自己发的' }),
      ],
    });
    await flushPromises();

    expect(metrics.getScrollTop()).toBe(1600);
  });

  it('向上加载更早历史（prepend）时视口保持原位，不跳到底部', async () => {
    const wrapper = mountStream([createMessage({ db_id: 5, seq: 5, content: '原来最早' })], {
      hasMoreHistory: true,
      loadingOlderMessages: false,
    });
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    // 滚到顶部：既触发「加载更早」，也把此刻的 scrollHeight(1200)/scrollTop(0) 记成 prepend 锚点。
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

    // 锚点记的是 prepend 前的 scrollHeight=1200 / scrollTop=0；prepend 后 4 条 → 2400。
    // 新 scrollTop = 0 + (2400 - 1200) = 1200：视口仍停在「原来最早」那条上，
    // 没有被拽到底部（底部是 2400 - 400 = 2000）。
    expect(metrics.getScrollTop()).toBe(2400 - 1200);
    expect(metrics.getScrollTop()).not.toBe(2400 - 400);
  });

  it('存量消息的深变化（末尾没换人）不抢用户正在看的位置', async () => {
    const first = createMessage({ db_id: 1, seq: 1, content: '旧内容' });
    const second = createMessage({ db_id: 2, seq: 2, content: '第二条' });
    const wrapper = mountStream([first, second]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    await wrapper.find('.message-stream').trigger('scroll');
    expect(metrics.getScrollTop()).toBe(0);

    // 只改存量消息的内容（末尾那条没变）→ 不算新消息，不该滚。
    await wrapper.setProps({
      messages: [{ ...first, content: '改过的内容' }, second],
    });
    await flushPromises();

    expect(metrics.getScrollTop()).toBe(0);
  });

  it('强滚到底后「贴底」状态恢复：随后「处理中」标记出现仍会跟着贴底', async () => {
    const wrapper = mountStream([createMessage({ db_id: 1, seq: 1 })]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    const metrics = stubScrollMetrics(stream, () => wrapper.findAll('.message-row').length, 0);

    await wrapper.find('.message-stream').trigger('scroll');
    await wrapper.setProps({
      messages: [
        createMessage({ db_id: 1, seq: 1 }),
        createMessage({ db_id: 2, seq: 2, content: '新消息' }),
      ],
    });
    await flushPromises();
    expect(metrics.getScrollTop()).toBe(1600);

    // 处理中标记出现：内容变高 40px，贴底的人要跟到新的底（1600 → 1640）。
    Object.defineProperty(stream, 'scrollHeight', {
      configurable: true,
      get: () => 1640,
    });
    await wrapper.setProps({ workingAgent: createMember({ id: 9 }) });
    await flushPromises();

    expect(metrics.getScrollTop()).toBe(1640);
  });

  it('下一帧排版后 scrollHeight 继续变大时，scrollToBottom 会复核并补滚到真实底部', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    });

    const wrapper = mountStream([createMessage({ db_id: 1, seq: 1 })]);
    const stream = wrapper.find('.message-stream').element as HTMLElement;
    let extraHeight = 0;
    let scrollTop = 0;
    const getScrollHeight = () => 800 + 400 * wrapper.findAll('.message-row').length + extraHeight;
    Object.defineProperty(stream, 'scrollHeight', {
      configurable: true,
      get: getScrollHeight,
    });
    Object.defineProperty(stream, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(stream, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, getScrollHeight() - 400));
      },
    });

    await wrapper.setProps({
      messages: [
        createMessage({ db_id: 1, seq: 1 }),
        createMessage({ db_id: 2, seq: 2, content: '新消息' }),
      ],
    });
    await flushPromises();
    expect(scrollTop).toBe(1600 - 400);

    // 模拟 WKWebView 在下一帧才完成最终折行/排版（scrollHeight 涨到 1680）
    extraHeight = 80;
    while (rafQueue.length > 0) {
      rafQueue.shift()?.(0);
    }
    expect(scrollTop).toBe(1680 - 400);
  });
});
