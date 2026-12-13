import { computed, ref, toValue, type MaybeRefOrGetter } from 'vue';
import { createTeamRoom } from '../api';
import type { AgentInfo } from '../types';

export function filterCreateRoomCandidates(
  agents: AgentInfo[],
  options?: { includeOperator?: boolean },
): Array<AgentInfo & { id: number }> {
  const includeOperator = options?.includeOperator === true;
  return agents.filter((agent): agent is AgentInfo & { id: number } => {
    if (typeof agent.id !== 'number' || agent.id === 0 || agent.special === 'system') {
      return false;
    }
    if (!includeOperator && agent.id < 0) {
      return false;
    }
    if (!agent.special && String(agent.employ_status ?? '').toUpperCase() === 'OFF_BOARD') {
      return false;
    }
    return true;
  });
}

/**
 * 跨端共享「新建对话/群聊」表单状态与校验（PC 弹窗与手机 BottomSheet 共用）。
 */
export function useCreateRoomForm(options: {
  teamId: MaybeRefOrGetter<number | null>;
  minMembers: number;
  loadingMembers?: MaybeRefOrGetter<boolean>;
  onCreateFailedMessage: () => string;
  onCreated?: (roomName: string, teamId: number) => void | Promise<void>;
}) {
  const roomName = ref('');
  const selectedMemberIds = ref<number[]>([]);
  const submitting = ref(false);
  const errorMessage = ref('');

  const isLoadingMembers = computed(() =>
    options.loadingMembers ? toValue(options.loadingMembers) : false,
  );

  const canSubmit = computed(() =>
    toValue(options.teamId) !== null
    && roomName.value.trim().length > 0
    && selectedMemberIds.value.length >= options.minMembers
    && !submitting.value
    && !isLoadingMembers.value,
  );

  function isSelected(memberId: number): boolean {
    return selectedMemberIds.value.includes(memberId);
  }

  function toggleMember(memberId: number): void {
    selectedMemberIds.value = selectedMemberIds.value.includes(memberId)
      ? selectedMemberIds.value.filter((id) => id !== memberId)
      : [...selectedMemberIds.value, memberId];
  }

  function resetForm(): void {
    roomName.value = '';
    selectedMemberIds.value = [];
    submitting.value = false;
    errorMessage.value = '';
  }

  async function submitCreateRoom(): Promise<string | null> {
    const currentTeamId = toValue(options.teamId);
    if (currentTeamId === null || !canSubmit.value) {
      return null;
    }
    submitting.value = true;
    errorMessage.value = '';
    try {
      const result = await createTeamRoom(currentTeamId, {
        name: roomName.value.trim(),
        agent_ids: [...selectedMemberIds.value],
      });
      await options.onCreated?.(result.room_name, currentTeamId);
      return result.room_name;
    } catch (error) {
      errorMessage.value = options.onCreateFailedMessage();
      console.error('[useCreateRoomForm] create failed', error);
      return null;
    } finally {
      submitting.value = false;
    }
  }

  return {
    roomName,
    selectedMemberIds,
    submitting,
    errorMessage,
    canSubmit,
    isSelected,
    toggleMember,
    resetForm,
    submitCreateRoom,
  };
}
