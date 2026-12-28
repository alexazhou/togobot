import { computed, onBeforeUnmount, ref } from 'vue';
import { useLocalStorageState } from './useLocalStorageState';

export const CONSOLE_SIDEBAR_WIDTH_STORAGE_KEY = 'console-sidebar-width';
export const EXPANDED_SIDEBAR_WIDTH = 280;
/** 隐藏头像时只减去头像槽 (36px) 与间距 (10px)，保持文字区域宽度不变。 */
export const COMPACT_SIDEBAR_WIDTH = 234;
const DRAG_SWITCH_THRESHOLD_PX = 20;
const MIDPOINT_WIDTH = (EXPANDED_SIDEBAR_WIDTH + COMPACT_SIDEBAR_WIDTH) / 2;

function normalizeWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return EXPANDED_SIDEBAR_WIDTH;
  }
  return width < MIDPOINT_WIDTH ? COMPACT_SIDEBAR_WIDTH : EXPANDED_SIDEBAR_WIDTH;
}

const sidebarWidthStorage = useLocalStorageState<number>(CONSOLE_SIDEBAR_WIDTH_STORAGE_KEY, {
  parse: (raw) => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? normalizeWidth(parsed) : null;
  },
  serialize: (val) => String(normalizeWidth(val)),
});

/**
 * Manages the ConsolePage left sidebar width with two fixed tiers:
 * - Expanded (`280px`): room avatars visible
 * - Compact (`210px`): room avatars hidden
 */
export function useSidebarWidth() {
  const initialWidth = sidebarWidthStorage.read() ?? EXPANDED_SIDEBAR_WIDTH;
  const isCompact = ref<boolean>(initialWidth < MIDPOINT_WIDTH);
  const isResizing = ref(false);

  const sidebarWidth = computed(() => (isCompact.value ? COMPACT_SIDEBAR_WIDTH : EXPANDED_SIDEBAR_WIDTH));
  const hideAvatars = computed(() => isCompact.value);

  let cleanupDrag: (() => void) | null = null;

  function setCompact(compact: boolean, persist = true): void {
    isCompact.value = compact;
    if (persist) {
      sidebarWidthStorage.write(sidebarWidth.value);
    }
  }

  function toggleCompact(): void {
    setCompact(!isCompact.value, true);
  }

  function stopDrag(): void {
    if (cleanupDrag) {
      cleanupDrag();
      cleanupDrag = null;
    }
    isResizing.value = false;
  }

  function startResize(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    stopDrag();

    const startX = event.clientX;
    const startCompact = isCompact.value;
    isResizing.value = true;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const deltaX = moveEvent.clientX - startX;
      if (!startCompact) {
        setCompact(deltaX <= -DRAG_SWITCH_THRESHOLD_PX, false);
      } else {
        setCompact(deltaX < DRAG_SWITCH_THRESHOLD_PX, false);
      }
    };

    const onPointerUp = () => {
      sidebarWidthStorage.write(sidebarWidth.value);
      stopDrag();
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp, { once: true });
    window.addEventListener('pointercancel', onPointerUp, { once: true });

    cleanupDrag = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }

  function handleSplitterKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setCompact(true, true);
    } else if (event.key === 'ArrowRight' || event.key === 'Home') {
      event.preventDefault();
      setCompact(false, true);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleCompact();
    }
  }

  onBeforeUnmount(() => {
    stopDrag();
  });

  return {
    sidebarWidth,
    isCompact,
    isResizing,
    hideAvatars,
    startResize,
    toggleCompact,
    setCompact,
    handleSplitterKeydown,
  };
}
