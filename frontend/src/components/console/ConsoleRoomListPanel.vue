<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { filterAndSortRooms, useRoomPinActions } from '../../composables/useRoomListFilter';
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
      @select-room="emit('selectRoom', $event)"
      @create-room="emit('createRoom')"
      @select-agent="emit('selectAgent', $event)"
      @toggle-pin="handleTogglePin"
      @move-pin="handleMovePin"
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
