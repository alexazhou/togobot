import { afterEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import RoomListSection from '../RoomListSection.vue';
import i18n from '../../../i18n';
import type { RoomState } from '../../../types';

function makeRoom(overrides: Partial<RoomState> & { room_id: number }): RoomState {
  return {
    room_name: `room-${overrides.room_id}`,
    i18n: {},
    room_type: 'group',
    state: 'idle',
    need_scheduling: false,
    current_turn_agent_id: null,
    agents: [-1, 1],
    preview: '',
    unread: 0,
    pin_order: null,
    hidden: false,
    ...overrides,
  };
}

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

function mountSection(rooms: RoomState[]) {
  wrapper = mount(RoomListSection, {
    props: {
      loading: false,
      rooms,
      currentRoomId: rooms[0]?.room_id ?? null,
    },
    global: {
      plugins: [i18n],
      stubs: {
        Teleport: true,
      },
    },
  });
  return wrapper;
}

describe('RoomListSection right-click context menu', () => {
  it('opens menu on unpinned room with pin and hide actions, without move actions', async () => {
    const w = mountSection([makeRoom({ room_id: 10, room_name: 'General' })]);

    await w.find('.room-card').trigger('contextmenu', { clientX: 40, clientY: 60 });

    const menu = w.find('[data-testid="room-context-menu"]');
    expect(menu.exists()).toBe(true);
    expect(w.find('[data-testid="room-context-pin"]').text()).toContain('置顶');
    expect(w.find('[data-testid="room-context-move-up"]').exists()).toBe(false);
    expect(w.find('[data-testid="room-context-move-down"]').exists()).toBe(false);
    expect(w.find('[data-testid="room-context-hide"]').text()).toContain('不显示该聊天');

    await w.find('[data-testid="room-context-pin"]').trigger('click');
    expect(w.emitted('togglePin')).toEqual([[10, true]]);
    expect(w.find('[data-testid="room-context-menu"]').exists()).toBe(false);
  });

  it('shows pin-adjust submenu with unpin and move up/down (with boundary disabled) on pinned rooms', async () => {
    const w = mountSection([
      makeRoom({ room_id: 1, pin_order: 0 }),
      makeRoom({ room_id: 2, pin_order: 1 }),
    ]);

    const cards = w.findAll('.room-card');
    await cards[0].trigger('contextmenu', { clientX: 20, clientY: 30 });

    const trigger = w.find('[data-testid="room-context-pin-submenu-trigger"]');
    expect(trigger.exists()).toBe(true);
    expect(trigger.text()).toContain('置顶调整');
    expect(w.find('[data-testid="room-context-pin-submenu"]').exists()).toBe(false);

    await trigger.trigger('mouseenter');
    const submenu = w.find('[data-testid="room-context-pin-submenu"]');
    expect(submenu.exists()).toBe(true);
    expect(submenu.find('[data-testid="room-context-pin"]').text()).toContain('取消置顶');

    const moveUp = submenu.find('[data-testid="room-context-move-up"]');
    const moveDown = submenu.find('[data-testid="room-context-move-down"]');
    expect((moveUp.element as HTMLButtonElement).disabled).toBe(true);
    expect((moveDown.element as HTMLButtonElement).disabled).toBe(false);

    await moveDown.trigger('click');
    expect(w.emitted('movePin')).toEqual([[1, 1]]);
    expect(w.find('[data-testid="room-context-menu"]').exists()).toBe(false);

    await cards[1].trigger('contextmenu', { clientX: 20, clientY: 80 });
    await w.find('[data-testid="room-context-pin-submenu-trigger"]').trigger('click');
    expect((w.find('[data-testid="room-context-move-up"]').element as HTMLButtonElement).disabled).toBe(false);
    expect((w.find('[data-testid="room-context-move-down"]').element as HTMLButtonElement).disabled).toBe(true);

    await w.find('[data-testid="room-context-move-up"]').trigger('click');
    expect(w.emitted('movePin')).toEqual([[1, 1], [2, 0]]);
  });

  it('emits setRoomHidden with target hidden state and closes menu', async () => {
    const w = mountSection([
      makeRoom({ room_id: 5, hidden: false }),
      makeRoom({ room_id: 6, hidden: true }),
    ]);

    const cards = w.findAll('.room-card');
    await cards[0].trigger('contextmenu', { clientX: 10, clientY: 10 });
    await w.find('[data-testid="room-context-hide"]').trigger('click');
    expect(w.emitted('setRoomHidden')).toEqual([[5, true]]);

    await cards[1].trigger('contextmenu', { clientX: 10, clientY: 10 });
    expect(w.find('[data-testid="room-context-hide"]').text()).toContain('重新显示');
    await w.find('[data-testid="room-context-hide"]').trigger('click');
    expect(w.emitted('setRoomHidden')).toEqual([[5, true], [6, false]]);
  });

  it('does not open menu on placeholder rows and closes on Escape', async () => {
    const w = mountSection([
      makeRoom({ room_id: -1001, placeholder_agent_id: 1 } as Partial<RoomState> & { room_id: number }),
      makeRoom({ room_id: 20 }),
    ]);

    const cards = w.findAll('.room-card');
    await cards[0].trigger('contextmenu', { clientX: 10, clientY: 10 });
    expect(w.find('[data-testid="room-context-menu"]').exists()).toBe(false);

    await cards[1].trigger('contextmenu', { clientX: 10, clientY: 10 });
    expect(w.find('[data-testid="room-context-menu"]').exists()).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await w.vm.$nextTick();
    expect(w.find('[data-testid="room-context-menu"]').exists()).toBe(false);
  });

  it('requires confirmation before emitting deleteRoom on normal group rooms', async () => {
    const w = mountSection([makeRoom({ room_id: 30, room_name: 'Temp Group', room_type: 'group' })]);

    await w.find('.room-card').trigger('contextmenu', { clientX: 10, clientY: 10 });
    const deleteItem = w.find('[data-testid="room-context-delete"]');
    expect((deleteItem.element as HTMLButtonElement).disabled).toBe(false);

    await deleteItem.trigger('click');
    expect(w.emitted('deleteRoom')).toBeUndefined();
    expect(w.find('.confirm-dialog').exists()).toBe(true);
    expect(w.find('.confirm-message').text()).toContain('Temp Group');

    await w.find('.confirm-actions .ghost-button').trigger('click');
    expect(w.emitted('deleteRoom')).toBeUndefined();
    expect(w.find('.confirm-dialog').exists()).toBe(false);

    await w.find('.room-card').trigger('contextmenu', { clientX: 10, clientY: 10 });
    await w.find('[data-testid="room-context-delete"]').trigger('click');
    await w.find('.confirm-actions .secondary-button').trigger('click');
    expect(w.emitted('deleteRoom')).toEqual([[30]]);
    expect(w.find('.confirm-dialog').exists()).toBe(false);
  });

  it('disables deleteRoom only on control and department rooms; allows agent-to-agent rooms', async () => {
    const w = mountSection([
      makeRoom({ room_id: 31, room_type: 'private', agents: [-1, 1] }),
      makeRoom({ room_id: 32, room_type: 'group', tags: ['DEPT'], agents: [-1, 1, 2] }),
      makeRoom({ room_id: 33, room_type: 'private', agents: [1, 2] }),
    ]);

    const cards = w.findAll('.room-card');
    await cards[0].trigger('contextmenu', { clientX: 10, clientY: 10 });
    const privateDelete = w.find('[data-testid="room-context-delete"]');
    expect((privateDelete.element as HTMLButtonElement).disabled).toBe(true);
    expect(privateDelete.attributes('title')).toBeUndefined();
    await w.find('.room-context-menu__tooltip-wrap').trigger('mouseenter');
    expect(w.find('.hover-tooltip').text()).toBe('单聊房间不能删除');

    await cards[1].trigger('contextmenu', { clientX: 10, clientY: 10 });
    const deptDelete = w.find('[data-testid="room-context-delete"]');
    expect((deptDelete.element as HTMLButtonElement).disabled).toBe(true);
    expect(deptDelete.attributes('title')).toBeUndefined();
    await w.find('.room-context-menu__tooltip-wrap').trigger('mouseenter');
    expect(w.find('.hover-tooltip').text()).toBe('部门房间不能删除');
    expect(w.find('.confirm-dialog').exists()).toBe(false);

    await cards[2].trigger('contextmenu', { clientX: 10, clientY: 10 });
    const agentChatDelete = w.find('[data-testid="room-context-delete"]');
    expect((agentChatDelete.element as HTMLButtonElement).disabled).toBe(false);
  });
});
