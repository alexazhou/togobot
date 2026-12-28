import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  COMPACT_SIDEBAR_WIDTH,
  CONSOLE_SIDEBAR_WIDTH_STORAGE_KEY,
  EXPANDED_SIDEBAR_WIDTH,
  useSidebarWidth,
} from '../useSidebarWidth';

function createHarness() {
  let api!: ReturnType<typeof useSidebarWidth>;
  const Comp = defineComponent({
    setup() {
      api = useSidebarWidth();
      return () => null;
    },
  });
  const wrapper = mount(Comp);
  return { api, wrapper };
}

describe('useSidebarWidth', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults to expanded width with avatars visible and restores compact tier from storage', () => {
    const first = createHarness();
    expect(first.api.sidebarWidth.value).toBe(EXPANDED_SIDEBAR_WIDTH);
    expect(first.api.hideAvatars.value).toBe(false);
    first.wrapper.unmount();

    localStorage.setItem(CONSOLE_SIDEBAR_WIDTH_STORAGE_KEY, String(COMPACT_SIDEBAR_WIDTH));
    const second = createHarness();
    expect(second.api.sidebarWidth.value).toBe(COMPACT_SIDEBAR_WIDTH);
    expect(second.api.hideAvatars.value).toBe(true);
    second.wrapper.unmount();
  });

  it('snaps between expanded and compact tiers when dragged past threshold', () => {
    const { api, wrapper } = createHarness();

    api.startResize({
      button: 0,
      clientX: 280,
      preventDefault() {},
    } as unknown as PointerEvent);

    expect(api.isResizing.value).toBe(true);

    // Small drag (< 20px) stays expanded
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 265 }));
    expect(api.sidebarWidth.value).toBe(EXPANDED_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(false);

    // Drag left past threshold (>= 20px) snaps to compact & hides avatars
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 255 }));
    expect(api.sidebarWidth.value).toBe(COMPACT_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(true);

    window.dispatchEvent(new PointerEvent('pointerup'));
    expect(api.isResizing.value).toBe(false);
    expect(localStorage.getItem(CONSOLE_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(String(COMPACT_SIDEBAR_WIDTH));

    // Dragging right past threshold (>= 20px) snaps back to expanded & shows avatars
    api.startResize({
      button: 0,
      clientX: COMPACT_SIDEBAR_WIDTH,
      preventDefault() {},
    } as unknown as PointerEvent);
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: COMPACT_SIDEBAR_WIDTH + 25 }));
    expect(api.sidebarWidth.value).toBe(EXPANDED_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(false);
    window.dispatchEvent(new PointerEvent('pointerup'));

    wrapper.unmount();
  });

  it('supports double-click toggle and keyboard arrows / Enter', () => {
    const { api, wrapper } = createHarness();

    api.toggleCompact();
    expect(api.sidebarWidth.value).toBe(COMPACT_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(true);

    api.handleSplitterKeydown({ key: 'ArrowRight', preventDefault() {} } as unknown as KeyboardEvent);
    expect(api.sidebarWidth.value).toBe(EXPANDED_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(false);

    api.handleSplitterKeydown({ key: 'ArrowLeft', preventDefault() {} } as unknown as KeyboardEvent);
    expect(api.sidebarWidth.value).toBe(COMPACT_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(true);

    api.handleSplitterKeydown({ key: 'Enter', preventDefault() {} } as unknown as KeyboardEvent);
    expect(api.sidebarWidth.value).toBe(EXPANDED_SIDEBAR_WIDTH);
    expect(api.hideAvatars.value).toBe(false);

    wrapper.unmount();
  });
});
