import { computed, ref, toValue, type MaybeRefOrGetter } from 'vue';
import { moveTeamRoomPin, setTeamRoomPinned } from '../api/rooms';
import { applyPinnedChange, sortRoomsForSidebar } from '../realtime/roomOrdering';
import { seedTeamRooms } from '../realtime/runtimeStore';
import type { AgentInfo, RoomState } from '../types';
import { matchesRoomQuery } from '../utils/roomDisplay';
import { useLocalStorageState } from './useLocalStorageState';

export const SHOW_AGENT_CHATS_STORAGE_KEY = 'console-show-agent-chats';

export function isHumanParticipatingRoom(room: Pick<RoomState, 'agents'>): boolean {
  return room.agents.includes(-1);
}

export function filterOnboardAgents(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter(
    (agent) => !agent.special && String(agent.employ_status ?? '').toUpperCase() !== 'OFF_BOARD',
  );
}

export function useShowAgentChatsPreference(rooms: MaybeRefOrGetter<RoomState[]>) {
  const storage = useLocalStorageState<boolean>(SHOW_AGENT_CHATS_STORAGE_KEY, {
    parse: (raw) => (raw === 'true' ? true : raw === 'false' ? false : null),
  });
  const showAgentChats = ref(storage.read() ?? true);

  const hiddenAgentChatCount = computed(() =>
    toValue(rooms).filter((room) => !isHumanParticipatingRoom(room)).length,
  );

  function toggleAgentChats(): void {
    showAgentChats.value = !showAgentChats.value;
    storage.write(showAgentChats.value);
  }

  return {
    showAgentChats,
    hiddenAgentChatCount,
    toggleAgentChats,
  };
}

export function filterTeamRooms(
  rooms: RoomState[],
  options: { searchQuery?: string; showAgentChats?: boolean },
): RoomState[] {
  const needle = (options.searchQuery ?? '').trim().toLowerCase();
  const includeAgentChats = options.showAgentChats !== false;
  return rooms.filter((room) => {
    if (!includeAgentChats && !isHumanParticipatingRoom(room)) {
      return false;
    }
    return matchesRoomQuery(room, needle);
  });
}

export function filterAndSortRooms(
  rooms: RoomState[],
  agents: AgentInfo[],
  options: { searchQuery?: string; showAgentChats?: boolean },
): RoomState[] {
  return sortRoomsForSidebar(filterTeamRooms(rooms, options), agents);
}

export function useRoomPinActions(
  teamId: MaybeRefOrGetter<number | null>,
  rooms: MaybeRefOrGetter<RoomState[]>,
) {
  async function handleTogglePin(roomId: number, pinned: boolean): Promise<void> {
    const currentTeamId = toValue(teamId);
    if (currentTeamId === null) {
      return;
    }
    try {
      const result = await setTeamRoomPinned(currentTeamId, roomId, pinned);
      seedTeamRooms(currentTeamId, applyPinnedChange(toValue(rooms), roomId, result.pin_order));
    } catch {
      // requestJson 统一弹出全局错误提示
    }
  }

  async function handleMovePin(roomId: number, toIndex: number): Promise<void> {
    const currentTeamId = toValue(teamId);
    if (currentTeamId === null) {
      return;
    }
    try {
      const result = await moveTeamRoomPin(currentTeamId, roomId, toIndex);
      seedTeamRooms(currentTeamId, applyPinnedChange(toValue(rooms), roomId, result.pin_order));
    } catch {
      // requestJson 统一弹出全局错误提示
    }
  }

  return {
    handleTogglePin,
    handleMovePin,
  };
}
