import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type DOMWrapper } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { nextTick, ref } from 'vue';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { AgentInfo, RoomState } from '../../types';
import { clearRuntimeStore, getTeamRooms, seedTeamAgents, seedTeamRooms } from '../../realtime/runtimeStore';
import MobileRoomRow from '../components/MobileRoomRow.vue';
import MobileRoomListPage from '../pages/MobileRoomListPage.vue';
import MobileTabBar from '../components/MobileTabBar.vue';

/**
 * #634：手机端「不显示该聊天」。
 *
 * 判据（钉用户看得见的东西）：
 * - 行长按（500ms，位移 ≤ 10px）→ 底部弹层里一项「不显示该聊天」；滑动取消、松手后不再补开房间；
 * - 占位条目（没有控制房的在职成员）长按**不弹**菜单；
 * - 点「不显示该聊天」→ 调 hide 接口（hidden: true），成功后该行从列表消失；
 * - 隐藏房只在搜索态可见（带「已隐藏」标记），点它 → 先 hide(false) 解除再进房。
 */
vi.mock('../../api/rooms', () => ({
  setTeamRoomPinned: vi.fn(),
  moveTeamRoomPin: vi.fn(),
  setTeamRoomHidden: vi.fn(),
}));

vi.mock('../../realtime/runtimeActions', () => ({
  loadTeamRooms: vi.fn(async () => []),
  loadDeptTree: vi.fn(async () => null),
}));

vi.mock('../composables/useMobileRuntime', async () => {
  const { ref: vueRef } = await import('vue');
  return {
    useMobileRuntime: () => ({
      teamId: vueRef<number | null>(TEAM_ID),
      ready: vueRef(true),
      error: vueRef(''),
      bootstrap: vi.fn(),
      switchTeam: vi.fn(),
      teardown: vi.fn(),
    }),
  };
});

vi.mock('../../teamStore', () => ({
  teams: ref([
    {
      id: 1,
      name: 'core',
      i18n: { display_name: { 'zh-CN': '内核组' } },
      working_directory: '',
      config: {},
      max_function_calls: null,
      enabled: true,
      created_at: '2026-12-09T09:00:00',
      updated_at: '2026-12-09T09:00:00',
    },
  ]),
}));

import { setTeamRoomHidden } from '../../api/rooms';

const TEAM_ID = 1;
const mockedHide = vi.mocked(setTeamRoomHidden);

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  const roomId = overrides.room_id ?? 1;
  return {
    room_id: roomId,
    room_name: `room-${roomId}`,
    i18n: { display_name: { 'zh-CN': `房间${roomId}` } },
    room_type: 'group',
    state: 'IDLE',
    need_scheduling: false,
    agents: [-1, 3],
    current_turn_agent_id: null,
    preview: '',
    unread: 0,
    ...overrides,
  } as RoomState;
}

function makeAgent(id: number, name: string): AgentInfo {
  return {
    id,
    name,
    display_name: name,
    i18n: {},
    status: 'active',
    special: false,
    employ_status: 'ON_BOARD',
  } as unknown as AgentInfo;
}

function makeI18n() {
  return createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN, en } });
}

function mountRow(target: RoomState, agents: AgentInfo[]) {
  return mount(MobileRoomRow, {
    props: { room: target, agents, active: false },
    global: { plugins: [makeI18n()] },
  });
}

function mountPage() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'mobile-rooms', component: { template: '<div />' } },
      { path: '/chat/:roomId', name: 'mobile-chat', component: { template: '<div />' } },
    ],
  });
  const wrapper = mount(MobileRoomListPage, {
    global: { plugins: [makeI18n(), router] },
  });
  return { wrapper, router };
}

/** 按住一行满 500ms（假时钟推 600ms 再回真时钟，避免 flushPromises 卡在假 setTimeout 上）。 */
async function longPress(element: Pick<DOMWrapper<Element>, 'trigger'>): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await element.trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
  vi.advanceTimersByTime(600);
  vi.useRealTimers();
  await element.trigger('touchend');
  await flushPromises();
}

function rowByText(wrapper: ReturnType<typeof mountPage>['wrapper'], text: string) {
  const row = wrapper.findAll('[data-testid="mx-room-row"]').find((item) => item.text().includes(text));
  expect(row, `找不到行：${text}`).toBeTruthy();
  return row!;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRuntimeStore();
  window.localStorage.clear();
  seedTeamAgents(TEAM_ID, [makeAgent(3, '小马哥'), makeAgent(4, '阿张')]);
});

describe('#634 手机行长按手势', () => {
  it('按住 500ms → 抛 longpress（带被按住的那间房）', async () => {
    const target = makeRoom({ room_id: 41, room_name: '按住我' });
    const wrapper = mountRow(target, []);
    await longPress(wrapper);

    expect(wrapper.emitted('longpress')).toEqual([[target]]);
  });

  it('按住途中手指滑动（位移 > 10px）→ 取消长按，不抛 longpress', async () => {
    const wrapper = mountRow(makeRoom({ room_id: 42 }), []);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await wrapper.trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    await wrapper.trigger('touchmove', { touches: [{ clientX: 40, clientY: 70 }] });
    vi.advanceTimersByTime(600);
    vi.useRealTimers();
    await wrapper.trigger('touchend');
    await flushPromises();

    expect(wrapper.emitted('longpress')).toBeUndefined();
  });

  it('长按松手后不补开房间（抑制紧随的 click）', async () => {
    const wrapper = mountRow(makeRoom({ room_id: 43 }), []);
    await longPress(wrapper);
    expect(wrapper.emitted('longpress')).toHaveLength(1);

    await wrapper.trigger('click');
    expect(wrapper.emitted('open')).toBeUndefined();
  });

  it('普通点按照常进房（抑制标记不吞掉后续正常点击）', async () => {
    const target = makeRoom({ room_id: 44 });
    const wrapper = mountRow(target, []);

    await wrapper.trigger('click');
    expect(wrapper.emitted('open')).toEqual([[target]]);
  });

  it('右键 / 长按触发的 contextmenu 走同一触发口，且一次手势只抛一次', async () => {
    const wrapper = mountRow(makeRoom({ room_id: 45 }), []);
    await wrapper.trigger('contextmenu');
    await wrapper.trigger('contextmenu');
    expect(wrapper.emitted('longpress')).toHaveLength(1);
  });

  /**
   * 二部测试验收打回的缺陷（真实触摸管线才复现）：长按满 500ms 时手指还按着就 emit 了 longpress
   * ⇒ 弹层全屏蒙版当场挂上；松手后浏览器为这次触摸补发 mousedown/mouseup/click，按「此刻」的
   * 命中目标落在蒙版上，把刚打开的弹层关掉。修法是在长按触发后的 `touchend` 上
   * `preventDefault()`（取消兼容鼠标事件的合成），所以 `touchend` 监听不能是 `.passive`。
   */
  it('长按触发后的 touchend 被 preventDefault（从源头取消松手补发的兼容鼠标事件）', async () => {
    const wrapper = mountRow(makeRoom({ room_id: 48 }), []);
    let preventedAtObserver: boolean | null = null;
    // 观察者挂在组件监听器之后：读到的就是组件调用 preventDefault 后的默认行为状态。
    wrapper.element.addEventListener('touchend', (event: Event) => {
      preventedAtObserver = event.defaultPrevented;
    });

    await longPress(wrapper);

    expect(wrapper.emitted('longpress')).toHaveLength(1);
    expect(preventedAtObserver).toBe(true);
  });

  it('普通点按（未触发长按）的 touchend 不取消默认行为，不误伤正常点击', async () => {
    const wrapper = mountRow(makeRoom({ room_id: 49 }), []);
    let preventedAtObserver: boolean | null = null;
    wrapper.element.addEventListener('touchend', (event: Event) => {
      preventedAtObserver = event.defaultPrevented;
    });

    await wrapper.trigger('touchstart', { touches: [{ clientX: 30, clientY: 30 }] });
    await wrapper.trigger('touchend');

    expect(preventedAtObserver).toBe(false);
    await wrapper.trigger('click');
    expect(wrapper.emitted('open')).toHaveLength(1);
  });
});

describe('#634 手机行「已隐藏」标记', () => {
  it('hidden 房显示「已隐藏」标记，普通房不显示', () => {
    const hiddenRow = mountRow(makeRoom({ room_id: 46, hidden: true }), []);
    expect(hiddenRow.find('[data-testid="mx-room-hidden-badge"]').text()).toBe('已隐藏');

    const normalRow = mountRow(makeRoom({ room_id: 47 }), []);
    expect(normalRow.find('[data-testid="mx-room-hidden-badge"]').exists()).toBe(false);
  });
});

describe('#634 手机列表页：长按菜单 + 隐藏', () => {
  beforeEach(() => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 61, i18n: { display_name: { 'zh-CN': '可见房' } } }),
      makeRoom({ room_id: 62, i18n: { display_name: { 'zh-CN': '藏起来房' } }, hidden: true }),
    ]);
  });

  it('隐藏房平时不在列表里', () => {
    const { wrapper } = mountPage();
    expect(wrapper.text()).toContain('可见房');
    expect(wrapper.text()).not.toContain('藏起来房');
  });

  it('长按可见行 → 底部弹层出现「不显示该聊天」；点它 → 调 hide(true)，该行消失', async () => {
    mockedHide.mockResolvedValue({ hidden: true, status: 'hidden' });
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '可见房'));

    const sheet = wrapper.find('.mx-sheet');
    expect(sheet.exists()).toBe(true);
    const action = sheet.find('[data-testid="mx-room-hide-action"]');
    expect(action.exists()).toBe(true);
    expect(action.text()).toBe('不显示该聊天');

    await action.trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 61, true);
    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 61)!.hidden).toBe(true);
    expect(wrapper.text()).not.toContain('可见房');
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  /**
   * 二部测试验收的阻塞缺陷（真实触摸管线，Chrome CDP + iOS 同样会补发 click）：
   * 长按满 500ms 弹层就挂上了（全屏蒙版盖住落点），**松手瞬间**引擎为这次触摸补发的 click 落在
   * `mx-sheet__scrim` 上 ⇒ 蒙版 `@click` 立刻 emit('close') 把弹层关掉 ⇒ 「不显示该聊天」点不到。
   *
   * 这里直接把那条事件序列抄下来（合成 TouchEvent 不会自己补 click，所以手工补一次落在蒙版上的
   * 幽灵 click），判「弹层不被关 + 动作按钮仍可点、hide 真的被调」。
   */
  it('缺陷回归：长按松手后落在蒙版上的幽灵 click 不关弹层，随后能点到「不显示该聊天」', async () => {
    mockedHide.mockResolvedValue({ hidden: true, status: 'hidden' });
    const { wrapper } = mountPage();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await rowByText(wrapper, '可见房').trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    vi.advanceTimersByTime(600);
    await nextTick();
    expect(wrapper.find('.mx-sheet').exists()).toBe(true);

    await rowByText(wrapper, '可见房').trigger('touchend');
    vi.useRealTimers();
    await flushPromises();

    // 松手瞬间补发的 click 落在全屏蒙版上 —— 弹层必须还在
    await wrapper.get('.mx-sheet__scrim').trigger('click');
    expect(wrapper.find('.mx-sheet').exists()).toBe(true);

    await wrapper.get('[data-testid="mx-room-hide-action"]').trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 61, true);
    expect(wrapper.text()).not.toContain('可见房');
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  it('幽灵点击窗过后，点蒙版照常关闭弹层（守卫不是「永久不关」）', async () => {
    const { wrapper } = mountPage();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await rowByText(wrapper, '可见房').trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    vi.advanceTimersByTime(600);
    await nextTick();
    await rowByText(wrapper, '可见房').trigger('touchend');
    // 再推 500ms > 400ms 的幽灵点击窗
    vi.advanceTimersByTime(500);
    vi.useRealTimers();
    await flushPromises();
    expect(wrapper.find('.mx-sheet').exists()).toBe(true);

    await wrapper.get('.mx-sheet__scrim').trigger('click');
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  it('占位条目（没有控制房的在职成员）长按不弹菜单', async () => {
    const { wrapper } = mountPage();

    // 小马哥 / 阿张 都没有控制房 ⇒ 列表里它们是页合成的占位条目（不是真实房间）
    const placeholderRow = rowByText(wrapper, '小马哥');
    expect(placeholderRow.text()).toContain('小马哥');

    await longPress(placeholderRow);
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  it('底部消息 tab 的未读角标不把隐藏房算进去（隐藏不清未读，但角标不该一直催）', () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 71, unread: 0 }),
      makeRoom({ room_id: 72, hidden: true, unread: 5 }),
    ]);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'mobile-rooms', component: { template: '<div />' } },
        { path: '/tasks', name: 'mobile-tasks', component: { template: '<div />' } },
        { path: '/settings', name: 'mobile-settings', component: { template: '<div />' } },
      ],
    });
    const wrapper = mount(MobileTabBar, {
      props: { active: 'rooms' },
      global: { plugins: [makeI18n(), router] },
    });

    expect(wrapper.find('.mx-tabbar__badge').exists()).toBe(false);
    // 隐藏不动未读本身：服务端下发的 unread 仍然留在 store 里
    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 72)!.unread).toBe(5);
  });

  it('搜索态：隐藏房被搜出来并带「已隐藏」；点它 → 先 hide(false) 再进房', async () => {
    mockedHide.mockResolvedValue({ hidden: false, status: 'shown' });
    const { wrapper, router } = mountPage();

    await wrapper.get('button[aria-label="搜索对话"]').trigger('click');
    await wrapper.get('.mx-topbar__input').setValue('藏起来');
    await nextTick();

    const hiddenRow = rowByText(wrapper, '藏起来房');
    expect(hiddenRow.find('[data-testid="mx-room-hidden-badge"]').exists()).toBe(true);

    await hiddenRow.trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 62, false);
    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 62)!.hidden).toBe(false);
    expect(router.currentRoute.value.name).toBe('mobile-chat');
    expect(router.currentRoute.value.params.roomId).toBe('62');
  });
});
