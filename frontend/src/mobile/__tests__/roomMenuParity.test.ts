import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type DOMWrapper } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { nextTick, ref } from 'vue';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { AgentInfo, RoomState } from '../../types';
import { clearRuntimeStore, getTeamRooms, seedTeamAgents, seedTeamRooms } from '../../realtime/runtimeStore';
import MobileRoomListPage from '../pages/MobileRoomListPage.vue';

/**
 * #642：手机端房间列表长按菜单与 PC 右键对齐。
 *
 * PC 端右键菜单（`components/console/RoomListSection.vue`）的动作集合：
 *   置顶 / 置顶调整（取消置顶 + 上移 + 下移，未置顶时没有这一组）
 *   不显示该聊天 / 重新显示
 *   删除房间（部门房 / 控制房不可删：禁用并给原因；可删时二次确认）
 * 这里钉手机端长按弹层的同一套动作、文案（复用 `room.*` i18n key）与语义：
 *   - 置顶 / 取消置顶 / 上移 / 下移 走 `useRoomPinActions`（`applyPinnedChange` 整段重编号）；
 *   - 上移 / 下移在置顶段边界禁用（点禁用项不调接口、不报错）；
 *   - 删除走 `useRoomDeleteActions`，先内联二次确认，取消回菜单；
 *   - 不可删时按钮禁用且把原因直接写出来（触屏没有 hover 提示）。
 */
vi.mock('../../api/rooms', () => ({
  setTeamRoomPinned: vi.fn(),
  moveTeamRoomPin: vi.fn(),
  setTeamRoomHidden: vi.fn(),
  deleteTeamRoom: vi.fn(),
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

import { deleteTeamRoom, moveTeamRoomPin, setTeamRoomHidden, setTeamRoomPinned } from '../../api/rooms';

const TEAM_ID = 1;
const mockedPin = vi.mocked(setTeamRoomPinned);
const mockedMove = vi.mocked(moveTeamRoomPin);
const mockedHide = vi.mocked(setTeamRoomHidden);
const mockedDelete = vi.mocked(deleteTeamRoom);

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

function sheet(wrapper: ReturnType<typeof mountPage>['wrapper']) {
  return wrapper.find('.mx-sheet');
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRuntimeStore();
  window.localStorage.clear();
  seedTeamAgents(TEAM_ID, [makeAgent(3, '小马哥'), makeAgent(4, '阿张')]);
});

describe('#642 手机端房间长按菜单：置顶 / 置顶调整', () => {
  it('未置顶房间：弹层给「置顶」，没有「置顶调整」那一组（与 PC 右键同一套文案）', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 101, i18n: { display_name: { 'zh-CN': '普通房' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '普通房'));
    const s = sheet(wrapper);
    expect(s.exists()).toBe(true);

    const pin = s.find('[data-testid="mx-room-pin-action"]');
    expect(pin.exists()).toBe(true);
    expect(pin.text()).toBe(zhCN.room.pinRoom);
    expect(pin.attributes('disabled')).toBeUndefined();
    // 未置顶 ⇒ 没有取消置顶 / 上移 / 下移，也没有「置顶调整」分组标题
    expect(s.find('[data-testid="mx-room-unpin-action"]').exists()).toBe(false);
    expect(s.find('[data-testid="mx-room-move-up"]').exists()).toBe(false);
    expect(s.find('[data-testid="mx-room-move-down"]').exists()).toBe(false);
    expect(s.text()).not.toContain(zhCN.room.pinAdjust);
    // 其余动作齐备
    expect(s.find('[data-testid="mx-room-hide-action"]').text()).toBe(zhCN.room.hideChat);
    expect(s.find('[data-testid="mx-room-delete-action"]').text()).toBe(zhCN.room.deleteRoom);
    expect(s.find('[data-testid="mx-room-delete-action"]').attributes('disabled')).toBeUndefined();
  });

  it('点「置顶」→ setTeamRoomPinned(team, room, true)，store 里 pin_order 落地，弹层关闭', async () => {
    mockedPin.mockResolvedValue({ status: 'pinned', room_id: 101, pin_order: 0 });
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 101, i18n: { display_name: { 'zh-CN': '普通房' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '普通房'));
    await wrapper.get('[data-testid="mx-room-pin-action"]').trigger('click');
    await flushPromises();

    expect(mockedPin).toHaveBeenCalledWith(TEAM_ID, 101, true);
    expect(getTeamRooms(TEAM_ID).find((room) => room.room_id === 101)!.pin_order).toBe(0);
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  it('已置顶（3 间置顶，中间那间）：出「置顶调整」+ 取消置顶 + 上移/下移都可用', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 201, pin_order: 0, i18n: { display_name: { 'zh-CN': '置顶一' } } }),
      makeRoom({ room_id: 202, pin_order: 1, i18n: { display_name: { 'zh-CN': '置顶二' } } }),
      makeRoom({ room_id: 203, pin_order: 2, i18n: { display_name: { 'zh-CN': '置顶三' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '置顶二'));
    const s = sheet(wrapper);

    expect(s.text()).toContain(zhCN.room.pinAdjust);
    expect(s.find('[data-testid="mx-room-pin-action"]').exists()).toBe(false);
    expect(s.find('[data-testid="mx-room-unpin-action"]').text()).toBe(zhCN.room.unpinRoom);
    expect(s.find('[data-testid="mx-room-move-up"]').text()).toBe(zhCN.room.movePinUp);
    expect(s.find('[data-testid="mx-room-move-down"]').text()).toBe(zhCN.room.movePinDown);
    expect(s.find('[data-testid="mx-room-move-up"]').attributes('disabled')).toBeUndefined();
    expect(s.find('[data-testid="mx-room-move-down"]').attributes('disabled')).toBeUndefined();
  });

  it('边界禁用：置顶段第一间「上移」禁用，最后一间「下移」禁用（点禁用项不调接口）', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 211, pin_order: 0, i18n: { display_name: { 'zh-CN': '置顶一' } } }),
      makeRoom({ room_id: 212, pin_order: 1, i18n: { display_name: { 'zh-CN': '置顶二' } } }),
    ]);
    const { wrapper } = mountPage();

    // 同一段假时钟里走完：长按 → 查菜单 → 幽灵窗过后点蒙版关掉 → 再长按另一行。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await rowByText(wrapper, '置顶一').trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    vi.advanceTimersByTime(600);
    await nextTick();
    await rowByText(wrapper, '置顶一').trigger('touchend');
    await nextTick();

    expect(sheet(wrapper).find('[data-testid="mx-room-move-up"]').attributes('disabled')).toBeDefined();
    expect(sheet(wrapper).find('[data-testid="mx-room-move-down"]').attributes('disabled')).toBeUndefined();
    await sheet(wrapper).find('[data-testid="mx-room-move-up"]').trigger('click');
    await nextTick();
    expect(mockedMove).not.toHaveBeenCalled();
    expect(wrapper.find('.mx-sheet').exists()).toBe(true);

    vi.advanceTimersByTime(500); // 过 400ms 幽灵点击窗
    await wrapper.get('.mx-sheet__scrim').trigger('click');
    await nextTick();
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);

    await rowByText(wrapper, '置顶二').trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    vi.advanceTimersByTime(600);
    await nextTick();
    await rowByText(wrapper, '置顶二').trigger('touchend');
    vi.useRealTimers();
    await flushPromises();

    expect(sheet(wrapper).find('[data-testid="mx-room-move-up"]').attributes('disabled')).toBeUndefined();
    expect(sheet(wrapper).find('[data-testid="mx-room-move-down"]').attributes('disabled')).toBeDefined();
    await sheet(wrapper).find('[data-testid="mx-room-move-down"]').trigger('click');
    await flushPromises();
    expect(mockedMove).not.toHaveBeenCalled();
  });

  it('点「上移」→ moveTeamRoomPin(team, room, pin_order-1)，整段置顶顺序重编号（列表顺序跟着变）', async () => {
    mockedMove.mockResolvedValue({ status: 'moved', room_id: 303, pin_order: 1 });
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 301, pin_order: 0, i18n: { display_name: { 'zh-CN': '置顶一' } } }),
      makeRoom({ room_id: 302, pin_order: 1, i18n: { display_name: { 'zh-CN': '置顶二' } } }),
      makeRoom({ room_id: 303, pin_order: 2, i18n: { display_name: { 'zh-CN': '置顶三' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '置顶三'));
    await sheet(wrapper).find('[data-testid="mx-room-move-up"]').trigger('click');
    await flushPromises();

    expect(mockedMove).toHaveBeenCalledWith(TEAM_ID, 303, 1);
    const pins = getTeamRooms(TEAM_ID);
    expect(pins.find((room) => room.room_id === 301)!.pin_order).toBe(0);
    expect(pins.find((room) => room.room_id === 303)!.pin_order).toBe(1);
    expect(pins.find((room) => room.room_id === 302)!.pin_order).toBe(2);
    // 用户可见结果：列表顺序变成 一 → 三 → 二
    const rowTexts = wrapper.findAll('[data-testid="mx-room-row"]').map((row) => row.text());
    expect(rowTexts.findIndex((text) => text.includes('置顶三')))
      .toBeLessThan(rowTexts.findIndex((text) => text.includes('置顶二')));
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  it('点「取消置顶」→ setTeamRoomPinned(team, room, false)，其余置顶项重编号保持连续', async () => {
    mockedPin.mockResolvedValue({ status: 'unpinned', room_id: 402, pin_order: null });
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 401, pin_order: 0, i18n: { display_name: { 'zh-CN': '置顶一' } } }),
      makeRoom({ room_id: 402, pin_order: 1, i18n: { display_name: { 'zh-CN': '置顶二' } } }),
      makeRoom({ room_id: 403, pin_order: 2, i18n: { display_name: { 'zh-CN': '置顶三' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '置顶二'));
    await sheet(wrapper).find('[data-testid="mx-room-unpin-action"]').trigger('click');
    await flushPromises();

    expect(mockedPin).toHaveBeenCalledWith(TEAM_ID, 402, false);
    const pins = getTeamRooms(TEAM_ID);
    expect(pins.find((room) => room.room_id === 402)!.pin_order).toBeNull();
    expect(pins.find((room) => room.room_id === 401)!.pin_order).toBe(0);
    expect(pins.find((room) => room.room_id === 403)!.pin_order).toBe(1);
  });
});

describe('#642 手机端房间长按菜单：删除房间', () => {
  it('可删房间：点「删除房间」→ 内联二次确认（带房间名）；取消回菜单不调接口', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({
        room_id: 501,
        i18n: { display_name: { 'zh-CN': '待删房' } },
        room_name: 'to-delete-room',
      }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '待删房'));
    await wrapper.get('[data-testid="mx-room-delete-action"]').trigger('click');

    const confirm = wrapper.find('[data-test="mx-room-menu-delete-confirm"]');
    expect(confirm.exists()).toBe(true);
    expect(confirm.text()).toContain('待删房');
    expect(confirm.text()).toContain('删除后将无法恢复');
    expect(mockedDelete).not.toHaveBeenCalled();

    // 取消 → 回到动作菜单，未删
    await confirm.findAll('button').find((btn) => btn.text() === '取消')!.trigger('click');
    expect(wrapper.find('[data-test="mx-room-menu-delete-confirm"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mx-room-delete-action"]').exists()).toBe(true);
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  it('确认删除 → deleteTeamRoom(team, room)，房间从 store 与列表消失，弹层关闭', async () => {
    mockedDelete.mockResolvedValue({ status: 'deleted', room_name: 'to-delete-room' });
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 502, i18n: { display_name: { 'zh-CN': '待删房' } } }),
      makeRoom({ room_id: 503, i18n: { display_name: { 'zh-CN': '留住房' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '待删房'));
    await wrapper.get('[data-testid="mx-room-delete-action"]').trigger('click');
    const confirm = wrapper.find('[data-test="mx-room-menu-delete-confirm"]');
    expect(confirm.exists()).toBe(true);
    await confirm.findAll('button').find((btn) => btn.text() === zhCN.room.deleteRoom)!.trigger('click');
    await flushPromises();

    expect(mockedDelete).toHaveBeenCalledWith(TEAM_ID, 502);
    expect(getTeamRooms(TEAM_ID).some((room) => room.room_id === 502)).toBe(false);
    expect(wrapper.text()).not.toContain('待删房');
    expect(wrapper.text()).toContain('留住房');
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);
  });

  it('控制房（私聊 + 含 Operator）：删除按钮禁用并显示「单聊房间不能删除」，点它不弹确认', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({
        room_id: 601,
        room_type: 'private',
        agents: [-1, 3],
      }),
    ]);
    const { wrapper } = mountPage();

    // 控制房的展示名统一取所属 agent 的 display_name（#623），这里是「小马哥」
    await longPress(rowByText(wrapper, '小马哥'));
    const del = wrapper.get('[data-testid="mx-room-delete-action"]');
    expect(del.attributes('disabled')).toBeDefined();
    expect(del.attributes('aria-description')).toBe(zhCN.room.deleteDisabledPrivate);
    expect(wrapper.get('[data-testid="mx-room-delete-disabled-reason"]').text()).toBe(zhCN.room.deleteDisabledPrivate);

    await del.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="mx-room-menu-delete-confirm"]').exists()).toBe(false);
    expect(mockedDelete).not.toHaveBeenCalled();
  });

  it('部门房（tags 含 DEPT）：删除按钮禁用并显示「部门房间不能删除」', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({
        room_id: 602,
        tags: ['DEPT'],
        i18n: { display_name: { 'zh-CN': '部门房' } },
      }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '部门房'));
    const del = wrapper.get('[data-testid="mx-room-delete-action"]');
    expect(del.attributes('disabled')).toBeDefined();
    expect(del.attributes('aria-description')).toBe(zhCN.room.deleteDisabledDept);
    expect(wrapper.get('[data-testid="mx-room-delete-disabled-reason"]').text()).toBe(zhCN.room.deleteDisabledDept);
    await del.trigger('click');
    await flushPromises();
    expect(mockedDelete).not.toHaveBeenCalled();
  });
});

describe('#642 手机端房间长按菜单：隐藏项文案与既有行为保持', () => {
  it('已隐藏房间（搜索态可见）长按 → 菜单项是「重新显示」；普通房是「不显示该聊天」', async () => {
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 701, i18n: { display_name: { 'zh-CN': '可见房' } } }),
      makeRoom({ room_id: 702, i18n: { display_name: { 'zh-CN': '藏起来房' } }, hidden: true }),
    ]);
    const { wrapper } = mountPage();

    await wrapper.get('button[aria-label="搜索对话"]').trigger('click');
    await wrapper.get('.mx-topbar__input').setValue('藏起来');
    await nextTick();

    // 同一段假时钟：长按隐藏房 → 看文案 → 幽灵窗过后关弹层 → 清空搜索 → 长按普通房
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await rowByText(wrapper, '藏起来房').trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    vi.advanceTimersByTime(600);
    await nextTick();
    await rowByText(wrapper, '藏起来房').trigger('touchend');
    await nextTick();
    expect(sheet(wrapper).find('[data-testid="mx-room-hide-action"]').text()).toBe(zhCN.room.showChat);

    vi.advanceTimersByTime(500);
    await wrapper.get('.mx-sheet__scrim').trigger('click');
    await nextTick();
    expect(wrapper.find('.mx-sheet').exists()).toBe(false);

    await wrapper.get('.mx-topbar__input').setValue('');
    await nextTick();
    await rowByText(wrapper, '可见房').trigger('touchstart', { touches: [{ clientX: 40, clientY: 40 }] });
    vi.advanceTimersByTime(600);
    await nextTick();
    await rowByText(wrapper, '可见房').trigger('touchend');
    vi.useRealTimers();
    await flushPromises();
    expect(sheet(wrapper).find('[data-testid="mx-room-hide-action"]').text()).toBe(zhCN.room.hideChat);
  });

  it('置顶动作与隐藏动作互不串线：点「不显示该聊天」只调 hide，不调 pin/delete', async () => {
    mockedHide.mockResolvedValue({ hidden: true });
    seedTeamRooms(TEAM_ID, [
      makeRoom({ room_id: 711, i18n: { display_name: { 'zh-CN': '待藏房' } } }),
    ]);
    const { wrapper } = mountPage();

    await longPress(rowByText(wrapper, '待藏房'));
    expect(sheet(wrapper).findAll('button').length).toBeGreaterThanOrEqual(3);
    await wrapper.get('[data-testid="mx-room-hide-action"]').trigger('click');
    await flushPromises();

    expect(mockedHide).toHaveBeenCalledWith(TEAM_ID, 711, true);
    expect(mockedPin).not.toHaveBeenCalled();
    expect(mockedMove).not.toHaveBeenCalled();
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('待藏房');
  });
});
