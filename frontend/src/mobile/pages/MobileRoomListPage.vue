<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import MobileNewRoomSheet from '../components/MobileNewRoomSheet.vue';
import MobilePullRefresh from '../components/MobilePullRefresh.vue';
import MobileRoomRow from '../components/MobileRoomRow.vue';
import MobileTopBar from '../components/MobileTopBar.vue';
import { useKeyboardViewport } from '../composables/useKeyboardViewport';
import { useLastOpenedRoom } from '../composables/useLastOpenedRoom';
import { usePullToRefresh } from '../composables/usePullToRefresh';
import { useMobileRuntime } from '../composables/useMobileRuntime';
import { filterCreateRoomCandidates } from '../../composables/useCreateRoomForm';
import {
  filterAndSortRooms,
  filterOnboardAgents,
  useShowAgentChatsPreference,
} from '../../composables/useRoomListFilter';
import { getAgentControlRoom } from '../../api/agents';
import { placeholderAgentIdOf } from '../../realtime/roomOrdering';
import { useTeamAgentsWithDepartmentPath, useTeamRooms } from '../../realtime/selectors';
import { loadDeptTree, loadTeamRooms } from '../../realtime/runtimeActions';
import { displayName } from '../../utils';
import { teams } from '../../teamStore';
import type { RoomState } from '../../types';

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
          />
        </li>
      </ul>
    </div>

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

/* 选中行是卡片（内缩 + 圆角），它自己就是分隔符，不画细线。 */
.mx-rooms > li:has(.mx-row--active)::after {
  display: none;
}
</style>
