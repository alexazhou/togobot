import { computed, ref, toValue, type MaybeRefOrGetter } from 'vue';
import { deleteTeamRoom, moveTeamRoomPin, setTeamRoomHidden, setTeamRoomPinned } from '../api/rooms';
import { showGlobalSuccessToast } from '../appUiState';
import { t } from '../i18n';
import { appendMemberPlaceholderRooms, isOnboardAgent } from '../realtime/memberPlaceholderRooms';
import { applyHiddenChange, applyPinnedChange, sortRoomsForSidebar } from '../realtime/roomOrdering';
import { seedTeamRooms } from '../realtime/runtimeStore';
import type { AgentInfo, RoomState } from '../types';
import { matchesRoomQuery, type RoomOwnerAgent } from '../utils/roomDisplay';
import { useLocalStorageState } from './useLocalStorageState';

export const SHOW_AGENT_CHATS_STORAGE_KEY = 'console-show-agent-chats';

export function isHumanParticipatingRoom(room: Pick<RoomState, 'agents'>): boolean {
  return room.agents.includes(-1);
}

export function filterOnboardAgents(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter(isOnboardAgent);
}

const showAgentChatsStorage = useLocalStorageState<boolean>(SHOW_AGENT_CHATS_STORAGE_KEY, {
  parse: (raw) => (raw === 'true' ? true : raw === 'false' ? false : null),
});
const sharedShowAgentChats = ref<boolean>(showAgentChatsStorage.read() ?? true);

export function useShowAgentChatsPreference(rooms: MaybeRefOrGetter<RoomState[]>) {
  // 每次挂载调用时与 localStorage 同步一次，确保跨端/测试直接改写 storage 后能读到最新值，
  // 同时同页面内多个组件共享同一份 ref 以便实时联动。
  sharedShowAgentChats.value = showAgentChatsStorage.read() ?? true;

  const hiddenAgentChatCount = computed(() =>
    toValue(rooms).filter((room) => !isHumanParticipatingRoom(room)).length,
  );

  function toggleAgentChats(): void {
    sharedShowAgentChats.value = !sharedShowAgentChats.value;
    showAgentChatsStorage.write(sharedShowAgentChats.value);
  }

  return {
    showAgentChats: sharedShowAgentChats,
    hiddenAgentChatCount,
    toggleAgentChats,
  };
}

export function filterTeamRooms(
  rooms: RoomState[],
  options: { searchQuery?: string; showAgentChats?: boolean; agents?: readonly RoomOwnerAgent[] },
): RoomState[] {
  const needle = (options.searchQuery ?? '').trim().toLowerCase();
  const includeAgentChats = options.showAgentChats !== false;
  return rooms.filter((room) => {
    if (!includeAgentChats && !isHumanParticipatingRoom(room)) {
      return false;
    }
    // #634：用户主动「不显示该聊天」的房间平时不进列表（隐藏前先过滤，排序段自然也就带不出来）；
    // 但**搜索态（needle 非空）放开**，否则隐藏后就没法靠搜索找回了。hidden 缺省 / 非 true 按显示算。
    if (room.hidden === true && needle === '') {
      return false;
    }
    // #623：搜索与展示同口径 —— 控制房按所属 agent 的 display_name 匹配。
    return matchesRoomQuery(room, needle, options.agents);
  });
}

/**
 * #568：侧栏列表 = 「真实房间 + 成员占位条目」→ 过滤 → 三段排序。
 *
 * 占位条目（没有控制房的在职成员）在**过滤前**合成：拿过滤后的列表去补，会把
 * 「被搜索词筛掉的真控制房」误判成「没有控制房」而多出重复条目。
 * 占位条目带 Operator（`agents: [-1, agentId]`）⇒ 与真控制房一样不受「显示 Agent 间对话」开关隐藏。
 */
export function filterAndSortRooms(
  rooms: RoomState[],
  agents: AgentInfo[],
  options: { searchQuery?: string; showAgentChats?: boolean },
): RoomState[] {
  const withPlaceholders = appendMemberPlaceholderRooms(rooms, agents);
  return sortRoomsForSidebar(
    filterTeamRooms(withPlaceholders, { ...options, agents }),
    agents,
  );
}

export function useRoomHideActions(
  teamId: MaybeRefOrGetter<number | null>,
  rooms: MaybeRefOrGetter<RoomState[]>,
) {
  /**
   * #634：设置 / 解除「不显示该聊天」。返回是否成功 —— 调用方据此决定「点选隐藏房后要不要继续进房」。
   * 失败时 `requestJson` 已弹全局错误提示，这里只回 false，不静默假装成功。
   */
  async function handleSetHidden(roomId: number, hidden: boolean): Promise<boolean> {
    const currentTeamId = toValue(teamId);
    if (currentTeamId === null) {
      return false;
    }
    try {
      const result = await setTeamRoomHidden(currentTeamId, roomId, hidden);
      seedTeamRooms(currentTeamId, applyHiddenChange(toValue(rooms), roomId, result.hidden));
      if (result.hidden) {
        showGlobalSuccessToast(t('room.hideSuccess'), 3600);
      }
      return true;
    } catch {
      // requestJson 统一弹出全局错误提示
      return false;
    }
  }

  return { handleSetHidden };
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

export function useRoomDeleteActions(
  teamId: MaybeRefOrGetter<number | null>,
  rooms: MaybeRefOrGetter<RoomState[]>,
) {
  async function handleDeleteRoom(roomId: number): Promise<boolean> {
    const currentTeamId = toValue(teamId);
    if (currentTeamId === null) {
      return false;
    }
    try {
      await deleteTeamRoom(currentTeamId, roomId);
      seedTeamRooms(
        currentTeamId,
        toValue(rooms).filter((room) => room.room_id !== roomId),
      );
      showGlobalSuccessToast(t('room.deleteSuccess'));
      return true;
    } catch {
      // requestJson 统一弹出全局错误提示
      return false;
    }
  }

  return { handleDeleteRoom };
}
