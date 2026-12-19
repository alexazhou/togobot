<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import MobileBottomSheet from '../components/MobileBottomSheet.vue';
import MobileNewRoomSheet from '../components/MobileNewRoomSheet.vue';
import MobilePullRefresh from '../components/MobilePullRefresh.vue';
import MobileRoomRow from '../components/MobileRoomRow.vue';
import MobileInlineConfirm from '../components/settings/MobileInlineConfirm.vue';
import MobileTopBar from '../components/MobileTopBar.vue';
import { useKeyboardViewport } from '../composables/useKeyboardViewport';
import { useLastOpenedRoom } from '../composables/useLastOpenedRoom';
import { usePullToRefresh } from '../composables/usePullToRefresh';
import { useMobileRuntime } from '../composables/useMobileRuntime';
import { filterCreateRoomCandidates } from '../../composables/useCreateRoomForm';
import {
  filterAndSortRooms,
  filterOnboardAgents,
  isHumanParticipatingRoom,
  useRoomDeleteActions,
  useRoomHideActions,
  useRoomPinActions,
  useShowAgentChatsPreference,
} from '../../composables/useRoomListFilter';
import { getAgentControlRoom } from '../../api/agents';
import { isPinnedRoom, placeholderAgentIdOf } from '../../realtime/roomOrdering';
import { useTeamAgentsWithDepartmentPath, useTeamRooms } from '../../realtime/selectors';
import { loadDeptTree, loadTeamRooms } from '../../realtime/runtimeActions';
import { displayName } from '../../utils';
import { roomDisplayName } from '../../utils/roomDisplay';
import { teams } from '../../teamStore';
import { ROOM_TAG, type RoomState } from '../../types';

/**
 * 手机端会话列表（#492）。
 *
 * 结构：紧凑顶栏（团队切换 / 搜索 / 新建 / 主题）→ 通栏列表行 → 底部 tab（由 MobileApp 渲染）。
 * 视觉规格唯一来源是 `docs/design/2026-12-06-mobile-ui-redesign/`；数据、排序、成员解析全部
 * 复用 PC 同一套（`sortRoomsForSidebar` / `useTeamRooms` / `useTeamAgents`），这里不做二次派生。
 */
const router = useRouter();
const { t } = useI18n();
const pageRef = useTemplateRef<HTMLElement>('pageRef');
useKeyboardViewport(pageRef);
const { teamId, ready, error, switchTeam } = useMobileRuntime();

const rooms = useTeamRooms(teamId);
/**
 * #553：**必须用富化版**（`useTeamAgentsWithDepartmentPath`）而不是 `useTeamAgents` ——
 * 角色星标依赖 `isMainBot` / `isDepartmentLeader`，这两个字段只由这个 selector 用组织树算出来，
 * 后端 `/api/agents` 不返回。PC 侧 `ConsoleRoomListPanel` 用的就是同一个 selector，
 * 两端角色判定因此同源；换回 `useTeamAgents` 会让星标静默消失（不是报错）。
 */
const agents = useTeamAgentsWithDepartmentPath(teamId);

/**
 * 移动端运行时 bootstrap 只拉 agents/rooms，不拉组织树（PC 是 `ConsolePage` 自己 `loadDeptTree`），
 * 所以这里补一次。失败只打日志、不阻塞列表：拿不到组织树时星标不出现 ——
 * 宁可少一个标记，也不猜角色（安全侧）。
 */
watch(
  teamId,
  (id) => {
    if (id === null) {
      return;
    }
    void loadDeptTree(id).catch((caught) => {
      console.warn('[mobile][roomList] loadDeptTree failed', caught);
    });
  },
  { immediate: true },
);

const {
  showAgentChats,
  hiddenAgentChatCount,
  toggleAgentChats,
} = useShowAgentChatsPreference(rooms);

const query = ref('');
const normalizedQuery = computed(() => query.value.trim().toLowerCase());

const visibleRooms = computed<RoomState[]>(() =>
  filterAndSortRooms(rooms.value, agents.value, {
    searchQuery: query.value,
    showAgentChats: showAgentChats.value,
  }),
);

const searching = computed(() => normalizedQuery.value.length > 0);

/**
 * 刚打开的会话：列表 ↔ 聊天之间来回时高亮该行（对应设计稿里首行的选中底色）。
 * **状态在模块作用域**（见 `useLastOpenedRoom`）——列表页从聊天页 back 回来会重新挂载，
 * 放组件 ref 里会归零、高亮永远不出现（#492 李哥实测钉死）。
 * 整页刷新后仍清空：没有「当前会话」语义就不高亮，不落盘、不伪造。
 */
const { lastOpenedRoomId, markRoomOpened, clearLastOpenedRoom } = useLastOpenedRoom();

const sheetOpen = ref(false);

/**
 * #634 / #642：房间行长按菜单（对齐 PC `RoomListSection` 的右键菜单）。
 *
 * - 行长按（`MobileRoomRow` 的 `longpress`）→ 底部弹层给出与 PC 右键一致的动作：
 *   **置顶 / 置顶调整（取消置顶 + 上移 / 下移）/ 不显示该聊天（重新显示）/ 删除房间**；
 * - 占位条目（没有控制房的在职成员）没有真实房间，**不弹菜单**；
 * - 点选已隐藏的房间（只在搜索态可见）→ 先解除隐藏再进房，与 PC `ConsoleRoomListPanel` 同一条路。
 *
 * 接口与状态回写全部复用 PC 同一套 composable（`useRoomPinActions` / `useRoomHideActions` /
 * `useRoomDeleteActions`，都走 `applyPinnedChange` 的整段重编号），本页不另算排序。
 */
const { handleSetHidden } = useRoomHideActions(teamId, rooms);
const { handleTogglePin, handleMovePin } = useRoomPinActions(teamId, rooms);
const { handleDeleteRoom } = useRoomDeleteActions(teamId, rooms);
const menuRoom = ref<RoomState | null>(null);
/** #642：点「删除房间」后弹层内切到内联二次确认（与手机端设置面板同一形态，不用模态）。 */
const deleteConfirming = ref(false);

/** 与 PC `RoomListSection` 同口径：置顶段内一共几间（决定下移的禁用边界）。 */
const menuRoomPinnedCount = computed(() =>
  visibleRooms.value.filter(isPinnedRoom).length,
);
const menuRoomPinned = computed(() => (menuRoom.value ? isPinnedRoom(menuRoom.value) : false));
const menuRoomCanMoveUp = computed(() => {
  const room = menuRoom.value;
  return room !== null && isPinnedRoom(room) && (room.pin_order ?? 0) > 0;
});
const menuRoomCanMoveDown = computed(() => {
  const room = menuRoom.value;
  return room !== null
    && isPinnedRoom(room)
    && (room.pin_order ?? 0) < menuRoomPinnedCount.value - 1;
});

/** 部门房：`tags` 含 `DEPT`（与 PC `RoomListSection.isDeptRoom` 同口径）。 */
function isDeptRoom(room: RoomState): boolean {
  return Array.isArray(room.tags) && room.tags.includes(ROOM_TAG.DEPT);
}

/** 控制房：私聊房且成员含 Operator（与 PC `RoomListSection.isControlRoom` 同口径）。 */
function isControlRoom(room: RoomState): boolean {
  return room.room_type === 'private' && isHumanParticipatingRoom(room);
}

/** 不可删的禁用说明（部门房 / 控制房）；可删时为空串。 */
function deleteDisabledReasonFor(room: RoomState): string {
  if (isDeptRoom(room)) {
    return t('room.deleteDisabledDept');
  }
  if (isControlRoom(room)) {
    return t('room.deleteDisabledPrivate');
  }
  return '';
}

const menuRoomCanDelete = computed(() => {
  const room = menuRoom.value;
  return room !== null && placeholderAgentIdOf(room) === null && deleteDisabledReasonFor(room) === '';
});
const menuRoomDeleteReason = computed(() => (menuRoom.value ? deleteDisabledReasonFor(menuRoom.value) : ''));

/**
 * 长按松手后，引擎可能为同一次触摸补发一套兼容鼠标事件；此刻弹层已挂上、全屏蒙版盖着落点，
 * 那次「幽灵 click」会落在蒙版上把刚打开的弹层关掉（二部测试验收打回的缺陷）。
 *
 * 两层处理：
 * 1. `MobileRoomRow` 在长按触发后的 `touchend` 上 `preventDefault()` —— 从源头取消兼容鼠标事件的合成；
 * 2. 这里再兜一道**幽灵点击窗**：弹层打开后 `ROOM_MENU_GHOST_CLICK_MS` 内的关闭请求一律忽略。
 *    它是防御性的（iOS 等引擎在个别情况下仍可能补发 click），窗口过后蒙版点击照常关闭。
 */
const ROOM_MENU_GHOST_CLICK_MS = 400;
let roomMenuGuardTimer: ReturnType<typeof setTimeout> | null = null;
let roomMenuGhostGuardActive = false;

function armRoomMenuGhostGuard(): void {
  roomMenuGhostGuardActive = true;
  if (roomMenuGuardTimer !== null) {
    clearTimeout(roomMenuGuardTimer);
  }
  roomMenuGuardTimer = setTimeout(() => {
    roomMenuGuardTimer = null;
    roomMenuGhostGuardActive = false;
  }, ROOM_MENU_GHOST_CLICK_MS);
}

function openRoomMenu(room: RoomState): void {
  if (placeholderAgentIdOf(room) !== null) {
    return;
  }
  menuRoom.value = room;
  deleteConfirming.value = false;
  armRoomMenuGhostGuard();
}

function closeRoomMenu(): void {
  if (roomMenuGhostGuardActive) {
    return;
  }
  menuRoom.value = null;
  deleteConfirming.value = false;
}

async function toggleMenuRoomHidden(): Promise<void> {
  const target = menuRoom.value;
  if (!target) {
    return;
  }
  menuRoom.value = null;
  deleteConfirming.value = false;
  await handleSetHidden(target.room_id, target.hidden !== true);
}

/**
 * #642：置顶 / 取消置顶（与 PC 右键「置顶」/「置顶调整 → 取消置顶」同一条路：
 * `useRoomPinActions` → `applyPinnedChange` 整段重编号，成功/失败提示由 requestJson 统一弹）。
 */
async function toggleMenuRoomPin(): Promise<void> {
  const target = menuRoom.value;
  if (!target) {
    return;
  }
  menuRoom.value = null;
  deleteConfirming.value = false;
  await handleTogglePin(target.room_id, !isPinnedRoom(target));
}

/**
 * #642：置顶段内上移 / 下移一格（`pin_order ± 1`）。边界在按钮上已禁用，这里再守一道：
 * 越界直接不调接口（不报错、不静默移动错位）。
 */
async function moveMenuRoomPin(delta: number): Promise<void> {
  const target = menuRoom.value;
  if (!target || !isPinnedRoom(target)) {
    return;
  }
  const toIndex = (target.pin_order ?? 0) + delta;
  if (toIndex < 0 || toIndex > menuRoomPinnedCount.value - 1) {
    return;
  }
  menuRoom.value = null;
  deleteConfirming.value = false;
  await handleMovePin(target.room_id, toIndex);
}

/** #642：删除房间 —— 可删时先进内联二次确认（不可删时按钮已禁用并显示原因）。 */
function startMenuRoomDelete(): void {
  if (!menuRoom.value || !menuRoomCanDelete.value) {
    return;
  }
  deleteConfirming.value = true;
}

async function confirmMenuRoomDelete(): Promise<void> {
  const target = menuRoom.value;
  menuRoom.value = null;
  deleteConfirming.value = false;
  if (target) {
    await handleDeleteRoom(target.room_id);
  }
}

function cancelMenuRoomDelete(): void {
  deleteConfirming.value = false;
}

onBeforeUnmount(() => {
  if (roomMenuGuardTimer !== null) {
    clearTimeout(roomMenuGuardTimer);
    roomMenuGuardTimer = null;
  }
});

/**
 * 下拉刷新（#523）：复用既有的 `loadTeamRooms`，不新造接口，也不删任何既有刷新入口。
 * 阈值 64px / 封顶 96px 是在 393×852 下捏出来的手感值（跟手位移做 0.5 阻尼）。
 */
const refreshRooms = async (): Promise<void> => {
  if (teamId.value === null) {
    return;
  }
  await loadTeamRooms(teamId.value);
};
const { containerRef, distance, armed, refreshing, pulling, justRefreshed, threshold } = usePullToRefresh({
  onRefresh: refreshRooms,
  threshold: 64,
  maxPull: 96,
});

const teamAgents = computed(() => filterCreateRoomCandidates(agents.value, { includeOperator: false }));

const activeAgents = computed(() =>
  filterOnboardAgents(agents.value).filter((agent) => agent.status === 'active'),
);
const activeAgentNames = computed(() => activeAgents.value.map((agent) => displayName(agent)));

/**
 * #568：点了「没有控制房的在职成员」占位条目 —— 与 PC `ConsoleRoomListPanel` 同一条路径：
 * 先懒创建控制房（`GET /agents/<id>/control_room.json`）→ 重拉房间表（占位条目随之消失）→ 再进房。
 * `openingPlaceholderAgentId` 期间忽略重复点击（防连点）。
 */
const openingPlaceholderAgentId = ref<number | null>(null);

async function openRoom(room: RoomState): Promise<void> {
  const placeholderAgentId = placeholderAgentIdOf(room);
  if (placeholderAgentId === null) {
    // #634：点选的是「不显示」的房间（只可能在搜索态里点到）→ 先解除隐藏再进房。
    // 解除失败也照常进房：全局错误提示已由 requestJson 弹出，别让一次失败把进房也拦住。
    if (room.hidden === true) {
      await handleSetHidden(room.room_id, false);
    }
    markRoomOpened(room.room_id);
    void router.push({ name: 'mobile-chat', params: { roomId: String(room.room_id) } });
    return;
  }
  const currentTeamId = teamId.value;
  if (currentTeamId === null || openingPlaceholderAgentId.value !== null) {
    return;
  }
  openingPlaceholderAgentId.value = placeholderAgentId;
  try {
    const { room_id } = await getAgentControlRoom(placeholderAgentId);
    await loadTeamRooms(currentTeamId);
    markRoomOpened(room_id);
    await router.push({ name: 'mobile-chat', params: { roomId: String(room_id) } });
  } catch {
    // requestJson 统一弹出全局错误提示
  } finally {
    openingPlaceholderAgentId.value = null;
  }
}

async function onTeamSwitch(nextTeamId: number): Promise<void> {
  clearLastOpenedRoom();
  await switchTeam(nextTeamId);
}

async function onRoomCreated(roomName: string): Promise<void> {
  sheetOpen.value = false;
  if (teamId.value === null) {
    return;
  }
  // 房间 id 只有重拉列表后才拿得到（创建接口只回 room_name），与 PC CreateRoomDialog 同一做法。
  const nextRooms = await loadTeamRooms(teamId.value);
  const created = nextRooms.find((room) => room.room_name === roomName) ?? null;
  if (created) {
    openRoom(created);
  }
}

// 供模板判断用（避免在模板里写业务条件表达式）
function rowActive(room: RoomState): boolean {
  return room.room_id === lastOpenedRoomId.value;
}

</script>

<template>
  <section ref="pageRef" class="mx-page">
    <MobileTopBar
      v-model:query="query"
      :teams="teams"
      :team-id="teamId"
      :result-count="searching ? visibleRooms.length : null"
      show-agent-chat-filter
      :show-agent-chats="showAgentChats"
      :hidden-agent-chat-count="hiddenAgentChatCount"
      :active-agent-count="activeAgents.length"
      :active-agent-names="activeAgentNames"
      @switch-team="onTeamSwitch"
      @new-room="sheetOpen = true"
      @toggle-agent-chats="toggleAgentChats"
    />

    <div ref="containerRef" class="mx-page__body mx-page__body--flush">
      <MobilePullRefresh
        :distance="distance"
        :armed="armed"
        :refreshing="refreshing"
        :pulling="pulling"
        :refreshed="justRefreshed"
        :threshold="threshold"
      />
      <p v-if="!ready && !error" class="mx-hint">{{ t('room.syncing') }}</p>
      <p v-else-if="error" class="mx-hint mx-hint--error">{{ error }}</p>
      <p v-else-if="visibleRooms.length === 0 && searching" class="mx-hint">{{ t('console.noMatchingRooms') }}</p>
      <p v-else-if="visibleRooms.length === 0 && !showAgentChats && hiddenAgentChatCount > 0" class="mx-hint">
        {{ t('mobile.agentChatsAllHidden', { count: hiddenAgentChatCount }) }}
      </p>
      <p v-else-if="rooms.length === 0" class="mx-hint">{{ t('room.noRooms') }}</p>

      <ul v-else class="mx-rooms">
        <li v-for="room in visibleRooms" :key="room.room_id">
          <MobileRoomRow
            :room="room"
            :agents="teamAgents"
            :active="rowActive(room)"
            @open="openRoom"
            @longpress="openRoomMenu"
          />
        </li>
      </ul>
    </div>

    <MobileBottomSheet
      v-if="menuRoom"
      :title="roomDisplayName(menuRoom, teamAgents)"
      @close="closeRoomMenu"
    >
      <!-- #642：删除二次确认（内联，不弹模态；「取消」回到菜单） -->
      <MobileInlineConfirm
        v-if="deleteConfirming"
        tone="danger"
        data-test="mx-room-menu-delete-confirm"
        :message="t('room.deleteRoomConfirm', { name: roomDisplayName(menuRoom, teamAgents) })"
        :confirm-label="t('room.deleteRoom')"
        @confirm="confirmMenuRoomDelete"
        @cancel="cancelMenuRoomDelete"
      />
      <div v-else class="mx-room-menu">
        <!-- 置顶 / 置顶调整（取消置顶 + 上移 / 下移）：与 PC 右键同一套 i18n 文案与边界语义 -->
        <button
          v-if="!menuRoomPinned"
          type="button"
          class="mx-room-menu__action"
          data-testid="mx-room-pin-action"
          @click="toggleMenuRoomPin"
        >{{ t('room.pinRoom') }}</button>
        <template v-else>
          <p class="mx-room-menu__label">{{ t('room.pinAdjust') }}</p>
          <button
            type="button"
            class="mx-room-menu__action"
            data-testid="mx-room-unpin-action"
            @click="toggleMenuRoomPin"
          >{{ t('room.unpinRoom') }}</button>
          <div class="mx-room-menu__pair">
            <button
              type="button"
              class="mx-room-menu__action"
              data-testid="mx-room-move-up"
              :disabled="!menuRoomCanMoveUp"
              @click="moveMenuRoomPin(-1)"
            >{{ t('room.movePinUp') }}</button>
            <button
              type="button"
              class="mx-room-menu__action"
              data-testid="mx-room-move-down"
              :disabled="!menuRoomCanMoveDown"
              @click="moveMenuRoomPin(1)"
            >{{ t('room.movePinDown') }}</button>
          </div>
        </template>
        <button
          type="button"
          class="mx-room-menu__action"
          data-testid="mx-room-hide-action"
          @click="toggleMenuRoomHidden"
        >{{ menuRoom.hidden ? t('room.showChat') : t('room.hideChat') }}</button>
        <button
          type="button"
          class="mx-room-menu__action mx-room-menu__action--danger"
          data-testid="mx-room-delete-action"
          :disabled="!menuRoomCanDelete"
          :aria-description="menuRoomDeleteReason || undefined"
          @click="startMenuRoomDelete"
        >{{ t('room.deleteRoom') }}</button>
        <p
          v-if="!menuRoomCanDelete"
          class="mx-room-menu__hint"
          data-testid="mx-room-delete-disabled-reason"
        >{{ menuRoomDeleteReason }}</p>
      </div>
    </MobileBottomSheet>

    <MobileNewRoomSheet
      v-if="sheetOpen"
      :team-id="teamId"
      :agents="teamAgents"
      @close="sheetOpen = false"
      @created="onRoomCreated"
    />
  </section>
</template>

<style scoped>
/* 列表自带左右内边距（行要通栏、分割线通栏），所以这里把 .mx-page__body 的 padding 归零。 */
.mx-page__body--flush {
  padding: 0 0 8px;
}

.mx-rooms {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

/* 行间 1px 分割线（设计稿要点 1；色值见 `styles/mobile.css` 的 `--mx-row-divider`）。
 *
 * 两条容易踩的坑，都按实测钉住了：
 * 1. **不能写在 `.mx-row` 上**：`<li><button class="mx-row">` 里 `.mx-row` 是每个 li 的
 *    唯一子元素，行上任何 `:last-child` 都会命中全部行（= 一条线都不显示）；放 `<li>` 上才对。
 * 2. **左侧要内缩到文字列**：设计稿实测分割线从 x=108 设计 px 起（≈87 CSS px），
 *    正好等于 左内边距16 + 头像58 + 间距14 = 88px，也就是"线从文字列开始、不穿过头像"。
 *    所以用 li 的 `::after` 画线（绝对定位，不影响行高）：left 88px、right 0。
 */
.mx-rooms > li {
  position: relative;
}

.mx-rooms > li::after {
  content: '';
  position: absolute;
  right: 0;
  bottom: 0;
  left: 88px;
  height: 1px;
  background: var(--mx-row-divider);
}

.mx-rooms > li:last-child::after {
  display: none;
}

/* #642：长按弹层的动作列表（置顶 / 置顶调整 / 隐藏 / 删除 一列平铺）。 */
.mx-room-menu {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 分组标题（「置顶调整」）：小字说明，不是可点项。 */
.mx-room-menu__label {
  margin: 4px 0 -2px;
  padding: 0 2px;
  color: var(--text-secondary);
  font-size: 0.78rem;
  font-weight: 600;
}

/* 置顶调整：上移 / 下移并排两个等宽按钮（一行放下，触屏好按）。 */
.mx-room-menu__pair {
  display: flex;
  gap: 8px;
}

.mx-room-menu__pair > .mx-room-menu__action {
  flex: 1 1 0;
  width: auto;
  min-width: 0;
}

/* #634：行长按弹层里的动作按钮 —— 通栏一行、按 HIG 的最小命中高度 44px 起（这里是 48px），
   文案居中、无底色，与底部弹层其余条目（新建房间弹层的成员行）同一套观感。 */
.mx-room-menu__action {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 48px;
  padding: 0 12px;
  border: 0;
  border-radius: 12px;
  background: var(--surface-panel-muted);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 1rem;
  font-weight: 500;
  -webkit-tap-highlight-color: transparent;
}

.mx-room-menu__action:active:not(:disabled) {
  background: var(--surface-chip);
}

/* #642：边界禁用（上移 / 下移到头）与不可删（部门房 / 控制房）——禁用而不是点了报错。 */
.mx-room-menu__action:disabled {
  opacity: 0.45;
  cursor: default;
}

.mx-room-menu__action--danger {
  color: var(--state-danger);
}

/* 不可删的原因（部门房不能删 / 单聊房间不能删）：直接写出来，触屏没有 hover 提示。 */
.mx-room-menu__hint {
  margin: -2px 0 0;
  padding: 0 2px;
  color: var(--text-secondary);
  font-size: 0.78rem;
  line-height: 1.4;
}

/* #642：删除二次确认（`MobileInlineConfirm` 根节点）——与手机端设置面板同一套内联确认观感。 */
.mx-confirm {
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--surface-panel-muted);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* 选中行是卡片（内缩 + 圆角），它自己就是分隔符，不画细线。 */
.mx-rooms > li:has(.mx-row--active)::after {
  display: none;
}
</style>
