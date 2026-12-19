import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import MobileChatPage from '../pages/MobileChatPage.vue';
import i18n from '../../i18n';
import {
  applyRealtimeEvent,
  clearRuntimeStore,
  getRoomEntry,
  seedRoomMessages,
  seedTeamAgents,
  seedTeamRooms,
} from '../../realtime/runtimeStore';
import type { MessageInfo, RoomState, TeamSummary } from '../../types';
import { clearTeams, teams } from '../../teamStore';
import { clearGlobalRequestError, globalRequestErrors } from '../../appUiState';

/**
 * 对话页集成测试（#501）。
 *
 * 只 mock「外部世界」：后端接口（`api`）、数据装配（`runtimeActions`）、团队上下文
 * （`useMobileRuntime`）。**store / selectors / 组件全是真的**——这样下面这些断言证明的是
 * 「页面真的接在这套运行时上」：
 * - 历史消息来自 `loadRoomMessagesState`，实时消息来自 store 的 `applyRealtimeEvent`
 *   （页面没有把消息快照进本地 ref，所以「无需刷新即可见」是接线正确性的结果）；
 * - 发送走 `postRoomMessage`，失败保留草稿并可重试。
 */
const TEAM_ID = 1;
const ROOM_ID = 5;

const postRoomMessageMock = vi.fn();
const loadRoomMessagesStateMock = vi.fn();
const loadOlderRoomMessagesStateMock = vi.fn();
/** #582：待读浮层「立即引导」走的升级接口。 */
const escalateMessageToImmediateMock = vi.fn();

vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  postRoomMessage: (...args: unknown[]) => postRoomMessageMock(...args),
  escalateMessageToImmediate: (...args: unknown[]) => escalateMessageToImmediateMock(...args),
}));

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

function message(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 1,
    sender_id: 3,
    sender_display_name: '小马哥',
    content: '历史消息一',
    time: '2026-12-06 17:00:00',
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
    agents: [3],
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    ...overrides,
  };
}

async function mountPage() {
  const wrapper = mount(MobileChatPage, {
    props: { roomId: ROOM_ID },
    global: { plugins: [i18n], stubs },
  });
  await flushPromises();
  return wrapper;
}

const renderedContents = (wrapper: Awaited<ReturnType<typeof mountPage>>) => (
  wrapper.findAll('.mx-msg__bubble').map((node) => node.text())
);

beforeEach(() => {
  clearRuntimeStore();
  clearTeams();
  clearGlobalRequestError();
  postRoomMessageMock.mockReset();
  loadRoomMessagesStateMock.mockReset();
  loadOlderRoomMessagesStateMock.mockReset();
  escalateMessageToImmediateMock.mockReset();
  escalateMessageToImmediateMock.mockResolvedValue(undefined);
  teamIdRef.value = TEAM_ID;

  seedTeamRooms(TEAM_ID, [room()]);

  loadRoomMessagesStateMock.mockImplementation(async (_teamId: number, roomId: number) => {
    const messages = [
      message({ db_id: 1, content: '历史消息一', seq: 1, time: '2026-12-06 17:00:00' }),
      message({ db_id: 2, content: '历史消息二', seq: 2, time: '2026-12-06 17:00:30' }),
    ];
    seedRoomMessages(roomId, messages, { hasMoreHistory: true });
    return messages;
  });
});

describe('mobile/pages/MobileChatPage', () => {
  it('进房间即装载历史消息，按顺序渲染真实内容', async () => {
    const wrapper = await mountPage();

    expect(loadRoomMessagesStateMock).toHaveBeenCalledWith(TEAM_ID, ROOM_ID);
    expect(renderedContents(wrapper)).toEqual(['历史消息一', '历史消息二']);
    // 有消息就不能出现空态（交付标准 6）。
    expect(wrapper.find('.mx-stream__empty').exists()).toBe(false);
  });

  it('实时消息由 store 推进，页面不刷新即可见（交付标准 3/4）', async () => {
    const wrapper = await mountPage();
    expect(renderedContents(wrapper)).toHaveLength(2);

    // 模拟 WS 推来一条别人的消息：走真实的 store 入口，不碰页面内部状态。
    applyRealtimeEvent({
      type: 'message',
      teamId: TEAM_ID,
      roomId: ROOM_ID,
      roomName: '研发群',
      message: message({
        db_id: 3,
        sender_id: 4,
        sender_display_name: '李哥',
        content: '实时到达的一条',
        seq: 3,
        time: '2026-12-06 17:01:00',
      }),
    });
    await flushPromises();

    expect(renderedContents(wrapper)).toEqual(['历史消息一', '历史消息二', '实时到达的一条']);
    // 只是新增，不重载：证明「无需手动刷新」不是靠重新拉接口。
    expect(loadRoomMessagesStateMock).toHaveBeenCalledTimes(1);
  });

  it('连续多条实时消息全部落地且顺序正确（交付标准 4）', async () => {
    const wrapper = await mountPage();

    for (let index = 0; index < 5; index += 1) {
      applyRealtimeEvent({
        type: 'message',
        teamId: TEAM_ID,
        roomId: ROOM_ID,
        roomName: '研发群',
        message: message({
          db_id: 100 + index,
          sender_id: 4,
          sender_display_name: '李哥',
          content: `连发 ${index}`,
          seq: 10 + index,
          time: `2026-12-06 17:0${index + 1}:00`,
        }),
      });
    }
    await flushPromises();

    expect(renderedContents(wrapper).slice(2)).toEqual([
      '连发 0', '连发 1', '连发 2', '连发 3', '连发 4',
    ]);
  });

  it('发送成功：调用接口、清空草稿，消息经实时通道出现在列表末尾', async () => {
    // #630：能发送的前提是 Operator 在房间成员里（否则只剩观察模式提示），
    // 这条用例考的是「发送」，所以房间必须真的可发言。
    seedTeamRooms(TEAM_ID, [room({ agents: [-1, 3] })]);
    postRoomMessageMock.mockImplementation(async () => {
      applyRealtimeEvent({
        type: 'message',
        teamId: TEAM_ID,
        roomId: ROOM_ID,
        roomName: '研发群',
        message: message({
          db_id: 9,
          sender_id: -1,
          sender_display_name: '我',
          content: '我发的一条',
          seq: 20,
          time: '2026-12-06 17:05:00',
        }),
      });
    });

    const wrapper = await mountPage();
    const textarea = wrapper.find('textarea');
    await textarea.setValue('我发的一条');
    await wrapper.find('.mx-composer__send').trigger('click');
    await flushPromises();

    expect(postRoomMessageMock).toHaveBeenCalledWith(ROOM_ID, '我发的一条', false, []);
    expect((textarea.element as HTMLTextAreaElement).value).toBe('');
    expect(renderedContents(wrapper)[renderedContents(wrapper).length - 1]).toBe('我发的一条');
  });

  it('发送失败：显示提示、草稿不丢、再按一次就是重试（交付标准 5）', async () => {
    // #630：同上，可发言房间才有输入框可点。
    seedTeamRooms(TEAM_ID, [room({ agents: [-1, 3] })]);
    postRoomMessageMock.mockRejectedValueOnce(new Error('network down'));

    const wrapper = await mountPage();
    const textarea = wrapper.find('textarea');
    await textarea.setValue('会失败的一条');
    await wrapper.find('.mx-composer__send').trigger('click');
    await flushPromises();

    expect(wrapper.find('.mx-composer__error').exists()).toBe(true);
    // 草稿保留：用户可以再按一次发送重试，不会静默丢消息。
    expect((textarea.element as HTMLTextAreaElement).value).toBe('会失败的一条');

    postRoomMessageMock.mockResolvedValueOnce(undefined);
    await wrapper.find('.mx-composer__send').trigger('click');
    await flushPromises();

    expect(postRoomMessageMock).toHaveBeenCalledTimes(2);
    expect(postRoomMessageMock).toHaveBeenLastCalledWith(ROOM_ID, '会失败的一条', false, []);
    expect(wrapper.find('.mx-composer__error').exists()).toBe(false);
    expect((textarea.element as HTMLTextAreaElement).value).toBe('');
  });

  it('真空房间才显示空态', async () => {
    loadRoomMessagesStateMock.mockImplementation(async (_teamId: number, roomId: number) => {
      seedRoomMessages(roomId, [], { hasMoreHistory: false });
      return [];
    });

    const wrapper = await mountPage();
    expect(wrapper.find('.mx-stream__empty').exists()).toBe(true);
    expect(wrapper.findAll('.mx-msg')).toHaveLength(0);
  });

  it('上翻到顶向页面要更早一页，页面转调 loadOlderRoomMessagesState', async () => {
    const wrapper = await mountPage();
    loadOlderRoomMessagesStateMock.mockImplementation(async () => []);

    const viewport = wrapper.find('.mx-stream').element as HTMLElement;
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => 800 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => 0, set: () => {} });

    await wrapper.find('.mx-stream').trigger('scroll');
    await flushPromises();

    expect(loadOlderRoomMessagesStateMock).toHaveBeenCalledWith(TEAM_ID, ROOM_ID);
    expect(getRoomEntry(ROOM_ID).hasMoreHistory).toBe(true);
  });

  it('软键盘弹起时把页面压到可见区域高度，收起后清掉（判据 7 的接线部分）', async () => {
    const listeners = new Map<string, () => void>();
    const viewport = {
      height: 852,
      addEventListener: (type: string, handler: () => void) => listeners.set(type, handler),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 852 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });

    const wrapper = await mountPage();
    const page = wrapper.find('.mx-chat-page').element as HTMLElement;
    expect(listeners.has('resize')).toBe(true);

    // 键盘弹起：可见高度 532（少了 320px）→ 页面收紧并写进 CSS 变量。
    viewport.height = 532;
    listeners.get('resize')?.();
    expect(page.style.getPropertyValue('--mx-vv-height')).toBe('532px');
    // 同时把输入条底部安全区压成 0：键盘已盖住 home indicator，
    // PWA standalone 下 env(safe-area-inset-bottom) 仍是 34px，会白撑一段空隙。
    expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('0px');

    // 键盘收起：变量清掉，交回 100%，安全区还回去（走 --mx-safe-bottom 兜底）。
    viewport.height = 852;
    listeners.get('resize')?.();
    expect(page.style.getPropertyValue('--mx-vv-height')).toBe('');
    expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('');

    wrapper.unmount();
    // 卸载时监听与房间上下文都要摘掉，避免离开页面还在收事件。
    expect(listeners.size).toBe(0);
    expect(window.visualViewport).toBe(viewport);
    Reflect.deleteProperty(window, 'visualViewport');
  });

  it('装载失败给可见错误与刷新入口，且不谎报空房间', async () => {
    loadRoomMessagesStateMock.mockRejectedValueOnce(new Error('boom'));

    const wrapper = await mountPage();

    expect(wrapper.find('.mx-stream__hint.mx-hint--error').exists()).toBe(true);
    expect(wrapper.find('.mx-stream__empty').exists()).toBe(false);

    await wrapper.find('.mx-stream__retry').trigger('click');
    await flushPromises();
    expect(loadRoomMessagesStateMock).toHaveBeenCalledTimes(2);
    expect(renderedContents(wrapper)).toHaveLength(2);
  });

  it('键盘动画期间同一可见高度反复派发 resize/scroll：只写一次变量（#533 防抖动）', async () => {
    const listeners = new Map<string, () => void>();
    const viewport = {
      height: 852,
      addEventListener: (type: string, handler: () => void) => listeners.set(type, handler),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 852 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });

    const wrapper = await mountPage();
    const page = wrapper.find('.mx-chat-page').element as HTMLElement;
    const setSpy = vi.spyOn(page.style, 'setProperty');

    // iOS 键盘动画期间 resize/scroll 每帧都派发一次，但可见高度可能还是同一档。
    viewport.height = 532;
    listeners.get('resize')?.();
    listeners.get('scroll')?.();
    listeners.get('resize')?.();
    // 弹起这一档只写一轮（高度 + 输入条底部安全区两个变量），后续同高度的帧不再写。
    expect(setSpy).toHaveBeenCalledTimes(2);
    const afterKeyboardOpen = setSpy.mock.calls.length;
    expect(page.style.getPropertyValue('--mx-vv-height')).toBe('532px');
    expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('0px');

    // 高度真的变了（键盘还在弹/收）就必须跟进。
    viewport.height = 500;
    listeners.get('resize')?.();
    expect(setSpy).toHaveBeenCalledTimes(afterKeyboardOpen + 2);
    expect(page.style.getPropertyValue('--mx-vv-height')).toBe('500px');

    // 收起：清变量（removeProperty）不再写 setProperty，重复事件也不重复清。
    viewport.height = 852;
    listeners.get('resize')?.();
    listeners.get('scroll')?.();
    expect(page.style.getPropertyValue('--mx-vv-height')).toBe('');
    expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('');
    expect(setSpy).toHaveBeenCalledTimes(afterKeyboardOpen + 2);

    wrapper.unmount();
    Reflect.deleteProperty(window, 'visualViewport');
  });

  it('iOS PWA 真机场景：innerHeight 随键盘同缩时仍能识别展开态并复位外层 scrollY', async () => {
    const listeners = new Map<string, () => void>();
    const viewport = {
      height: 896,
      offsetTop: 0,
      pageTop: 0,
      addEventListener: (type: string, handler: () => void) => listeners.set(type, handler),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const origClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'offsetHeight');
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 896 });
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => 848 });
    Object.defineProperty(document.documentElement, 'offsetHeight', { configurable: true, get: () => 896 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
      viewport.offsetTop = 0;
      viewport.pageTop = 0;
    });

    try {
      const wrapper = await mountPage();
      const page = wrapper.find('.mx-chat-page').element as HTMLElement;
      const setSpy = vi.spyOn(page.style, 'setProperty');

      // 复现真机读数：键盘弹起时 innerHeight 与 visualViewport.height 一同缩到 480，
      // 同时 WebKit 把外层滚偏到 scrollY=416 / offsetTop=368。
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 480 });
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 416 });
      viewport.height = 480;
      viewport.offsetTop = 368;
      viewport.pageTop = 416;
      listeners.get('resize')?.();

      expect(page.style.getPropertyValue('--mx-vv-height')).toBe('480px');
      expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('0px');
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
      expect(setSpy).toHaveBeenCalledTimes(2);

      // 后续动画帧高度仍为 480 但 WebKit 再次尝试滚偏外层：不重写 CSS 变量，但仍拉回 (0, 0)。
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 120 });
      viewport.pageTop = 120;
      listeners.get('scroll')?.();
      expect(setSpy).toHaveBeenCalledTimes(2);
      expect(scrollToSpy).toHaveBeenCalledTimes(2);

      // 键盘收起：恢复全屏并清掉两个变量。
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 896 });
      viewport.height = 896;
      listeners.get('resize')?.();
      expect(page.style.getPropertyValue('--mx-vv-height')).toBe('');
      expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('');

      wrapper.unmount();
    } finally {
      scrollToSpy.mockRestore();
      Reflect.deleteProperty(window, 'visualViewport');
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
      if (origClientHeight) {
        Object.defineProperty(document.documentElement, 'clientHeight', origClientHeight);
      } else {
        Reflect.deleteProperty(document.documentElement, 'clientHeight');
      }
      if (origOffsetHeight) {
        Object.defineProperty(document.documentElement, 'offsetHeight', origOffsetHeight);
      } else {
        Reflect.deleteProperty(document.documentElement, 'offsetHeight');
      }
    }
  });

  it('双指放大导致 visualViewport.height 减半时（scale > 1），不误判为键盘展开', async () => {
    const listeners = new Map<string, () => void>();
    const viewport = {
      height: 852,
      scale: 1,
      addEventListener: (type: string, handler: () => void) => listeners.set(type, handler),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 852 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    try {
      const wrapper = await mountPage();
      const page = wrapper.find('.mx-chat-page').element as HTMLElement;

      // 用户双指放大 2x：visualViewport.height 减半到 426，但 scale = 2。
      viewport.scale = 2;
      viewport.height = 426;
      listeners.get('resize')?.();

      expect(page.style.getPropertyValue('--mx-vv-height')).toBe('');
      expect(page.style.getPropertyValue('--mx-composer-inset-bottom')).toBe('');
      expect(scrollToSpy).not.toHaveBeenCalled();

      wrapper.unmount();
    } finally {
      scrollToSpy.mockRestore();
      Reflect.deleteProperty(window, 'visualViewport');
    }
  });
});

/**
 * #582：手机端私聊消息页补齐「加急」——待读浮层（⏳ 排队中 / ⚡ 将尽快注入）+ 立即引导。
 *
 * 判定与升级全部复用共用件（`readCursor` / `PendingMessageDock` / `useRoomChatController`），
 * 所以这里断言的是「页面真的接在这套口径上」：
 * 1. 私聊 + 接收方 AI 未读 ⇒ 浮层出现，点「立即引导」打到升级接口（room_id + 消息 db_id）；
 * 2. 群聊/部门房没有立即注入 ⇒ 不出现浮层、也就没有入口；
 * 3. 升级失败要有可读提示（`chat.escalateFailed`），不静默失败。
 */
describe('#582 手机端私聊消息页的待读浮层与立即引导', () => {
  const privateRoom = () => room({
    room_type: 'private',
    agents: [-1, 3],
    agent_read_index: { '3': 1 },
  });

  const operatorMessage = (overrides: Partial<MessageInfo> = {}) => message({
    db_id: 10,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content: '这条要马上处理',
    seq: 1,
    insert_immediately: false,
    ...overrides,
  });

  function serveMessages(targetRoom: RoomState, messages: MessageInfo[]): void {
    seedTeamRooms(TEAM_ID, [targetRoom]);
    loadRoomMessagesStateMock.mockImplementation(async (_teamId: number, roomId: number) => {
      seedRoomMessages(roomId, messages, { hasMoreHistory: false });
      return messages;
    });
  }

  it('私聊里 operator 发出、AI 还没读到的消息显示「⏳ 排队中」，点「立即引导」打到升级接口', async () => {
    serveMessages(privateRoom(), [operatorMessage()]);
    const wrapper = await mountPage();

    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);
    expect(wrapper.find('.pending-message-status--queued').text()).toContain('排队中');
    const button = wrapper.find('.pending-message-action');
    expect(button.text()).toBe('立即引导');

    await button.trigger('click');
    await flushPromises();

    // 两个参数都要断言：room_id 错了会打到别的房间，db_id 错了会引导错消息。
    expect(escalateMessageToImmediateMock).toHaveBeenCalledTimes(1);
    expect(escalateMessageToImmediateMock).toHaveBeenCalledWith(ROOM_ID, 10);

    // WS 推 message_changed：insert_immediately=true ⇒ 徽标从「排队中」变「将尽快注入」
    applyRealtimeEvent({
      type: 'message_changed',
      teamId: TEAM_ID,
      roomId: ROOM_ID,
      roomName: '研发群',
      message: operatorMessage({ insert_immediately: true }),
    });
    await flushPromises();

    expect(wrapper.find('.pending-message-status--pending-immediate').exists()).toBe(true);
    expect(wrapper.find('.pending-message-status--queued').exists()).toBe(false);
    // 加急消息本来就会被尽快注入 ⇒ 不再给「立即引导」按钮（与 PC 同一判据）。
    expect(wrapper.find('.pending-message-action').exists()).toBe(false);
  });

  it('AI 已读（seq 落在读游标之前）就不算待读，没有浮层', async () => {
    serveMessages(privateRoom(), [operatorMessage(), operatorMessage({ db_id: 11, seq: 2 })]);
    // 读游标推到 2：seq 1 已读、seq 2 仍待读 → 浮层里只留第二条
    seedTeamRooms(TEAM_ID, [room({
      room_type: 'private',
      agents: [-1, 3],
      agent_read_index: { '3': 2 },
    })]);
    const wrapper = await mountPage();

    const bars = wrapper.findAll('.pending-message-bar');
    expect(bars).toHaveLength(1);
    expect(bars[0].text()).toContain('这条要马上处理');
    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);
  });

  it('群聊房不提供立即注入：即使有读游标也不出现待读浮层', async () => {
    serveMessages(room({ room_type: 'group', agents: [-1, 3], agent_read_index: { '3': 1 } }), [
      operatorMessage(),
    ]);
    const wrapper = await mountPage();

    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
    expect(wrapper.find('.pending-message-action').exists()).toBe(false);
  });

  it('升级失败在输入条上方给可读提示（chat.escalateFailed），不静默失败', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    escalateMessageToImmediateMock.mockRejectedValue(new Error('boom'));
    serveMessages(privateRoom(), [operatorMessage()]);
    const wrapper = await mountPage();

    await wrapper.find('.pending-message-action').trigger('click');
    await flushPromises();

    expect(wrapper.find('.mx-composer__error').text()).toBe('立即引导失败。');
    errorSpy.mockRestore();
  });
});

/**
 * #587：与 PC 对齐 —— 手机端私聊的待读消息不再以气泡出现在消息流里，只在待读浮层显示
 * （PC `MessageStream.streamMessages` 同一判据）；流被摘空时不弹「暂无消息」空态；
 * Agent 读到后（读游标前进）消息回到消息流。
 *
 * 判定仍然只有一份（`realtime/readCursor.ts` 的共用纯函数），所以这里断言的是
 * 「从气泡里摘掉的，恰好就是浮层里那几条」——不多摘、不少摘。
 */
describe('#587 待读消息摘出消息流（对齐 PC MessageStream.streamMessages）', () => {
  const privateRoomWith = (readIndex: number) => room({
    room_type: 'private',
    agents: [-1, 3],
    agent_read_index: { '3': readIndex },
  });

  const operatorSeq = (seq: number, content: string) => message({
    db_id: 20 + seq,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content,
    seq,
    insert_immediately: false,
  });

  function serve(targetRoom: RoomState, messages: MessageInfo[]): void {
    seedTeamRooms(TEAM_ID, [targetRoom]);
    loadRoomMessagesStateMock.mockImplementation(async (_teamId: number, roomId: number) => {
      seedRoomMessages(roomId, messages, { hasMoreHistory: false });
      return messages;
    });
  }

  it('待读消息不进气泡流：气泡只留已读历史，待读那条只在浮层里', async () => {
    // 读游标 = 2：seq 1 已读（留在消息流）、seq 2 待读（摘到浮层）
    serve(privateRoomWith(2), [
      operatorSeq(1, '已读的历史消息'),
      operatorSeq(2, '这条还在待读'),
    ]);
    const wrapper = await mountPage();

    expect(renderedContents(wrapper)).toEqual(['已读的历史消息']);
    expect(wrapper.findAll('.mx-msg')).toHaveLength(1);

    const bars = wrapper.findAll('.pending-message-bar');
    expect(bars).toHaveLength(1);
    expect(bars[0].text()).toContain('这条还在待读');
  });

  it('只有待读消息时：气泡流被摘空，也不显示「暂无消息」空态', async () => {
    serve(privateRoomWith(2), [operatorSeq(2, '房间里只有这条待读')]);
    const wrapper = await mountPage();

    expect(wrapper.findAll('.mx-msg')).toHaveLength(0);
    // 关键判据：房间不是空的（内容在浮层里），不能弹「暂无消息」
    expect(wrapper.find('.mx-stream__empty').exists()).toBe(false);
    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);
    expect(wrapper.find('.pending-message-bar').text()).toContain('房间里只有这条待读');
  });

  it('Agent 读到之后（读游标前进）消息回到消息流，浮层随之消失', async () => {
    serve(privateRoomWith(2), [operatorSeq(2, '等它读过之后就回来')]);
    const wrapper = await mountPage();
    expect(wrapper.findAll('.mx-msg')).toHaveLength(0);
    expect(wrapper.find('.pending-message-dock').exists()).toBe(true);

    // 读游标 2 → 3：seq 2 < 3 ⇒ 已读（同一份 readCursor 判据，PC 也是这么回流的）
    seedTeamRooms(TEAM_ID, [privateRoomWith(3)]);
    await flushPromises();

    expect(renderedContents(wrapper)).toEqual(['等它读过之后就回来']);
    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
    expect(wrapper.find('.mx-stream__empty').exists()).toBe(false);
  });

  it('私聊里 AI 自己发出的消息不算待读，照旧留在消息流（不误摘）', async () => {
    serve(privateRoomWith(5), [
      operatorSeq(1, '我发的已读消息'),
      message({
        db_id: 30,
        sender_id: 3,
        sender_display_name: '小马哥',
        content: 'AI 的回复',
        seq: 6,
      }),
    ]);
    const wrapper = await mountPage();

    expect(renderedContents(wrapper)).toEqual(['我发的已读消息', 'AI 的回复']);
    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
  });

  it('群聊房不摘消息：同样的消息仍在气泡流里（既有行为不变）', async () => {
    serve(room({ room_type: 'group', agents: [-1, 3], agent_read_index: { '3': 2 } }), [
      operatorSeq(1, '群里的第一条'),
      operatorSeq(2, '群里的第二条'),
    ]);
    const wrapper = await mountPage();

    expect(renderedContents(wrapper)).toEqual(['群里的第一条', '群里的第二条']);
    expect(wrapper.find('.pending-message-dock').exists()).toBe(false);
  });
});

/**
 * #623（Operator 2026-12-18）：控制房间的房间名统一取所属 agent 的 display_name，忽略 room 自己的名字。
 * 这里钉手机端**聊天页标题**（`h1.mx-page__title--detail`），与 PC 标题同口径。
 */
describe('#623 手机端聊天页标题：控制房取所属 agent 的 display_name', () => {
  const AGENT = {
    id: 3,
    name: 'xiao_ma',
    i18n: { display_name: { 'zh-CN': '小马哥' } },
    model: 'm',
    status: 'idle' as const,
  };

  it('控制房：标题显示 agent 的 display_name（不是 room_name，也不是 room.i18n 的旧名）', async () => {
    seedTeamAgents(TEAM_ID, [AGENT]);
    seedTeamRooms(TEAM_ID, [room({
      room_name: '旧房名',
      i18n: { display_name: { 'zh-CN': '旧显示名' } },
      room_type: 'private',
      agents: [-1, 3],
    })]);

    const wrapper = await mountPage();

    expect(wrapper.find('.mx-page__title--detail').text()).toBe('小马哥');
  });

  it('群聊：标题口径不变（房间自己的 i18n.display_name）', async () => {
    seedTeamAgents(TEAM_ID, [AGENT]);
    seedTeamRooms(TEAM_ID, [room({
      room_name: '研发群',
      i18n: { display_name: { 'zh-CN': '研发总群' } },
      room_type: 'group',
      agents: [-1, 3],
    })]);

    const wrapper = await mountPage();

    expect(wrapper.find('.mx-page__title--detail').text()).toBe('研发总群');
  });
});

describe('#630 不能发言的房间禁止输入（对齐 PC 观察模式）', () => {
  function team(overrides: Partial<TeamSummary> = {}): TeamSummary {
    return {
      id: TEAM_ID,
      name: '总部',
      i18n: {},
      working_directory: '',
      config: {},
      max_function_calls: null,
      enabled: true,
      created_at: '',
      updated_at: '',
      ...overrides,
    };
  }

  it('两个 Agent 的私聊房（成员里没有 Operator）：只出观察模式提示，不给输入框/发送键，且不发请求', async () => {
    // Operator 现场：点开「小美-小马哥」这类两 Agent 私聊房（agents 只有两个 agent id）。
    seedTeamRooms(TEAM_ID, [room({
      room_name: 'xiao_mei_小马哥',
      room_type: 'private',
      agents: [6, 27],
    })]);

    const wrapper = await mountPage();

    // 输入区整块被提示替换：textarea / 发送键 / 图片键都不渲染 ⇒ 「能输入 → 点了才 400」的路径不存在。
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.find('.mx-composer__send').exists()).toBe(false);
    expect(wrapper.find('.mx-composer__image').exists()).toBe(false);
    expect(wrapper.find('.mx-composer__notice').text()).toBe('当前为观察模式，请在私聊房间向对应 Agent 发送消息。');
    expect(postRoomMessageMock).not.toHaveBeenCalled();
    // 也就不会产生全局「请求失败」弹窗。
    expect(globalRequestErrors.value).toHaveLength(0);
  });

  it('观察模式房间不会「先能输入再报错」：草稿里预置文字也不出现发送键', async () => {
    seedTeamRooms(TEAM_ID, [room({ room_type: 'private', agents: [6, 27] })]);

    const wrapper = await mountPage();

    // 组件内部即便有 draft，也没有可点的发送入口（控件缺席，而不是禁用态可绕过）。
    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.find('.mx-composer__bar').exists()).toBe(false);
    expect(wrapper.find('.mx-composer__row').exists()).toBe(false);
  });

  it('团队停用：显示 chat.teamDisabled，同样不渲染输入框', async () => {
    teams.value = [team({ enabled: false })];
    seedTeamRooms(TEAM_ID, [room({ agents: [-1, 3] })]);

    const wrapper = await mountPage();

    expect(wrapper.find('textarea').exists()).toBe(false);
    expect(wrapper.find('.mx-composer__notice').text()).toBe('当前团队已停用，请先启用再发送消息。');
  });

  it('可发言房间（Operator 是成员）：没有提示，输入/发送照常', async () => {
    teams.value = [team()];
    seedTeamRooms(TEAM_ID, [room({ agents: [-1, 3] })]);

    const wrapper = await mountPage();

    expect(wrapper.find('.mx-composer__notice').exists()).toBe(false);
    const textarea = wrapper.find('textarea');
    expect(textarea.exists()).toBe(true);

    await textarea.setValue('能发出去');
    await wrapper.find('.mx-composer__send').trigger('click');
    await flushPromises();

    expect(postRoomMessageMock).toHaveBeenCalledWith(ROOM_ID, '能发出去', false, []);
  });

  it('房间还没载入（当前房间拿不到）时不误报观察模式', async () => {
    seedTeamRooms(TEAM_ID, []);
    const wrapper = await mountPage();
    expect(wrapper.find('.mx-composer__notice').exists()).toBe(false);
  });
});

describe('控制房间头部对齐 PC 端', () => {
  it('控制房间不显示「2 人」人数副标题，右上角改为「属性」按钮并打开 Agent 详情', async () => {
    const { createRouter, createMemoryHistory } = await import('vue-router');
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/agent/:agentId', name: 'mobile-agent-card', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } },
      ],
    });
    const pushSpy = vi.spyOn(router, 'push');

    seedTeamAgents(TEAM_ID, [{
      id: 3,
      name: 'pony',
      i18n: { display_name: { 'zh-CN': '小马哥' } },
      model: 'm',
      status: 'idle',
    } as never]);
    seedTeamRooms(TEAM_ID, [room({
      room_type: 'private',
      tags: ['CONTROL'],
      agents: [-1, 3],
    })]);

    const wrapper = mount(MobileChatPage, {
      props: { roomId: ROOM_ID },
      global: { plugins: [i18n, router], stubs },
    });
    await flushPromises();

    expect(wrapper.find('.mx-page__subtitle').exists()).toBe(false);
    expect(wrapper.find('[aria-label="2 人"]').exists()).toBe(false);

    const propBtn = wrapper.find('[data-test="control-room-properties"]');
    expect(propBtn.exists()).toBe(true);
    expect(propBtn.attributes('aria-label')).toBe('属性');

    await propBtn.trigger('click');
    await flushPromises();
    expect(pushSpy).toHaveBeenCalledWith({
      name: 'mobile-agent-card',
      params: { agentId: '3' },
    });
  });
});
