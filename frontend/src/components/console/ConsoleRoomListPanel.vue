<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentControlRoom } from '../../api/agents';
import { filterAndSortRooms, useRoomDeleteActions, useRoomHideActions, useRoomPinActions } from '../../composables/useRoomListFilter';
import { loadTeamRooms } from '../../realtime/runtimeActions';
import { useTeamAgentsWithDepartmentPath, useTeamRooms } from '../../realtime/selectors';
import RoomListSection from './RoomListSection.vue';

const emit = defineEmits<{
  selectRoom: [roomId: number];
  createRoom: [];
  selectAgent: [agentId: number];
}>();

const props = defineProps<{
  teamId: number | null;
  loading: boolean;
  currentRoomId: number | null;
  embedded?: boolean;
  searchQuery?: string;
  showAgentChats?: boolean;
  hideAvatars?: boolean;
}>();

const { t } = useI18n();
const rooms = useTeamRooms(() => props.teamId);
const agents = useTeamAgentsWithDepartmentPath(() => props.teamId);
const createDisabled = computed(() => props.loading || !agents.value.length);
const sortedRooms = computed(() =>
  filterAndSortRooms(rooms.value, agents.value, {
    searchQuery: props.searchQuery,
    showAgentChats: props.showAgentChats,
  }),
);

const { handleTogglePin, handleMovePin } = useRoomPinActions(() => props.teamId, rooms);
const { handleSetHidden } = useRoomHideActions(() => props.teamId, rooms);
const { handleDeleteRoom } = useRoomDeleteActions(() => props.teamId, rooms);

/**
 * #634：点选房间。若这间房是「不显示」状态（只可能在搜索态里被点到），**先解除隐藏再选中** ——
 * 走的是普通点选这条路，用户不必再多点一次「重新显示」。解除失败也照常选中进房：
 * 全局错误提示已由 `requestJson` 弹出，别让一次失败把进房也拦住。
 */
async function handleSelectRoom(roomId: number): Promise<void> {
  const room = rooms.value.find((item) => item.room_id === roomId);
  if (room?.hidden === true) {
    await handleSetHidden(roomId, false);
  }
  emit('selectRoom', roomId);
}

/**
 * #568：点了「没有控制房的在职成员」占位条目 —— 懒创建它的控制房再选中。
 *
 * 顺序不能反：先 `getAgentControlRoom`（服务端创建/返回 room_id）→ 再 `loadTeamRooms`
 * 把真控制房写进 store（占位条目随之消失，同屏不会出现两条）→ 最后才 `selectRoom`。
 * `pendingAgentId` 期间该行压暗并拦点击（防连点）；失败由 `requestJson` 弹全局错误提示，
 * 这里只负责把加载态放掉。
 */
const pendingAgentId = ref<number | null>(null);

async function handleSelectPlaceholder(agentId: number): Promise<void> {
  const teamId = props.teamId;
  if (teamId === null || pendingAgentId.value !== null) {
    return;
  }
  pendingAgentId.value = agentId;
  try {
    const { room_id } = await getAgentControlRoom(agentId);
    await loadTeamRooms(teamId);
    emit('selectRoom', room_id);
  } catch {
    // requestJson 统一弹出全局错误提示
  } finally {
    pendingAgentId.value = null;
  }
}

const emptyText = computed(() => (
  (props.searchQuery ?? '').trim() ? t('console.noMatchingRooms') : undefined
));
</script>

<template>
  <div class="console-panel">
    <RoomListSection
      :loading="loading"
      :rooms="sortedRooms"
      :agents="agents"
      :current-room-id="currentRoomId"
      :create-disabled="createDisabled"
      :embedded="embedded"
      :empty-text="emptyText"
      :pending-agent-id="pendingAgentId"
      :hide-avatars="hideAvatars"
      @select-room="handleSelectRoom"
      @select-placeholder="handleSelectPlaceholder"
      @create-room="emit('createRoom')"
      @select-agent="emit('selectAgent', $event)"
      @toggle-pin="handleTogglePin"
      @move-pin="handleMovePin"
      @set-room-hidden="handleSetHidden"
      @delete-room="handleDeleteRoom"
    />
  </div>
</template>

<style scoped>
.console-panel {
  min-height: 0;
  min-width: 0;
  display: flex;
}

.console-panel > * {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  height: 100%;
  width: 100%;
}
</style>
