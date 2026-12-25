<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import pinIconSvg from '../../assets/icons/pin.svg?raw';
import pinSlashSvg from '../../assets/icons/pin-slash.svg?raw';
import { getAgentAvatarUrl } from '../../avatar';
import { useResizeObserver } from '../../composables/useResizeObserver';
import { isHumanParticipatingRoom } from '../../composables/useRoomListFilter';
import { isPinnedRoom, placeholderAgentIdOf } from '../../realtime/roomOrdering';
import type { AgentInfo, RoomState } from '../../types';
import { displayName, formatRoomListTime } from '../../utils';
import { cleanRoomPreview, roomDisplayName } from '../../utils/roomDisplay';
import ConfirmDialog from '../ui/ConfirmDialog.vue';
import HoverTooltip from '../ui/HoverTooltip.vue';
import RoomAvatarCollage from '../ui/RoomAvatarCollage.vue';

const props = defineProps<{
  loading: boolean;
  rooms: RoomState[];
  agents?: Array<AgentInfo & { isDepartmentLeader?: boolean; isMainBot?: boolean }>;
  currentRoomId: number | null;
  createDisabled?: boolean;
  embedded?: boolean;
  emptyText?: string;
  /**
   * #568：正在懒创建控制房的那名成员（占位条目的 agent id）。
   * 该行进入加载态并拦住连点；`null` = 当前没有创建中的成员。
   */
  pendingAgentId?: number | null;
}>();

const emit = defineEmits<{
  selectRoom: [roomId: number];
  createRoom: [];
  selectAgent: [agentId: number];
  /** #465：置顶 / 取消置顶。由容器组件负责调接口并回写 store。 */
  togglePin: [roomId: number, pinned: boolean];
  /** #472：置顶段内移动。`toIndex` 是置顶段内的目标位置（0-based）。 */
  movePin: [roomId: number, toIndex: number];
  /**
   * #568：点了「成员占位条目」（没有控制房的在职成员）。
   * 由容器组件去懒创建控制房并选中 —— 本组件不碰接口。
   */
  selectPlaceholder: [agentId: number];
  /**
   * #634：「不显示该聊天 / 重新显示」。`hidden` 是目标态（true=隐藏，false=重新显示）。
   * 与置顶一样，接口调用与本地回写由容器组件负责 —— 本组件不碰接口。
   */
  setRoomHidden: [roomId: number, hidden: boolean];
  deleteRoom: [roomId: number];
}>();

const { t } = useI18n();

/**
 * #472：置顶段内的移动箭头。
 *
 * `pin_order` 是后端保证的 0..n-1 密集整数，所以它同时就是「段内第几位」：
 * 上移 = 序号 - 1、下移 = 序号 + 1，边界由服务端钳位（这里只做按钮禁用，不自己算顺序）。
 * 之所以还要 `pinnedCount`：最后一间房的「下移」没有意义，禁用比「点了没反应」清楚。
 */
const pinnedCount = computed(() => props.rooms.filter(isPinnedRoom).length);

function isPinned(room: RoomState): boolean {
  return isPinnedRoom(room);
}

/**
 * #568：占位条目（没有控制房的在职成员合成的行）。它没有真实 room_id，
 * 点击要走「懒创建控制房」而不是直接 selectRoom；也不能置顶/移动置顶。
 */
function isPlaceholder(room: RoomState): boolean {
  return placeholderAgentIdOf(room) !== null;
}

function isPendingPlaceholder(room: RoomState): boolean {
  const agentId = placeholderAgentIdOf(room);
  return agentId !== null && agentId === (props.pendingAgentId ?? null);
}

function handleCardClick(room: RoomState): void {
  const placeholderAgentId = placeholderAgentIdOf(room);
  if (placeholderAgentId !== null) {
    if (!isPendingPlaceholder(room)) {
      emit('selectPlaceholder', placeholderAgentId);
    }
    return;
  }
  emit('selectRoom', room.room_id);
}

function canMoveUp(room: RoomState): boolean {
  return isPinned(room) && (room.pin_order ?? 0) > 0;
}

function canMoveDown(room: RoomState): boolean {
  return isPinned(room) && (room.pin_order ?? 0) < pinnedCount.value - 1;
}
const scrollEl = ref<HTMLElement | null>(null);
const isScrolling = ref(false);
const isThumbHovered = ref(false);
const isDraggingThumb = ref(false);
const thumbHeightPct = ref(100);
const thumbTopPct = ref(0);
let scrollHideTimer: ReturnType<typeof setTimeout> | null = null;

function updateThumbMetrics(): void {
  const el = scrollEl.value;
  if (!el) {
    thumbHeightPct.value = 100;
    thumbTopPct.value = 0;
    return;
  }
  const { clientHeight, scrollHeight, scrollTop } = el;
  if (clientHeight <= 0 || scrollHeight <= clientHeight + 1) {
    thumbHeightPct.value = 100;
    thumbTopPct.value = 0;
    return;
  }
  const nextHeightPct = Math.max(12, Math.min(95, (clientHeight / scrollHeight) * 100));
  const maxScroll = scrollHeight - clientHeight;
  const progress = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
  thumbHeightPct.value = nextHeightPct;
  thumbTopPct.value = progress * (100 - nextHeightPct);
}

function scheduleScrollbarHide(): void {
  isScrolling.value = true;
  if (scrollHideTimer !== null) {
    clearTimeout(scrollHideTimer);
  }
  scrollHideTimer = setTimeout(() => {
    isScrolling.value = false;
    scrollHideTimer = null;
  }, 3000);
}

function handleListScroll(): void {
  updateThumbMetrics();
  scheduleScrollbarHide();
  closeContextMenu();
}

function startThumbDrag(event: PointerEvent): void {
  const el = scrollEl.value;
  if (!el || thumbHeightPct.value >= 100) {
    return;
  }
  event.preventDefault();
  isDraggingThumb.value = true;
  scheduleScrollbarHide();

  const startY = event.clientY;
  const startScrollTop = el.scrollTop;
  const trackHeight = Math.max(1, el.clientHeight - 4);
  const maxThumbTravel = Math.max(1, trackHeight * ((100 - thumbHeightPct.value) / 100));
  const maxScrollTop = Math.max(1, el.scrollHeight - el.clientHeight);

  const onMove = (moveEvent: PointerEvent) => {
    const deltaY = moveEvent.clientY - startY;
    el.scrollTop = startScrollTop + (deltaY / maxThumbTravel) * maxScrollTop;
    updateThumbMetrics();
    scheduleScrollbarHide();
  };

  const onUp = () => {
    isDraggingThumb.value = false;
    scheduleScrollbarHide();
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp, { once: true });
}

useResizeObserver(scrollEl, () => {
  updateThumbMetrics();
});

watch(
  () => [props.rooms.length, props.loading],
  () => {
    nextTick(() => updateThumbMetrics());
  },
);

onBeforeUnmount(() => {
  if (scrollHideTimer !== null) {
    clearTimeout(scrollHideTimer);
    scrollHideTimer = null;
  }
  detachContextMenuListeners();
});

const agentById = computed(() => {
  const map = new Map<number, AgentInfo>();
  for (const agent of props.agents ?? []) {
    if (typeof agent.id === 'number') {
      map.set(agent.id, agent);
    }
  }
  return map;
});

function isDeptRoom(room: RoomState): boolean {
  return Array.isArray(room.tags) && room.tags.includes('DEPT');
}

function roomMemberAgents(room: RoomState): AgentInfo[] {
  const list: AgentInfo[] = [];
  for (const id of room.agents) {
    if (id <= 0) {
      continue;
    }
    const agent = agentById.value.get(id);
    if (agent) {
      list.push(agent);
    }
  }
  return list;
}

function privateRoomAgent(room: RoomState): AgentInfo | null {
  if (room.room_type !== 'private') {
    return null;
  }
  const members = roomMemberAgents(room);
  return members.length === 1 ? members[0] : null;
}

function privateRoomRoleBadge(room: RoomState): { kind: 'main-bot' | 'leader'; label: string } | null {
  const agent = privateRoomAgent(room) as (AgentInfo & { isDepartmentLeader?: boolean; isMainBot?: boolean }) | null;
  if (!agent) {
    return null;
  }
  if (agent.isMainBot) {
    return { kind: 'main-bot', label: t('agent.mainBot') };
  }
  if (agent.isDepartmentLeader) {
    return { kind: 'leader', label: t('agent.deptMainBot') };
  }
  return null;
}

function groupRoomAvatars(room: RoomState): AgentInfo[] {
  return roomMemberAgents(room).slice(0, 4);
}

function showMemberCount(room: RoomState): boolean {
  return room.room_type === 'group' || roomMemberAgents(room).length > 1;
}

function roomPreviewText(room: RoomState): string {
  if (!room.preview) {
    return '';
  }
  return cleanRoomPreview(
    room.preview,
    { empty: '', symbolOnly: '' },
    { keepSender: !privateRoomAgent(room) },
  );
}

function handlePrivateAvatarClick(agent: AgentInfo): void {
  if (typeof agent.id === 'number') {
    emit('selectAgent', agent.id);
  }
}

/**
 * 切换置顶。卡片本身是 `<button>`，内部不能再嵌 `<button>`，
 * 所以用 `role="button"` 的 span（与可点击头像 `.avatar-lift` 同一套做法），
 * 并 `@click.stop` 阻止冒泡到卡片的「选中房间」。
 */
function handleTogglePin(room: RoomState): void {
  emit('togglePin', room.room_id, !isPinned(room));
}

/**
 * #634：行内「不显示该聊天」入口的动作文案 —— 已隐藏的房间（只在搜索态可见）改成「重新显示」。
 * 图标同源：未隐藏画「眼睛 + 斜线」，已隐藏画「眼睛」（对应「不显示 / 重新显示」两个方向）。
 */
function hideActionLabel(room: RoomState): string {
  return room.hidden ? t('room.showChat') : t('room.hideChat');
}

function handleToggleHidden(room: RoomState): void {
  emit('setRoomHidden', room.room_id, !room.hidden);
}

/** #472：上移 / 下移一格。目标位置交给容器组件调接口，这里只算 `pin_order ± 1`。 */
function handleMovePin(room: RoomState, delta: number): void {
  if (!isPinned(room)) {
    return;
  }
  const current = room.pin_order ?? 0;
  const target = current + delta;
  if (target < 0 || target > pinnedCount.value - 1) {
    return;
  }
  emit('movePin', room.room_id, target);
}

const contextMenuState = ref<{ roomId: number; x: number; y: number } | null>(null);
const contextMenuEl = ref<HTMLElement | null>(null);
const pinSubmenuOpen = ref(false);
const pinSubmenuSide = ref<'right' | 'left'>('right');

const contextMenuRoom = computed(() => {
  const id = contextMenuState.value?.roomId;
  if (id == null) {
    return null;
  }
  return props.rooms.find((room) => room.room_id === id && !isPlaceholder(room)) ?? null;
});

function clampContextMenuPosition(): void {
  const state = contextMenuState.value;
  const el = contextMenuEl.value;
  if (!state || !el) {
    return;
  }
  const rect = el.getBoundingClientRect();
  const margin = 8;
  const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
  const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);
  const nextX = Math.min(Math.max(margin, state.x), maxLeft);
  const nextY = Math.min(Math.max(margin, state.y), maxTop);
  if (nextX !== state.x || nextY !== state.y) {
    contextMenuState.value = { ...state, x: nextX, y: nextY };
  }
}

function handleWindowPointerDown(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (target && contextMenuEl.value?.contains(target)) {
    return;
  }
  closeContextMenu();
}

function handleWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    closeContextMenu();
  }
}

function attachContextMenuListeners(): void {
  window.addEventListener('pointerdown', handleWindowPointerDown, true);
  window.addEventListener('keydown', handleWindowKeydown);
  window.addEventListener('resize', closeContextMenu);
  window.addEventListener('blur', closeContextMenu);
}

function detachContextMenuListeners(): void {
  window.removeEventListener('pointerdown', handleWindowPointerDown, true);
  window.removeEventListener('keydown', handleWindowKeydown);
  window.removeEventListener('resize', closeContextMenu);
  window.removeEventListener('blur', closeContextMenu);
}

function closeContextMenu(): void {
  if (!contextMenuState.value) {
    return;
  }
  contextMenuState.value = null;
  pinSubmenuOpen.value = false;
  detachContextMenuListeners();
}

function handleRoomContextMenu(event: MouseEvent, room: RoomState): void {
  if (isPlaceholder(room)) {
    return;
  }
  const wasOpen = contextMenuState.value !== null;
  pinSubmenuOpen.value = false;
  contextMenuState.value = {
    roomId: room.room_id,
    x: event.clientX,
    y: event.clientY,
  };
  if (!wasOpen) {
    attachContextMenuListeners();
  }
  nextTick(() => clampContextMenuPosition());
}

function openPinSubmenu(): void {
  const rect = contextMenuEl.value?.getBoundingClientRect();
  if (rect && rect.right + 156 > window.innerWidth - 8) {
    pinSubmenuSide.value = 'left';
  } else {
    pinSubmenuSide.value = 'right';
  }
  pinSubmenuOpen.value = true;
}

function runContextPinToggle(): void {
  const room = contextMenuRoom.value;
  closeContextMenu();
  if (room) {
    handleTogglePin(room);
  }
}

function runContextMovePin(delta: number): void {
  const room = contextMenuRoom.value;
  closeContextMenu();
  if (room) {
    handleMovePin(room, delta);
  }
}

function runContextHideToggle(): void {
  const room = contextMenuRoom.value;
  closeContextMenu();
  if (room) {
    handleToggleHidden(room);
  }
}

const pendingDeleteRoom = ref<RoomState | null>(null);

function isControlRoom(room: RoomState): boolean {
  return room.room_type === 'private' && isHumanParticipatingRoom(room);
}

function canDeleteRoom(room: RoomState): boolean {
  return !isPlaceholder(room) && !isDeptRoom(room) && !isControlRoom(room);
}

function deleteDisabledReason(room: RoomState): string {
  if (isDeptRoom(room)) {
    return t('room.deleteDisabledDept');
  }
  if (isControlRoom(room)) {
    return t('room.deleteDisabledPrivate');
  }
  return '';
}

function runContextDeleteRoom(): void {
  const room = contextMenuRoom.value;
  closeContextMenu();
  if (room && canDeleteRoom(room)) {
    pendingDeleteRoom.value = room;
  }
}

function confirmDeleteRoom(): void {
  const room = pendingDeleteRoom.value;
  pendingDeleteRoom.value = null;
  if (room) {
    emit('deleteRoom', room.room_id);
  }
}

function closeDeleteConfirm(): void {
  pendingDeleteRoom.value = null;
}
</script>

<template>
  <section :class="embedded ? 'embedded-section' : 'sidebar-card panel'">
    <div v-if="!embedded" class="block-head">
      <h2>{{ t('room.chatRooms') }}</h2>
      <div class="room-list-head-actions">
        <span>{{ loading ? 0 : rooms.length }}</span>
        <button
          type="button"
          class="room-add-button"
          :disabled="createDisabled"
          :aria-label="t('room.newRoom')"
          @click="emit('createRoom')"
        >
          +
        </button>
      </div>
    </div>

    <div class="room-list-shell">
      <div
        ref="scrollEl"
        class="room-list-scroll"
        @scroll.passive="handleListScroll"
        @wheel.passive="handleListScroll"
      >
        <div v-if="loading" class="placeholder">{{ t('room.syncing') }}</div>

        <template v-else-if="rooms.length > 0">
          <button
            v-for="room in rooms"
            :key="room.room_id"
            class="room-card"
            :class="{ selected: room.room_id === currentRoomId, 'is-pending': isPendingPlaceholder(room) }"
            type="button"
            :aria-busy="isPendingPlaceholder(room) ? 'true' : undefined"
            :data-testid="isPlaceholder(room) ? 'member-placeholder-row' : undefined"
            @click="handleCardClick(room)"
            @contextmenu.prevent="handleRoomContextMenu($event, room)"
          >
            <div class="room-row">
              <div class="room-avatar-slot">
                <span
                  v-if="privateRoomAgent(room)"
                  class="room-avatar-wrap avatar-lift"
                  role="button"
                  tabindex="0"
                  :title="t('common.viewAgentStatus', { name: displayName(privateRoomAgent(room)!) })"
                  :aria-label="t('common.viewAgentStatus', { name: displayName(privateRoomAgent(room)!) })"
                  data-testid="room-agent-avatar"
                  @click.stop="handlePrivateAvatarClick(privateRoomAgent(room)!)"
                  @keydown.enter.stop.prevent="handlePrivateAvatarClick(privateRoomAgent(room)!)"
                >
                  <img
                    class="room-avatar-single"
                    :src="getAgentAvatarUrl(privateRoomAgent(room)!.name)"
                    :alt="displayName(privateRoomAgent(room)!)"
                  />
                </span>

                <RoomAvatarCollage
                  v-else-if="groupRoomAvatars(room).length > 0"
                  :members="groupRoomAvatars(room)"
                />

                <span
                  v-else
                  class="room-avatar-wrap room-avatar-fallback"
                  :class="room.room_type === 'private' ? 'fallback-private' : 'fallback-group'"
                >
                  <svg v-if="room.room_type === 'group'" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5s-3 1.34-3 3 1.34 3 3 3Zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3Zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13Zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5Z"
                    />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4Zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4Z"
                    />
                  </svg>
                </span>
              </div>

              <div class="room-content">
                <div class="room-head">
                  <div class="room-title">
                    <strong>{{ roomDisplayName(room, agents) }}</strong>
                    <span
                      v-if="privateRoomRoleBadge(room)"
                      class="room-tag-role"
                      :class="`room-tag-${privateRoomRoleBadge(room)!.kind}`"
                      :aria-label="privateRoomRoleBadge(room)!.label"
                      data-testid="room-role-badge"
                    >
                      <svg
                        class="room-tag-role__icon"
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                      >
                        <defs>
                          <linearGradient
                            :id="`room-star-grad-${room.room_id}`"
                            x1="0%"
                            y1="0%"
                            x2="100%"
                            y2="100%"
                          >
                            <template v-if="privateRoomRoleBadge(room)!.kind === 'main-bot'">
                              <stop offset="0%" stop-color="#fbbf24" />
                              <stop offset="100%" stop-color="#d97706" />
                            </template>
                            <template v-else>
                              <stop offset="0%" stop-color="#94a3b8" />
                              <stop offset="100%" stop-color="#64748b" />
                            </template>
                          </linearGradient>
                        </defs>
                        <path
                          d="M12 2.4l2.8 5.7 6.3.9-4.5 4.4 1.1 6.3L12 16.7l-5.7 3 1.1-6.3L2.9 9l6.3-.9L12 2.4Z"
                          :fill="`url(#room-star-grad-${room.room_id})`"
                        />
                        <!-- 右上角小星芒高光点，不遮挡星体本身 -->
                        <circle cx="17.8" cy="5.2" r="1.15" fill="#ffffff" opacity="0.85" />
                      </svg>
                      <span class="room-tag-role__tip">{{ privateRoomRoleBadge(room)!.label }}</span>
                    </span>
                    <!-- #475：置顶入口与标记合并成一个 cluster，紧跟在房间名后面 —— 图钉是这个名字
                         的状态标记，放在行尾（时间戳旁边）会被读成另一条信息。状态圆点排在图钉之后：
                         图钉答「这个名字被钉住了吗」，圆点答「这个房间现在跑得怎么样」，先身份后状态。
                         原来的结构是「`room-pin-mark`（带框图钉）+ 常驻 ↑↓ + `room-pin-toggle`（第二个图钉）」，
                         一行里出现两枚图钉、四个置顶元素。现在：
                         - 未置顶：只有一个「置顶」入口（hover/聚焦出现，行为与 #465 一致）；
                         - 已置顶：只有一枚无边框图钉，hover/聚焦到它才展开
                           「取消置顶 / 上移 / 下移」三个同风格操作，移开恢复单图标。 -->
                    <span
                      v-if="!isPlaceholder(room) && !isPinned(room)"
                      class="room-pin-toggle"
                      role="button"
                      tabindex="0"
                      :title="t('room.pinRoom')"
                      :aria-label="t('room.pinRoom')"
                      aria-pressed="false"
                      data-testid="room-pin-toggle"
                      @click.stop="handleTogglePin(room)"
                      @keydown.enter.stop.prevent="handleTogglePin(room)"
                      @keydown.space.stop.prevent="handleTogglePin(room)"
                    >
                      <!-- #555：图标来自 `src/assets/icons/pin.svg`（`?raw` 导入 + v-html），
                           同一图形在全组件只保留一份定义；这里不再内联 path。 -->
                      <span class="room-pin-glyph room-pin-glyph--pin" aria-hidden="true" v-html="pinIconSvg"></span>
                    </span>
                    <div
                      v-else-if="!isPlaceholder(room)"
                      class="room-pin-cluster"
                      role="group"
                      tabindex="0"
                      :aria-label="t('room.pinned')"
                      data-testid="room-pin-cluster"
                    >
                      <!-- 收起态：唯一的一枚图钉。无边框/底色，视觉重量与状态圆点、时间戳相当。 -->
                      <span
                        class="room-pin-mark"
                        :title="t('room.pinned')"
                        :aria-label="t('room.pinned')"
                        data-testid="room-pin-mark"
                      >
                        <span class="room-pin-glyph room-pin-glyph--pin" aria-hidden="true" v-html="pinIconSvg"></span>
                      </span>
                      <!-- 展开态：取消置顶 / 上移 / 下移。三者同一套尺寸与色板，不再「灰箭头 + 金图钉」混搭。
                           顺序：取消置顶放最左 —— 它就是收起态那枚图钉换个样子，展开时原地变成可点的「拔钉」，
                           视线不用横跳；上移 / 下移 是调顺序，排在后面。 -->
                      <span class="room-pin-actions" data-testid="room-pin-actions">
                        <span
                          class="room-pin-action"
                          role="button"
                          tabindex="0"
                          :title="t('room.unpinRoom')"
                          :aria-label="t('room.unpinRoom')"
                          data-testid="room-pin-unpin"
                          @click.stop="handleTogglePin(room)"
                          @keydown.enter.stop.prevent="handleTogglePin(room)"
                          @keydown.space.stop.prevent="handleTogglePin(room)"
                        >
                          <!-- #555：图钉 + 斜线两颗图标叠在同一坐标系里（两层同尺寸、同 viewBox），
                               等价于原来「一个 svg 里两条 path」，但图钉 path 全组件只有一份。 -->
                          <span class="room-pin-glyph room-pin-glyph--stack" aria-hidden="true">
                            <span class="room-pin-glyph__layer" v-html="pinIconSvg"></span>
                            <span class="room-pin-glyph__layer" v-html="pinSlashSvg"></span>
                          </span>
                        </span>
                        <span
                          class="room-pin-action"
                          :class="{ 'is-disabled': !canMoveUp(room) }"
                          role="button"
                          :tabindex="canMoveUp(room) ? 0 : -1"
                          :aria-disabled="canMoveUp(room) ? 'false' : 'true'"
                          :title="t('room.movePinUp')"
                          :aria-label="t('room.movePinUp')"
                          data-testid="room-pin-move-up"
                          @click.stop="canMoveUp(room) && handleMovePin(room, -1)"
                          @keydown.enter.stop.prevent="canMoveUp(room) && handleMovePin(room, -1)"
                          @keydown.space.stop.prevent="canMoveUp(room) && handleMovePin(room, -1)"
                        >
                          <svg class="room-pin-arrow" viewBox="0 0 24 24" aria-hidden="true">
                            <path fill="currentColor" d="M12 4l7 8.5h-4.4V20H9.4v-7.5H5L12 4Z" />
                          </svg>
                        </span>
                        <span
                          class="room-pin-action"
                          :class="{ 'is-disabled': !canMoveDown(room) }"
                          role="button"
                          :tabindex="canMoveDown(room) ? 0 : -1"
                          :aria-disabled="canMoveDown(room) ? 'false' : 'true'"
                          :title="t('room.movePinDown')"
                          :aria-label="t('room.movePinDown')"
                          data-testid="room-pin-move-down"
                          @click.stop="canMoveDown(room) && handleMovePin(room, 1)"
                          @keydown.enter.stop.prevent="canMoveDown(room) && handleMovePin(room, 1)"
                          @keydown.space.stop.prevent="canMoveDown(room) && handleMovePin(room, 1)"
                        >
                          <svg class="room-pin-arrow" viewBox="0 0 24 24" aria-hidden="true">
                            <path fill="currentColor" d="M12 20l-7-8.5h4.4V4h5.2v7.5H19L12 20Z" />
                          </svg>
                        </span>
                      </span>
                    </div>
                    <span
                      v-if="privateRoomAgent(room) && (privateRoomAgent(room)!.status === 'active' || privateRoomAgent(room)!.status === 'failed')"
                      class="room-avatar-status"
                      :class="`status-${privateRoomAgent(room)!.status}`"
                    ></span>
                    <span v-if="isDeptRoom(room)" class="room-tag room-tag-dept">
                      <span class="room-tag-dept__label">{{ t('room.deptGroup') }}</span>
                    </span>
                    <!-- #634：已隐藏标记 —— 平时隐藏房根本不在列表里，只有搜索态（放开 hidden）才看得到，
                         所以这枚标签只在搜索命中时出现，用来回答「这间房为什么一直没在列表里」。 -->
                    <span
                      v-if="room.hidden"
                      class="room-tag room-tag-hidden"
                      data-testid="room-hidden-badge"
                    >
                      <span class="room-tag-hidden__label">{{ t('room.hiddenChat') }}</span>
                    </span>
                  </div>
                  <div v-if="formatRoomListTime(room.last_message_time) || room.unread > 0" class="room-head-right">
                    <span v-if="formatRoomListTime(room.last_message_time)" class="room-time">
                      {{ formatRoomListTime(room.last_message_time) }}
                    </span>
                    <span v-if="room.unread > 0" class="room-unread-badge">
                      {{ room.unread > 99 ? '99+' : room.unread }}
                    </span>
                  </div>
                </div>
                <div class="room-subline">
                  <p class="room-preview">{{ roomPreviewText(room) }}</p>
                  <span v-if="showMemberCount(room)" class="room-meta">
                    {{ t('room.membersCount', { count: room.agents.length }) }}
                  </span>
                </div>
              </div>
            </div>
          </button>
        </template>

        <div v-else class="placeholder">{{ emptyText || t('room.noRooms') }}</div>
      </div>

      <div
        v-show="thumbHeightPct < 100"
        class="room-scrollbar"
        :class="{ visible: isScrolling || isThumbHovered || isDraggingThumb }"
        @mouseenter="isThumbHovered = true"
        @mouseleave="isThumbHovered = false; scheduleScrollbarHide()"
      >
        <div
          class="room-scrollbar-thumb"
          :class="{ dragging: isDraggingThumb }"
          :style="{ height: `${thumbHeightPct}%`, top: `${thumbTopPct}%` }"
          @pointerdown="startThumbDrag"
        ></div>
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="contextMenuRoom && contextMenuState"
        ref="contextMenuEl"
        class="room-context-menu"
        role="menu"
        data-testid="room-context-menu"
        :style="{ left: `${contextMenuState.x}px`, top: `${contextMenuState.y}px` }"
        @contextmenu.prevent
      >
        <button
          v-if="!isPinned(contextMenuRoom)"
          type="button"
          class="room-context-menu__item"
          role="menuitem"
          data-testid="room-context-pin"
          @mouseenter="pinSubmenuOpen = false"
          @click="runContextPinToggle"
        >
          <span
            class="room-context-menu__icon room-pin-glyph"
            aria-hidden="true"
            v-html="pinIconSvg"
          ></span>
          <span>{{ t('room.pinRoom') }}</span>
        </button>

        <div
          v-else
          class="room-context-menu__submenu-wrap"
          @mouseenter="openPinSubmenu"
          @mouseleave="pinSubmenuOpen = false"
        >
          <button
            type="button"
            class="room-context-menu__item room-context-menu__item--has-sub"
            role="menuitem"
            aria-haspopup="menu"
            :aria-expanded="pinSubmenuOpen ? 'true' : 'false'"
            data-testid="room-context-pin-submenu-trigger"
            @mouseenter="openPinSubmenu"
            @click.stop="pinSubmenuOpen ? (pinSubmenuOpen = false) : openPinSubmenu()"
          >
            <span
              class="room-context-menu__icon room-pin-glyph"
              aria-hidden="true"
              v-html="pinIconSvg"
            ></span>
            <span class="room-context-menu__label">{{ t('room.pinAdjust') }}</span>
            <svg class="room-context-menu__chevron" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="currentColor" d="M9.3 6.3a1 1 0 0 1 1.4 0l5 5a1 1 0 0 1 0 1.4l-5 5a1 1 0 1 1-1.4-1.4L13.6 12 9.3 7.7a1 1 0 0 1 0-1.4Z" />
            </svg>
          </button>

          <div
            v-if="pinSubmenuOpen"
            class="room-context-menu room-context-menu--sub"
            :class="`is-${pinSubmenuSide}`"
            role="menu"
            data-testid="room-context-pin-submenu"
          >
            <button
              type="button"
              class="room-context-menu__item"
              role="menuitem"
              data-testid="room-context-pin"
              @click="runContextPinToggle"
            >
              <span
                class="room-context-menu__icon room-pin-glyph room-pin-glyph--stack"
                aria-hidden="true"
              >
                <span class="room-pin-glyph__layer" v-html="pinIconSvg"></span>
                <span class="room-pin-glyph__layer" v-html="pinSlashSvg"></span>
              </span>
              <span>{{ t('room.unpinRoom') }}</span>
            </button>
            <button
              type="button"
              class="room-context-menu__item"
              role="menuitem"
              :disabled="!canMoveUp(contextMenuRoom)"
              data-testid="room-context-move-up"
              @click="runContextMovePin(-1)"
            >
              <svg class="room-context-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M12 4l7 8.5h-4.4V20H9.4v-7.5H5L12 4Z" />
              </svg>
              <span>{{ t('room.movePinUp') }}</span>
            </button>
            <button
              type="button"
              class="room-context-menu__item"
              role="menuitem"
              :disabled="!canMoveDown(contextMenuRoom)"
              data-testid="room-context-move-down"
              @click="runContextMovePin(1)"
            >
              <svg class="room-context-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M12 20l-7-8.5h4.4V4h5.2v7.5H19L12 20Z" />
              </svg>
              <span>{{ t('room.movePinDown') }}</span>
            </button>
          </div>
        </div>

        <div class="room-context-menu__divider" role="separator"></div>

        <button
          type="button"
          class="room-context-menu__item"
          role="menuitem"
          data-testid="room-context-hide"
          @mouseenter="pinSubmenuOpen = false"
          @click="runContextHideToggle"
        >
          <svg class="room-context-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
            <path
              fill="currentColor"
              d="M12 5C7 5 3 8.5 2 12c1 3.5 5 7 10 7s9-3.5 10-7c-1-3.5-5-7-10-7Zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm0-6a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"
            />
            <path
              v-if="!contextMenuRoom.hidden"
              fill="currentColor"
              d="M4.2 3 3 4.2l16.8 16.8 1.2-1.2L4.2 3Z"
            />
          </svg>
          <span>{{ hideActionLabel(contextMenuRoom) }}</span>
        </button>

        <HoverTooltip
          v-if="!canDeleteRoom(contextMenuRoom)"
          class="room-context-menu__tooltip-wrap"
          :text="deleteDisabledReason(contextMenuRoom)"
          position="bottom"
        >
          <button
            type="button"
            class="room-context-menu__item room-context-menu__item--danger"
            role="menuitem"
            disabled
            :aria-description="deleteDisabledReason(contextMenuRoom)"
            data-testid="room-context-delete"
            @mouseenter="pinSubmenuOpen = false"
          >
            <svg class="room-context-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="currentColor"
                d="M9 3h6l1 2h4v2H4V5h4l1-2Zm1 6h2v9h-2V9Zm4 0h2v9h-2V9ZM6 9h12l-1 11a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L6 9Z"
              />
            </svg>
            <span>{{ t('room.deleteRoom') }}</span>
          </button>
        </HoverTooltip>

        <button
          v-else
          type="button"
          class="room-context-menu__item room-context-menu__item--danger"
          role="menuitem"
          data-testid="room-context-delete"
          @mouseenter="pinSubmenuOpen = false"
          @click="runContextDeleteRoom"
        >
          <svg class="room-context-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
            <path
              fill="currentColor"
              d="M9 3h6l1 2h4v2H4V5h4l1-2Zm1 6h2v9h-2V9Zm4 0h2v9h-2V9ZM6 9h12l-1 11a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L6 9Z"
            />
          </svg>
          <span>{{ t('room.deleteRoom') }}</span>
        </button>
      </div>
    </Teleport>

    <ConfirmDialog
      :open="pendingDeleteRoom !== null"
      :title="t('room.deleteRoomTitle')"
      :message="pendingDeleteRoom ? t('room.deleteRoomConfirm', { name: roomDisplayName(pendingDeleteRoom) }) : ''"
      :confirm-label="t('room.deleteRoom')"
      danger
      @close="closeDeleteConfirm"
      @confirm="confirmDeleteRoom"
    />
  </section>
</template>

<style scoped>
.sidebar-card.panel {
  box-shadow: inset 0 0 0 1px var(--panel-border-soft);
}

.embedded-section {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.room-list-shell {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  overflow: hidden;
}

.room-list-scroll {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  padding: 0 10px 0 2px;
  scrollbar-width: none;
}

.room-list-scroll::-webkit-scrollbar {
  display: none;
}

.room-scrollbar {
  position: absolute;
  top: 2px;
  bottom: 2px;
  right: 1px;
  width: 6px;
  opacity: 0;
  transition: opacity 0.25s ease;
  pointer-events: none;
  z-index: 2;
}

.room-scrollbar.visible {
  opacity: 1;
  pointer-events: auto;
}

.room-scrollbar-thumb {
  position: absolute;
  left: 0;
  right: 0;
  border-radius: 999px;
  background: var(--scrollbar-thumb);
  cursor: pointer;
  transition: background 120ms ease;
}

.room-scrollbar-thumb:hover,
.room-scrollbar-thumb.dragging {
  background: var(--scrollbar-thumb-hover);
}

/* #568：占位条目点了之后正在懒创建控制房 —— 整行压暗 + 拦点击（防连点）。 */
.room-card.is-pending {
  opacity: 0.55;
  cursor: progress;
  pointer-events: none;
}

.room-card {
  position: relative;
  width: 100%;
  min-width: 0;
  display: block;
  padding: 9px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  text-align: left;
  transition:
    background 120ms ease,
    box-shadow 120ms ease;
  cursor: pointer;
}

.room-card:hover {
  z-index: 3;
}

.room-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.room-avatar-slot {
  position: relative;
  width: 36px;
  height: 36px;
  flex: 0 0 36px;
}

.room-avatar-wrap {
  position: relative;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  background: var(--surface-panel-muted);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--border-strong) 28%, transparent);
  display: flex;
  align-items: center;
  justify-content: center;
}

.room-unread-badge {
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--unread-text, #ef4444);
  color: #ffffff;
  font-size: 0.65rem;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}

/* 私聊行的头像 hover「浮起」走全局 `.avatar-lift`（见 src/style.css，消息流共用同一套）。
   卡片和头像都是可点的 pointer，手势相同，所以头像这里再叠一圈主题色光晕：
   hover 到卡片是整行底色高亮，hover 到头像是头像单独浮起 + 彩色描边，两个热区一眼分得开。 */
.room-avatar-wrap.avatar-lift:hover,
.room-avatar-wrap.avatar-lift:focus-visible {
  outline-color: color-mix(in srgb, var(--accent) 78%, white 22%);
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent),
    0 4px 12px color-mix(in srgb, var(--text-primary) 22%, transparent);
}

/* 指针落到头像上时整张卡片不再点亮：否则头像看起来就是卡片的一部分，
   两个热区在视觉上是同一块，用户根本不会意识到点哪里去往不同地方。
   选中态不受影响 —— 选中的是房间，不该随悬停变化。 */
.room-card:has(.avatar-lift:hover):not(.selected),
.room-card:has(.avatar-lift:focus-visible):not(.selected) {
  background: transparent;
  box-shadow: none;
}

.room-avatar-single {
  width: 100%;
  height: 100%;
  border-radius: 8px;
  object-fit: contain;
  display: block;
}

.room-avatar-status {
  width: 7px;
  height: 7px;
  flex: 0 0 7px;
  margin-left: 4px;
  border-radius: 999px;
  pointer-events: none;
}

.room-avatar-status.status-active {
  background: var(--state-success);
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--state-success) 24%, transparent);
  animation: room-avatar-pulse 1.6s ease-in-out infinite;
}

.room-avatar-status.status-failed {
  background: var(--state-danger, #ef4444);
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--state-danger, #ef4444) 24%, transparent);
}

@keyframes room-avatar-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.65;
    transform: scale(0.86);
  }
}

.room-avatar-fallback {
  color: var(--text-secondary);
}

.room-avatar-fallback.fallback-group {
  background: var(--room-group-bg);
  color: var(--room-group-text);
}

.room-avatar-fallback.fallback-private {
  background: var(--room-private-bg);
  color: var(--room-private-text);
}

.room-avatar-fallback svg {
  width: 18px;
  height: 18px;
}

.room-content {
  flex: 1 1 auto;
  min-width: 0;
}

.room-card + .room-card::before {
  content: '';
  position: absolute;
  top: 0;
  left: 54px;
  right: 8px;
  height: 1px;
  background: var(--border-subtle);
  pointer-events: none;
}

.room-card:hover::before,
.room-card.selected::before,
.room-card:hover + .room-card::before,
.room-card.selected + .room-card::before {
  opacity: 0;
}

/* 进入瞬时、离开淡出（#400 方案 A）：
   基础规则里的 120ms transition 只管「离开」时的淡出；
   指针进入时本规则的 transition:none 生效，高亮当帧到位——快速划过列表时中间
   卡也能闪一下，而不是像 120ms 过渡那样只跑到 ~17% 就反向。
   颜色/描边/圆角/时长参数一个都没改，只改「进入」的时序。
   `.selected` 不在此列：选中态不是 hover，保持原来的 120ms 节奏。 */
.room-card:hover,
.room-card:focus-visible {
  background: var(--interactive-hover-neutral);
  box-shadow: none;
  transition: none;
}

.room-card.selected,
.room-card.selected:hover {
  background: var(--interactive-selected);
  box-shadow: inset 0 0 0 1px var(--room-card-border-active);
}

/* 表头一行三块：标题 / 置顶图钉 / 时间戳。
   不能用 baseline：图钉是 20px 的方形热区、内部只有 svg 没有文字，baseline 会退回成
   「盒子底边」，于是整枚图钉被挂到文字基线之上（比时间高半格），行高也被它从 ~16px 撑到 ~23px。
   改成 center 后，20px 的图钉热区与 `.room-head-right`（内部同样是 center）的中心对齐，
   图钉的视觉中心与时间文本中心落在同一条横轴上。 */
.room-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
  min-width: 0;
}

.room-head-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.room-time {
  flex: 0 0 auto;
  font-size: 0.7rem;
  line-height: 1.15;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.room-subline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 3px;
  min-width: 0;
}

.room-title {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 0;
  min-width: 0;
}

.room-title strong {
  font-size: 0.875rem;
  line-height: 1.15;
  color: var(--text-primary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.room-icon {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  font-size: 0.72rem;
  line-height: 1;
  padding-top: 0.5px;
  flex: 0 0 auto;
}

.room-icon-private {
  border: 1px solid var(--room-private-border);
  background: var(--room-private-bg);
  color: var(--room-private-text);
}

.room-icon-group {
  border: 1px solid var(--room-group-border);
  background: var(--room-group-bg);
  color: var(--room-group-text);
}

.unread-inline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 15px;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--unread-bg);
  color: var(--unread-text);
  font-size: 0.66rem;
  font-weight: 600;
  line-height: 1;
  align-self: center;
}

.room-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  justify-content: flex-end;
  flex: 0 0 auto;
}

.room-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 400;
  line-height: 1;
  white-space: nowrap;
}

.room-tag-dept {
  margin-left: 4px;
  border: 1px solid color-mix(in srgb, var(--state-success) 24%, var(--border-default) 76%);
  background: color-mix(in srgb, var(--state-success) 12%, var(--surface-panel) 88%);
  color: color-mix(in srgb, var(--state-success) 84%, var(--text-primary) 16%);
}

.room-tag-role {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  margin-left: 4px;
  cursor: default;
}

.room-tag-role__icon {
  width: 13px;
  height: 13px;
}

.room-tag-role__tip {
  position: absolute;
  top: calc(100% + 5px);
  left: 50%;
  z-index: 12;
  padding: 3px 7px;
  border: 1px solid var(--border-default);
  border-radius: 6px;
  background: var(--surface-elevated);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.16);
  color: var(--text-primary);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.25;
  white-space: nowrap;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateX(-50%) translateY(-2px);
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.room-tag-role:hover .room-tag-role__tip {
  opacity: 1;
  visibility: visible;
  transform: translateX(-50%) translateY(0);
}

/* 金色五角星（主 Bot）与银色五角星（主管）的微光质感 */
.room-tag-role:hover .room-tag-role__icon {
  filter: brightness(1.12);
}

.room-tag-dept__label {
  display: inline-block;
  line-height: normal;
}

/* #634：已隐藏标记 —— 中性灰（不是状态色），它是「一条说明」而不是告警，
   视觉重量与部门群标签同级，避免在搜索结果里抢走名字的注意力。 */
.room-tag-hidden {
  margin-left: 4px;
  border: 1px solid var(--border-default);
  background: var(--surface-panel-muted);
  color: var(--text-secondary);
}

.room-tag-hidden__label {
  display: inline-block;
  line-height: normal;
}

/* #475 置顶标记：一枚**无边框、无底色**的图钉（原来带圆角方框 + 底色的那个已被 Operator 否掉）。
   颜色走中性灰（`--text-secondary`，与时间戳、未置顶时的置顶入口同一级），
   整条置顶区不出现任何彩色 —— 「已置顶」靠图钉本身表意，不靠颜色强调。
   视觉重量与同行的状态圆点、时间戳相当，不再为「可点」造一个框：可点区域由外层的 cluster 承担。

   图形斜 45°：正视图钉（针尖朝正下方）看着像一枚「向上」的箭头，跟紧挨着的上移/下移混在一起；
   转成斜插进桌面的样子后，一眼就读出「被钉住了」。 */
.room-pin-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  /* #556：抬到兜底命中面之上 —— 收起态鼠标命中的仍是图钉本体（title 提示照旧），
     hover 后本元素被 display:none 时才由 cluster::before 接管命中，见下方规则。 */
  position: relative;
  z-index: 1;
  /* #555：容器按实际图形收。原 16px 宽里有约 2.5px/边的纯空气——
     内部 svg 只有 12×12，path 在 24 网格里只占 x≈6–19 / y≈2–20，
     转 45° 后视觉外接约 11px 见方。现在盒宽 = svg 盒宽（12px），
     盒内不再留"比图形大一圈"的空白；高度 18 保留，它承担垂直居中对齐
     （`align-items: center` + `translateY(1px)`），不是"画大"。 */
  width: var(--room-pin-mark-w);
  height: 18px;
  color: var(--text-secondary);
  transform: translateY(1px);
  transition: opacity 120ms ease;
}

/* #555：图标统一由 `.room-pin-glyph` 容器承载（内部 svg 来自 `src/assets/icons/*.svg`，
   用 `?raw` 导入 + `v-html` 注入）。v-html 插入的节点不会带上 scoped 的 `data-v-*` 属性，
   所以选中内部 `<svg>` 必须走 `:deep()`，否则尺寸/旋转全部失效。 */
.room-pin-glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.room-pin-glyph :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
}

/* 图钉本体：12×12 盒 + 斜 45°（与改前同一个 svg 盒尺寸与同一个旋转）。 */
.room-pin-glyph--pin {
  width: 12px;
  height: 12px;
  transform: rotate(45deg);
}

/* 「取消置顶」= 图钉 + 斜线两层叠在同一坐标系：两层同尺寸同 viewBox，
   等价于改前「一个 svg 里两条 path」，但图钉 path 全组件只有一份定义。 */
.room-pin-glyph--stack {
  position: relative;
  width: 13px;
  height: 13px;
}

.room-pin-glyph--stack .room-pin-glyph__layer {
  position: absolute;
  inset: 0;
  display: block;
}

/* 已置顶房间的置顶区：只设左边距、右边距为 0，与其余图标同一套左间距规则。 */
.room-pin-cluster {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  /* #556：收起态图钉盒宽 / cluster 高各只有一处定义 —— 图钉本体、兜底命中面（::before）
     与命中面契约测试都读这两个变量，避免「改了图钉尺寸却忘改热区」各写一份漂移。 */
  --room-pin-mark-w: 12px;
  --room-pin-cluster-h: 20px;
  height: var(--room-pin-cluster-h);
  /* #555：3px = 2px（原间距）+ 1px（容器收窄后图形随之左移的补偿）。
     目标是「星标墨迹 → 图钉墨迹」与「名字墨迹 → 星标墨迹」同为 7px（墨迹口径，实测见交付报告）。 */
  margin-left: 3px;
  border-radius: 6px;
  outline: none;
}

/* #556：hover 抖动的根因与修法。
 *
 * 现象：鼠标停在图钉**右半边**（> 8px 处）时「上移 / 下移」永远长不出来。
 * 成因：hover 后收起态图钉 `.room-pin-mark` 被 `display: none`，cluster 的收缩到只剩
 * `.room-pin-actions` 的 `max-width`（0 → 64px 线性过渡）。光标若距 cluster 左边界 >8px，
 * 展开条还没长到光标处，cluster 的命中区就先容不下光标 ⇒ hover 丢失 ⇒ 图钉重现 ⇒ 死循环。
 *
 * 修法：给 cluster 一块**与收起态图钉同尺寸、透明、不参与视觉**的兜底命中面。
 * 它只在「图钉已消失、展开条还没长过来」这段窗口里承担命中，让 hover 不再中断；
 * 图钉本身抬到它上面（z-index: 1），所以工具提示与点击落点都不变。
 * 尺寸取 `--room-pin-mark-w` × `--room-pin-cluster-h`（= 收起态图钉盒宽 × cluster 高，#555 定下的盒宽），
 * 与图钉本体同一个变量源，不各写一份。
 */
.room-pin-cluster::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  width: var(--room-pin-mark-w);
  height: var(--room-pin-cluster-h);
}

.room-pin-cluster:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--text-secondary) 45%, transparent 55%);
}

/* 展开态收起时宽度为 0：常态只占一枚图钉，列表不吵。
   不用 display 切换，是因为置顶标记后面紧跟状态圆点 —— display 一换，整行会在 hover 的瞬间
   跳位；用 max-width + overflow 收起，圆点是平滑滑开的，视线跟得上。 */
.room-pin-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 0;
  overflow: hidden;
  opacity: 0;
  transition: max-width 140ms ease, opacity 120ms ease;
}

.room-pin-cluster:hover .room-pin-mark,
.room-pin-cluster:focus-within .room-pin-mark {
  display: none;
}

.room-pin-cluster:hover .room-pin-actions,
.room-pin-cluster:focus-within .room-pin-actions {
  max-width: 64px;
  opacity: 1;
}

/* 三个操作同一套尺寸与色板：不再「灰色细箭头 + 金色图钉」混搭（Operator 明确点名观感割裂）。
   现在整组一律中性灰，hover / 聚焦只提亮不染色。 */
.room-pin-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 20px;
  border-radius: 6px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: color 120ms ease, background 120ms ease;
}

/* 「取消置顶」的尺寸由 `.room-pin-glyph--stack`（13×13 两层叠加）承担；
   上移 / 下移仍是模板内联 svg，必须显式给尺寸 —— 无 width/height 的 svg 会按默认 300×150 布局，
   箭头画在中心（x≈150px），被 `.room-pin-actions` 的 64px overflow 裁掉，看起来就是「按钮没了」。 */
.room-pin-arrow {
  display: block;
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
}

.room-pin-action:hover,
.room-pin-action:focus-visible {
  background: color-mix(in srgb, var(--text-primary) 8%, transparent 92%);
  color: var(--text-primary);
}

.room-pin-action:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--text-secondary) 70%, transparent 30%);
  outline-offset: -1px;
}

/* 段首禁上移 / 段尾禁下移：置灰 + 不可点 + 键盘不落焦（`tabindex=-1` 由模板给）。 */
.room-pin-action.is-disabled {
  cursor: default;
  opacity: 0.35;
  pointer-events: none;
}

/* 未置顶房间的「置顶」入口：静止时宽度与左边距均为 0，完全不占位；hover 时再展开。 */
.room-pin-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 0;
  height: 20px;
  margin-left: 0;
  overflow: hidden;
  border-radius: 6px;
  color: var(--text-secondary);
  opacity: 0;
  cursor: pointer;
  transform: translateY(1px);
  transition: width 140ms ease, margin-left 140ms ease, opacity 120ms ease, color 120ms ease,
    background 120ms ease;
}

/* #555：内部 svg 的尺寸与姿态由 `.room-pin-glyph--pin`（12×12 + rotate45）承担。
   原来这里有一条 `.room-pin-toggle svg { … }`，v-html 注入后已匹配不到任何节点，删掉不留死规则。 */

.room-card:hover .room-pin-toggle,
.room-card:focus-visible .room-pin-toggle,
.room-pin-toggle:focus-visible {
  /* #555：与已置顶标记的盒宽同步收窄（原 16px，含 2px/边空气），钉上/钉下同宽同左边界。 */
  width: 12px;
  margin-left: 3px;
  opacity: 1;
}

.room-pin-toggle:hover,
.room-pin-toggle:focus-visible {
  background: color-mix(in srgb, var(--text-primary) 8%, transparent 92%);
  color: var(--text-primary);
}

/* 无障碍：动效敏感者不要过渡。 */
@media (prefers-reduced-motion: reduce) {
  .room-pin-toggle,
  .room-pin-mark,
  .room-pin-action,
  .room-pin-actions {
    transition: none;
  }
}

.room-meta {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.72rem;
  white-space: nowrap;
}

.room-preview {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.25;
  font-size: 0.74rem;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
  /* 长连续 token（commit SHA、URL 等）会被整体挤到下一行，单行 clamp 就只剩开头两个字；
     `word-break: break-all` 才让 `-webkit-line-clamp` 在 token 内部断行（`overflow-wrap: anywhere` 在 -webkit-box 下不生效） */
  word-break: break-all;
}

.placeholder {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--surface-panel-muted);
  color: var(--text-secondary);
  font-size: 0.78rem;
}

.room-list-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.room-add-button {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: var(--surface-panel);
  color: var(--text-primary);
  font-size: 0.92rem;
  line-height: 1;
  cursor: pointer;
  transition:
    border-color 0.18s ease,
    background 0.18s ease,
    transform 0.18s ease,
    color 0.18s ease;
}

.room-add-button:hover:not(:disabled) {
  border-color: var(--interactive-focus-border);
  background: var(--interactive-selected);
  transform: translateY(-1px);
  color: var(--state-info);
}

.room-add-button:disabled {
  opacity: 0.56;
  cursor: not-allowed;
  transform: none;
}

.room-context-menu {
  position: fixed;
  z-index: 950;
  min-width: 152px;
  padding: 5px;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  background: var(--surface-popup);
  box-shadow: var(--shadow-popup);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.room-context-menu__item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 0.8rem;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}

.room-context-menu__item:hover:not(:disabled),
.room-context-menu__item:focus-visible:not(:disabled) {
  background: color-mix(in srgb, var(--interactive-selected) 52%, transparent);
  outline: none;
}

.room-context-menu__item:disabled {
  color: var(--text-tertiary);
  opacity: 0.5;
  cursor: not-allowed;
}

.room-context-menu__icon {
  width: 14px;
  height: 14px;
  flex: 0 0 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
}

.room-context-menu__item--danger:not(:disabled) {
  color: var(--state-danger);
}

.room-context-menu__item--danger:not(:disabled) .room-context-menu__icon {
  color: var(--state-danger);
}

.room-context-menu__item--danger:hover:not(:disabled),
.room-context-menu__item--danger:focus-visible:not(:disabled) {
  background: color-mix(in srgb, var(--state-danger) 14%, transparent);
}

.room-context-menu__tooltip-wrap {
  width: 100%;
  display: flex;
}

.room-context-menu__divider {
  margin: 2px 4px;
  border-top: 1px solid var(--border-subtle);
}

.room-context-menu__submenu-wrap {
  position: relative;
}

.room-context-menu__label {
  flex: 1 1 auto;
}

.room-context-menu__chevron {
  width: 12px;
  height: 12px;
  flex: 0 0 12px;
  color: var(--text-tertiary);
}

.room-context-menu--sub {
  position: absolute;
  top: -5px;
  min-width: 140px;
}

.room-context-menu--sub.is-right {
  left: calc(100% + 2px);
}

.room-context-menu--sub.is-left {
  right: calc(100% + 2px);
}

/* 桥接主菜单与子菜单之间的 2px 缝隙，避免斜移鼠标时误触 mouseleave 关闭子菜单 */
.room-context-menu--sub::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  width: 8px;
}

.room-context-menu--sub.is-right::before {
  right: 100%;
}

.room-context-menu--sub.is-left::before {
  left: 100%;
}
</style>
