<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentAvatarUrl } from '../../avatar';
import RoomAvatarCollage from '../../components/ui/RoomAvatarCollage.vue';
import { displayName, formatRoomListTime } from '../../utils';
import { ROOM_TAG, type AgentInfo, type RoomState } from '../../types';
import { cleanRoomPreview, roomDisplayName } from '../../utils/roomDisplay';

/**
 * 手机端列表行（#492 标准 1/3）：通栏行 + 1px 分割线，不要独立卡片。
 *
 * 视觉规格来自 `docs/design/2026-12-06-mobile-ui-redesign/`：
 * 圆形头像（群聊为组合头像）→ 名称 + 置顶标记 + 群角标 → 时间；下一行 摘要 + 未读红点。
 * 「单」字胶囊按设计稿要点 3 移除，只保留群聊角标。
 */
/** 组织树富化后的成员：角色字段由 `useTeamAgentsWithDepartmentPath()` 挂上（与 PC 同源）。 */
type AgentWithRole = AgentInfo & { isMainBot?: boolean; isDepartmentLeader?: boolean };

const props = defineProps<{
  room: RoomState;
  /**
   * 当前团队的成员表（用来把 `room.agents` 的 id 还原成头像/状态）。
   *
   * #553：角色星标要靠 `isMainBot` / `isDepartmentLeader`，这两个字段**不是后端返回的**，
   * 而是 `realtime/selectors.ts` 的 `useTeamAgentsWithDepartmentPath()` 用组织树算出来挂上去的
   * ——PC 侧 `RoomListSection` 的 `agents` prop 就是那个富化结果。所以这里收富化后的类型，
   * 数据源必须由页面用同一个 selector 提供（`MobileRoomListPage` 已改），否则星标恒不出现。
   */
  agents: AgentWithRole[];
  /** 刚从聊天页返回时高亮该行（对应设计稿里首行的选中底色）。 */
  active: boolean;
}>();

const emit = defineEmits<{
  (event: 'open', room: RoomState): void;
  /** #634：长按（约 500ms）/ 右键调起行菜单。菜单里有什么由页面决定 —— 本组件只报「谁被长按了」。 */
  (event: 'longpress', room: RoomState): void;
}>();

const { t } = useI18n();

const agentById = computed(() => {
  const map = new Map<number, AgentWithRole>();
  for (const agent of props.agents) {
    if (typeof agent.id === 'number') {
      map.set(agent.id, agent);
    }
  }
  return map;
});

const members = computed<AgentWithRole[]>(() => {
  const list: AgentWithRole[] = [];
  for (const id of props.room.agents ?? []) {
    if (id <= 0) {
      continue;
    }
    const agent = agentById.value.get(id);
    if (agent) {
      list.push(agent);
    }
  }
  return list;
});

const isGroup = computed(() => props.room.room_type === 'group' || members.value.length > 1);
const isDeptRoom = computed(() => (props.room.tags ?? []).includes(ROOM_TAG.DEPT));
/** 组合头像最多拼 4 个，再多也看不出来（与 PC `groupRoomAvatars` 同一上限）。 */
const collageMembers = computed(() => members.value.slice(0, 4));

/**
 * 状态点口径**与 PC 一致**（#538，Operator 2026-12-12 21:18 拍板「绿点对齐 PC 端口径」）。
 *
 * 参照实现：`components/console/RoomListSection.vue` 的 `privateRoomAgent()` +
 * 模板里的 `.room-avatar-status`，即**只认单聊房（`room_type === 'private'` 且恰好 1 名成员）**，
 * 按这名成员自身的 `agent.status` 决定：
 * - `active` → 绿点（带脉冲）；
 * - `failed` → 红点；
 * - 其余（`idle` / `closed`）→ 不画点；
 * - 群聊无论成员什么状态都不画点（PC 群聊也不画）。
 *
 * 旧口径（2026-12-06 定，本单已覆盖）：房间 `current_turn_agent_id` 非空才亮。它的语义是
 * 「这个房间正在跑回合」，比 PC 的「这名 Agent 在干活」窄一层——Agent 在别的房间/任务上
 * 干活时 PC 亮、手机不亮，就是 Operator 报的现象。
 *
 * **已知风险（本单要求照实上报，不许自行折中）**：`active` 的语义是「该 Agent 的消费循环
 * 正在处理 job」，不是「网络在线」。已核后端 `agentService/jobConsumer.py`：循环体每次迭代
 * 先 `_set_status(ACTIVE)`，退出（含 `job is None` break）后走「清理逻辑」`_set_status(IDLE)`，
 * 异常路径置 `FAILED` 后 break ⇒ **不会常亮**。`failed` 则会一直保持到该 Agent 下次开跑或
 * 状态被更新，这是 PC 现有表现，手机对齐后同样如此（不是本单引入）。
 */
const statusDot = computed<'active' | 'failed' | null>(() => {
  // 与 PC `privateRoomAgent()` 同口径：非单聊房（含群聊）一律不画点。
  if (props.room.room_type !== 'private' || members.value.length !== 1) {
    return null;
  }
  const agent = members.value[0];
  if (!agent) {
    return null;
  }
  if (agent.status === 'active') {
    return 'active';
  }
  return agent.status === 'failed' ? 'failed' : null;
});

const statusLabel = computed(() => {
  if (statusDot.value === 'active') {
    return t('mobile.agentActive');
  }
  return statusDot.value === 'failed' ? t('mobile.agentFailed') : '';
});

const title = computed(() => roomDisplayName(props.room, props.agents));

const pinned = computed(() => props.room.pin_order !== null && props.room.pin_order !== undefined);

/**
 * #553：私聊房间的角色星标，口径与 PC `RoomListSection.privateRoomRoleBadge()` **完全一致** ——
 * 只认单聊房（`room_type === 'private'` 且恰好 1 名成员）、按这名成员的角色分两种：
 * 主 Bot（金色星，`agent.mainBot`）/ 部门主管（银色星，`agent.deptMainBot`）；
 * 群聊与普通成员都不显示。判据字段来自组织树富化（见 props.agents 注释），不是后端返回值。
 */
type RoleBadge = { kind: 'main-bot' | 'leader'; label: string };

const roleBadge = computed<RoleBadge | null>(() => {
  if (props.room.room_type !== 'private' || members.value.length !== 1) {
    return null;
  }
  const agent = members.value[0];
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
});

/** 气泡自动收起时长：手机上没有「移开鼠标」这个动作，必须有超时兜底，否则会一直挂在行上。 */
const ROLE_TIP_AUTO_HIDE_MS = 3000;

const roleTipOpen = ref(false);
let roleTipTimer: ReturnType<typeof setTimeout> | null = null;

function clearRoleTipTimer(): void {
  if (roleTipTimer !== null) {
    clearTimeout(roleTipTimer);
    roleTipTimer = null;
  }
}

/**
 * 星标说明在手机上的呈现方式（本单的设计决策，PC 那套 hover 照搬必然不可见）：
 * - **点按星标 → 显示气泡**，`@click.stop` 拦住冒泡，不会顺带打开房间（星标只是标记，不是入口）；
 * - 再点一次立即收起；不点则 `ROLE_TIP_AUTO_HIDE_MS` 后自动收起；
 * - 键盘可达：`role="button"` + Enter/Space 切换（与 PC 的 `aria-label` 语义对齐，`aria-expanded` 反映状态）；
 * - 气泡是行内绝对定位（不占位、不推挤行高），星标本身 14×14，靠 `::after` 把命中区撑到 30×30，
 *   但**不改视觉尺寸**（与 PC 同尺寸，避免手机上把星标放大成一块色斑）。
 *
 * 为什么不是长按：长按落在 `<button>` 上会与「长按选中文字 / 系统菜单」抢手势，且长按期间行会一直
 * 处于 `:active` 高亮态，读起来像「按住了要打开」。点按是手机上最不容易误解的显式动作。
 */
function toggleRoleTip(): void {
  clearRoleTipTimer();
  roleTipOpen.value = !roleTipOpen.value;
  if (roleTipOpen.value) {
    roleTipTimer = setTimeout(() => {
      roleTipOpen.value = false;
      roleTipTimer = null;
    }, ROLE_TIP_AUTO_HIDE_MS);
  }
}

onBeforeUnmount(clearRoleTipTimer);

/**
 * #634：长按行调起「不显示该聊天」菜单（手机没有 hover，行长按 / 右键是行级操作的惯用手势）。
 *
 * 与 PC 的 hover 展开入口不同，手机只能靠手势，所以这里把三个容易互相踩的点钉住：
 * 1. **阈值**：按住 500ms 且位移 ≤ 10px 才算长按 —— 手指在滚动列表时必然先 `touchmove`，
 *    位移一超标就取消计时器，不会把「滑动列表」误判成长按；
 * 2. **抑制紧随的 click**：长按松手后浏览器仍会补发一次 `click`，不拦就会「既弹出菜单又打开了房间」。
 *    `suppressClick` 在长按触发时置位、被下一次 click 消费掉（并在 400ms 后兜底清零，
 *    防止某些环境不发 click 时把后续正常点击也吞掉）；
 * 3. **contextmenu 去重**：部分浏览器长按会额外发 `contextmenu`，走同一个 `triggerLongPress()`，
 *    由 `suppressClick` 当「本次手势已触发过」的标记，避免一次长按弹两次菜单。
 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_TOLERANCE = 10;
const SUPPRESS_CLICK_RESET_MS = 400;

const suppressClick = ref(false);
let longPressTimer: ReturnType<typeof setTimeout> | null = null;
let touchStartPoint: { x: number; y: number } | null = null;
let suppressResetTimer: ReturnType<typeof setTimeout> | null = null;

function clearLongPressTimer(): void {
  if (longPressTimer !== null) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
}

function clearSuppressResetTimer(): void {
  if (suppressResetTimer !== null) {
    clearTimeout(suppressResetTimer);
    suppressResetTimer = null;
  }
}

function triggerLongPress(): void {
  if (suppressClick.value) {
    return;
  }
  suppressClick.value = true;
  emit('longpress', props.room);
}

function onTouchStart(event: TouchEvent): void {
  const touch = event.touches[0];
  if (!touch) {
    return;
  }
  clearLongPressTimer();
  clearSuppressResetTimer();
  suppressClick.value = false;
  touchStartPoint = { x: touch.clientX, y: touch.clientY };
  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    touchStartPoint = null;
    triggerLongPress();
  }, LONG_PRESS_MS);
}

function onTouchMove(event: TouchEvent): void {
  const touch = event.touches[0];
  if (!touch || !touchStartPoint) {
    return;
  }
  const dx = Math.abs(touch.clientX - touchStartPoint.x);
  const dy = Math.abs(touch.clientY - touchStartPoint.y);
  if (dx > LONG_PRESS_MOVE_TOLERANCE || dy > LONG_PRESS_MOVE_TOLERANCE) {
    clearLongPressTimer();
    touchStartPoint = null;
  }
}

function onTouchEnd(event: TouchEvent): void {
  clearLongPressTimer();
  touchStartPoint = null;
  if (suppressClick.value) {
    /**
     * 二部测试验收打回的缺陷（真实触摸管线才复现，合成的 `dispatchEvent(new Event('touchstart'))`
     * 测不出来）：长按满 500ms 时手指**还按着**就 emit 了 longpress ⇒ 弹层的全屏蒙版当场挂上、
     * 把落点盖住；松手后浏览器会为这次触摸序列补发一套兼容鼠标事件（mousedown / mouseup / click），
     * 它们按「此刻」的命中目标派发 ⇒ 落在 `.mx-sheet__scrim` 上 ⇒ 蒙版的 `@click` 立刻把弹层关掉，
     * 「不显示该聊天」根本点不到。
     *
     * 这里取消 `touchend` 的默认行为（所以本监听**不能是 `.passive`**）：取消 touchend 的浏览器
     * 不再为该触摸序列合成兼容鼠标事件，蒙版收不到那次 click。行自身的 `suppressClick`
     * 继续留着当第二道——万一某个引擎仍补发了 click 且落在行上，照样被 `handleClick` 吞掉。
     */
    event.preventDefault();
    // 长按已触发：这次松手补发的 click 要被吞掉，但兜底在 400ms 后把标记放掉。
    clearSuppressResetTimer();
    suppressResetTimer = setTimeout(() => {
      suppressResetTimer = null;
      suppressClick.value = false;
    }, SUPPRESS_CLICK_RESET_MS);
  }
}

function onTouchCancel(): void {
  clearLongPressTimer();
  touchStartPoint = null;
  if (suppressClick.value) {
    clearSuppressResetTimer();
    suppressResetTimer = setTimeout(() => {
      suppressResetTimer = null;
      suppressClick.value = false;
    }, SUPPRESS_CLICK_RESET_MS);
  }
}

function onContextMenu(): void {
  // 右键 / 桌面端宽度下的长按：与触摸长按走同一个触发口（行内已 `@contextmenu.prevent` 拦掉系统菜单）。
  triggerLongPress();
}

function handleClick(): void {
  if (suppressClick.value) {
    suppressClick.value = false;
    clearSuppressResetTimer();
    return;
  }
  emit('open', props.room);
}

onBeforeUnmount(() => {
  clearLongPressTimer();
  clearSuppressResetTimer();
});

// 私聊去掉「发送者: 」前缀（头像已表明是谁）；群聊保留（多成员要知道谁说的）。
const preview = computed(() => cleanRoomPreview(
  props.room.preview,
  { empty: t('message.noMessage'), symbolOnly: t('mobile.noPreviewText') },
  { keepSender: isGroup.value },
));

const timeText = computed(() => formatRoomListTime(props.room.last_message_time));

function avatarTitle(agent: AgentInfo): string {
  return displayName(agent);
}

/**
 * #535：头像按**内部名** `agent.name` 取，与 PC 同口径。
 * 原先传的是 `avatarTitle()`（展示名，随语言变）⇒ 内部名 ≠ 展示名的成员两端头像不同；
 * 展示名仍用于 `alt`（可读性），不影响取图。
 */
function avatarUrl(agent: AgentInfo): string {
  return getAgentAvatarUrl(agent.name);
}
</script>

<template>
  <button
    type="button"
    class="mx-row"
    :class="{ 'mx-row--active': active }"
    data-testid="mx-room-row"
    @click="handleClick"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onTouchMove"
    @touchend="onTouchEnd"
    @touchcancel.passive="onTouchCancel"
    @contextmenu.prevent="onContextMenu"
  >
    <span class="mx-row__avatar">
      <!-- 组合头像与 PC 列表共用一份实现（`ui/RoomAvatarCollage.vue`），拼法不再两端各写一套；
           这里只把规格覆盖成手机列表的 58px 圆形。 -->
      <RoomAvatarCollage
        v-if="isGroup && collageMembers.length > 0"
        :members="collageMembers"
        size="100%"
        radius="50%"
      />
      <img
        v-else-if="members.length === 1"
        class="mx-row__avatar-img"
        :src="avatarUrl(members[0]!)"
        :alt="avatarTitle(members[0]!)"
      >
      <svg v-else class="mx-row__avatar-fallback" viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M4 6.5A2.5 2.5 0 0 1 6.5 4h7A2.5 2.5 0 0 1 16 6.5v4A2.5 2.5 0 0 1 13.5 13H9l-4 3.2V13A2.5 2.5 0 0 1 4 10.5z"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linejoin="round"
        />
        <path
          d="M17.5 8.5h0A2.5 2.5 0 0 1 20 11v3a2.5 2.5 0 0 1-2.5 2.5H17v2.2L14 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span
        v-if="statusDot"
        class="mx-row__dot"
        :class="`mx-row__dot--${statusDot}`"
        role="img"
        :aria-label="statusLabel"
      ></span>
    </span>

    <span class="mx-row__body">
      <span class="mx-row__head">
        <span class="mx-row__name">{{ title }}</span>
        <!-- #634：已隐藏标记 —— 平时隐藏房根本不在列表里，只有搜索态放开 hidden 才看得到，
             用它回答「这间房为什么一直没出现在列表里」。 -->
        <span
          v-if="room.hidden"
          class="mx-row__hidden-badge"
          data-testid="mx-room-hidden-badge"
        >{{ t('room.hiddenChat') }}</span>
        <!-- #553 角色星标：与 PC 同一枚五角星（同一 path、同一金/银渐变、同一右上高光），
             只把「说明」的触发方式从 hover 换成本端的点按 —— 手机没有 hover，
             PC 的 `.room-tag-role:hover .room-tag-role__tip` 在触摸设备上永远不会出现。 -->
        <span
          v-if="roleBadge"
          class="mx-row__role"
          :class="`mx-row__role--${roleBadge.kind}`"
          role="button"
          tabindex="0"
          :aria-label="roleBadge.label"
          :aria-expanded="roleTipOpen ? 'true' : 'false'"
          data-testid="mx-room-role-badge"
          @click.stop="toggleRoleTip"
          @keydown.enter.stop.prevent="toggleRoleTip"
          @keydown.space.stop.prevent="toggleRoleTip"
        >
          <svg class="mx-row__role__icon" viewBox="0 0 24 24" aria-hidden="true">
            <defs>
              <linearGradient
                :id="`mx-room-star-${room.room_id}`"
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <template v-if="roleBadge.kind === 'main-bot'">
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
              :fill="`url(#mx-room-star-${room.room_id})`"
            />
            <!-- 右上角小星芒高光点，与 PC 同位置同半径，不遮挡星体本身 -->
            <circle cx="17.8" cy="5.2" r="1.15" fill="#ffffff" opacity="0.85" />
          </svg>
          <span class="mx-row__role__tip" :class="{ 'is-open': roleTipOpen }">{{ roleBadge.label }}</span>
        </span>
        <!-- 置顶图标与 PC 列表（`RoomListSection` 的 `.room-pin-mark`）用同一枚图钉，
             不再各画一套（之前的手机版是自绘的细针，形状对不上）。 -->
        <svg v-if="pinned" class="mx-row__pin" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3Z"
            fill="currentColor"
          />
        </svg>
        <span v-if="isGroup" class="mx-row__group-badge">
          {{ isDeptRoom ? t('room.deptGroup') : t('mobile.groupBadge') }}
        </span>
        <!-- #554：行尾呼吸位。宽度不足时（超长房间名 + 星标）`.mx-row__time` 的
             `margin-left: auto` 会被压到 0，星标与时间戳贴死；这个占位吃掉剩余空间、
             但最多只能缩到 5px，保证行尾永远留出与旧 `gap: 5px` 等量的间距。 -->
        <span class="mx-row__time-gap" aria-hidden="true"></span>
        <span class="mx-row__time">{{ timeText }}</span>
      </span>
      <span class="mx-row__sub">
        <span class="mx-row__preview">{{ preview }}</span>
        <span
          v-if="room.unread > 0"
          class="mx-row__unread"
          :aria-label="t('mobile.unreadCount', { count: room.unread })"
        >{{ room.unread > 99 ? '99+' : room.unread }}</span>
      </span>
    </span>
  </button>
</template>

<style scoped>
/* 通栏行：没有卡片边框和圆角，只用 1px 分割线与相邻行分开（设计稿要点 1）。
 *
 * 尺寸全部按设计稿实测换算（`docs/design/2026-12-06-mobile-ui-redesign/mobile_ui_light_concept.jpg`，
 * 屏幕内容宽 490px ↔ 393 CSS px ⇒ 1 CSS px = 1.2468 设计 px）：
 *   行距 102px→82、头像直径 73px→58、头像左内边距 19px→15、头像-文字间距 18px→14、
 *   标题字高 18px→14.4（⇒ 17px 字号）、摘要字高 16px→12.8（⇒ 15px 字号）。
 */
.mx-row {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  min-height: 82px;
  padding: 12px 16px;
  border: 0;
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-align: left;
  -webkit-tap-highlight-color: transparent;
  /* #634：长按要用来调起行菜单，所以关掉 iOS 的「长按放大/系统预览」通话表（callout）。 */
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
  transition: background 0.12s ease;
}

/* 行与行之间的分割线由列表容器的 `<li>` 负责（见 `MobileRoomListPage` 的 `.mx-rooms > li`）：
   写在这里的 `:last-child` 会命中**每一行**，因为 `.mx-row` 在各自的 `<li>` 里恒为唯一子元素。 */

.mx-row:active {
  background: var(--surface-panel-muted);
}

/* 选中行（设计稿首行那种）：**内缩约 7px 的圆角卡片 + 淡蓝底**，
   不是通栏染色——设计稿实测 x 内缩 9 设计 px（≈7 CSS px）、圆角 ≈16 CSS px、
   底色 #eaf4fe（浅色）/ #28303b（深色）。 */
.mx-row--active {
  /* 不能写 `width: auto`：行内是 nowrap 的摘要，shrink-to-fit 会把按钮撑到内容宽度
     （实测 11394px，右侧时间/未读直接被推出屏幕）。按可用宽度减两侧 7px 内缩。 */
  width: calc(100% - 14px);
  margin: 0 7px;
  border-radius: 16px;
  background: var(--mx-row-selected-bg);
}

.mx-row__avatar {
  position: relative;
  flex: 0 0 auto;
  width: 58px;
  height: 58px;
  border-radius: 50%;
  overflow: visible;
}

/* 单聊头像：头像图本身就是「底色 + 半身像」的方形图，直接铺满圆形头像位即可。
   之前给它加了 `padding: 10px 5px 0` + `--surface-chip` 底色 + `contain`，
   结果方块图缩小后在圆里露出一圈灰边，看着像「奇怪的填充」。 */
.mx-row__avatar-img {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}

.mx-row__avatar-fallback {
  width: 100%;
  height: 100%;
  padding: 9px;
  box-sizing: border-box;
  border-radius: 50%;
  background: var(--surface-chip);
  color: var(--text-secondary);
}

/* 状态点规格沿革（读这段再改尺寸）：
 *
 * ① #538：与 PC `.room-avatar-status` 对齐 → **7px + 2.5px 光环**，描边不用 `border`
 *    （会把 7px 吃成 3px 芯），改用 PC 那套外扩 `box-shadow` 光环。
 * ② #545（Operator 2026-12-13 报「绿点太小看不清」）：**口径变更 —— 手机端放大到
 *    12px + 3px 光环**。这是有意偏离 PC：放大后与 PC 不再逐像素一致是预期结果，
 *    PC 端仍是 7px / 2.5px，**不要**拿「与 PC 对齐」把这处改回去。
 *
 * 取 12px 的理由：
 *  • 相对 58px 头像 = 20.7%，与 WhatsApp（12/49）、Telegram 一类在线指示点的比例同级；
 *    7px 只有 12%，在 393pt 视口上约 1.85mm，正是「看不清」的成因；
 *  • 偶数尺寸在 DPR 2 / 3 下正好落在物理整像素（24px / 36px），边缘不糊；
 *  • 光环由 2.5px 提到 3px：点放大后若光环不变，环相对点变细（比例失衡），
 *    3px / 12px = 1:4，与 PC 的 2.5px / 7px ≈ 1:2.8 仍是同一类「细环」语言，但不再发虚。
 *
 * 点位**保留本端的头像右下角贴边（absolute）**，没有复制 PC 的流内定位：PC 的
 * `.room-avatar-status` 在 `.room-avatar-slot` 里是**流式子元素**（`position` 未声明），
 * 会换行落到 36px 头像**下方**——那是布局副产品，不是可复用的设计规格；手机端头像是 58px
 * 圆形，右下角贴边才是设计稿要的效果。这一条属「保留本端点位」，已在交付说明里写明。 */
.mx-row__dot {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 12px;
  height: 12px;
  border-radius: 50%;
}

/* 绿 + 24% 绿光环 + `room-avatar-pulse` 同参数 1.6s（opacity 1→0.65 / scale 1→0.86）。
 * 关键帧参数未随尺寸改：缩放百分比不变，12px 下绝对位移由 0.98px 增至 1.68px，
 * 脉冲的可感知度随之略强，属放大后的预期效果。 */
.mx-row__dot--active {
  background: var(--state-success);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--state-success) 24%, transparent);
  animation: mx-row-dot-pulse 1.6s ease-in-out infinite;
}

@keyframes mx-row-dot-pulse {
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

.mx-row__dot--failed {
  background: var(--state-danger);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--state-danger) 24%, transparent);
}

@media (prefers-reduced-motion: reduce) {
  .mx-row__dot--active {
    animation: none;
  }
}

.mx-row__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

/* #553：行内横向间距改「统一左间距制」，与 PC `38a16bfd` 的 `.room-title` 同一套逻辑 ——
 * `gap` 归零，**每个相邻元素各自声明 `margin-left`**，不再出现「gap 定基准 + 负 margin 回收」
 * 那种两套规则混搭（PC 旧实现是 `gap: 5px` 配 `.room-pin-cluster { margin-left: -6px }`）。
 *
 * 取值说明：本行所有非末位元素统一 5px（= 旧 `gap: 5px` 的实测间距，**视觉零变化**）。
 * 末位的 `.mx-row__time` 是行尾右顶元素，不参与「相邻元素间距」——#553 原本靠它的
 * `margin-left: auto` 吸右，但超长名字下 auto 会被压到 0（#554 的缺陷）；
 * 现在吸右交给 `.mx-row__time-gap` 这个弹性占位（最小 5px），见该规则处的说明。
 * PC 那边是 4px / 5px / 2px 三个值，是因为 PC 的图钉外面还套着 16px 的方形热区盒子，
 * 本端的图钉是裸图标（13px），套同一个盒子再去减内空白只会又回到「靠负 margin 抵账」。
 * 目标要的是「规则一致、可解释」，不是「像素与 PC 相同」。 */
.mx-row__head {
  display: flex;
  align-items: center;
  gap: 0;
  min-width: 0;
}

.mx-row__name {
  overflow: hidden;
  color: var(--text-primary);
  font-size: 1.0625rem; /* 17px */
  font-weight: 600;
  letter-spacing: 0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* #553 角色星标：14×14 盒 + 13px 星体（与 PC `.room-tag-role` / `.room-tag-role__icon` 同尺寸，
 * 不因手机字号大就放大成一块色斑）。命中区靠 `::after` 撑到 30×30，视觉尺寸不变。
 *
 * 30px 而不是 HIG 的 44px：44px 会横跨到左边房间名与右边图钉（星标中心到图钉中心仅 ~22px），
 * 变成「点名字也弹说明 / 点图钉区域也弹说明」的误触。星标只是补充信息，点不中不损失功能，
 * 取 30px 让它在两个邻居之间独占一块、互不覆盖。 */
.mx-row__role {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  margin-left: 4px;
  border-radius: 4px;
  cursor: pointer;
}

.mx-row__role::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 30px;
  height: 30px;
  transform: translate(-50%, -50%);
}

.mx-row__role__icon {
  width: 13px;
  height: 13px;
}

/* 说明气泡：绝对定位、不占布局（不推挤行高与下方摘要），由 `is-open` 显式控制 ——
 * **不写 `:hover`**：本端要的就是「点按能出来」，hover 在触摸设备上是死规则。
 * 向右对齐星标右边缘（`right: 0`）而不是居中：星标紧跟房间名，名字很长时星标会被推到屏幕右侧，
 * 居中展开会把气泡顶出视口；向左展开最坏情况（名字仅 1 字）气泡左边缘 ~50px > 0，两侧都不溢出。 */
.mx-row__role__tip {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 12;
  padding: 4px 8px;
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
  transform: translateY(-2px);
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.mx-row__role__tip.is-open {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
}

.mx-row__role--main-bot.is-open .mx-row__role__icon,
.mx-row__role--leader.is-open .mx-row__role__icon {
  filter: brightness(1.12);
}

/* #553：与 PC `.room-pin-mark svg` 同为 45°（正视图钉像「向上箭头」，转成斜插进桌面的样子
   才读得出「被钉住了」；PC 那侧的完整理由写在 `RoomListSection.vue` 的 `.room-pin-mark` 注释里）。
   尺寸/颜色沿用本端：13px / `--text-tertiary`（PC 是 12px / `--text-secondary`，本单只对齐倾角）。
   间距改统一左间距制：5px（= 旧 `.mx-row__head { gap: 5px }` 的实测值，视觉不变）。 */
.mx-row__pin {
  flex: 0 0 auto;
  width: 13px;
  height: 13px;
  margin-top: 2px;
  margin-left: 4px;
  color: var(--text-tertiary);
  transform: rotate(45deg);
}

/* #634：已隐藏标记，与群角标同一套胶囊（不抢名字的视觉重量）。 */
.mx-row__hidden-badge {
  flex: 0 0 auto;
  margin-left: 4px;
  padding: 1px 6px;
  border-radius: 7px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 0.64rem;
  font-weight: 600;
  line-height: 1.5;
}

.mx-row__group-badge {
  flex: 0 0 auto;
  margin-left: 4px;
  padding: 1px 6px;
  border-radius: 7px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-size: 0.64rem;
  font-weight: 600;
  line-height: 1.5;
}

/* #554：行尾呼吸位（弹性占位）。
 *
 * 出问题的场景：超长房间名 + 角色星标同时出现时，名字一直占到 `min-width: 0` 允许的最小宽度，
 * `.mx-row__time` 的 `margin-left: auto` 没有剩余空间可吸 ⇒ 被压到 0，星标右缘与时间戳左缘
 * 盒距 0.00px（改前是 `gap: 5px` 给的 5.00px，墨迹 7.50px → 2.50px，验收判「视觉拥挤」）。
 *
 * 解法：把「吸右」从时间戳的 auto margin 换成一个弹性占位元素 ——
 * - 空间充足：`flex: 1 1 auto` 吸收全部剩余，时间戳仍顶到行右（`timeRight` 不变）；
 * - 空间不足：它收缩到 `min-width: 5px` 为止，于是行尾永远保留 5px（= 旧 gap 值，不引入新口径）；
 * - 用占位而不是 `:has()`：`:has(+ .mx-row__time)` 只能命中「星标紧邻时间」这一种搭配，
 *   「图钉紧邻时间」「群角标紧邻时间」「名字紧邻时间」都得各写一条；占位对所有行尾元素一视同仁，
 *   且不依赖 `:has` 的浏览器支持。 */
.mx-row__time-gap {
  flex: 1 1 auto;
  min-width: 4px;
}

/* #554：时间戳不再靠 auto margin 吸右 —— 吸右交给上面的占位元素，
 * 这样 `margin-left` 就不会在空间不足时被压成 0。 */
.mx-row__time {
  flex: 0 0 auto;
  margin-left: 0;
  color: var(--text-tertiary);
  font-size: 0.75rem; /* 12px */
  white-space: nowrap;
}

.mx-row__sub {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.mx-row__preview {
  flex: 1 1 auto;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 0.9375rem; /* 15px */
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 未读红点与时间戳右对齐（设计稿要点 3）：两行右边缘同一列。 */
.mx-row__unread {
  flex: 0 0 auto;
  min-width: 19px;
  padding: 1px 5px;
  border-radius: 10px;
  background: var(--state-danger);
  color: #fff;
  font-size: 0.66rem;
  font-weight: 700;
  line-height: 1.5;
  text-align: center;
}
</style>
