<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { resumeAgent } from '../../api';
import { showGlobalSuccessToast } from '../../appUiState';
import { useConsoleMessageScroll } from '../../composables/useConsoleMessageScroll';
import { useRoomChatController } from '../../composables/useRoomChatController';
import { displayName, findDepartmentPath, findDepartmentPathByDept, isDepartmentLeader, isTeamMainBot } from '../../utils';
import { OPERATOR_MEMBER_ID, canOperatorComposeInRoom, resolveComposerNotice } from '../../utils/composerAccess';
import ChatPanel from '../chat/ChatPanel.vue';
import { resolveMessageTailKey } from '../chat/messageTail';
import RoomSettingsDialog from './RoomSettingsDialog.vue';
import type {
  AgentInfo,
  DeptTreeNode,
  MessageInfo,
  RoleTemplateSummary,
  RoomMemberProfile,
  RoomState,
} from '../../types';

const props = defineProps<{
  currentRoom: RoomState | null;
  agents: AgentInfo[];
  deptTree: DeptTreeNode | null;
  roleTemplates: RoleTemplateSummary[];
  messages: MessageInfo[];
  hasMoreHistory: boolean;
  loadingOlderMessages: boolean;
  errorMessage: string;
  reloadingMessages: boolean;
  teamEnabled: boolean;
  /** #527：当前团队 ID（图片上传与内容拉取都要它）。 */
  teamId?: number | null;
}>();

const emit = defineEmits<{
  updateError: [value: string];
  clickWorkingAgent: [agentId: number];
  clickAgent: [agentId: number];
  loadOlderMessages: [];
  roomUpdated: [];
}>();

const messageViewport = useTemplateRef('messageViewport');
const draft = defineModel<string>('draft', { default: '' });

const {
  bindMessageScrollListener,
  scrollMessagesToBottom,
  cleanupMessageScroll,
} = useConsoleMessageScroll(messageViewport);
const { t } = useI18n();
const roomSettingsOpen = ref(false);
const resumingAgentId = ref<number | null>(null);

async function handleResumeAgent(agentId: number): Promise<void> {
  if (resumingAgentId.value === agentId) {
    return;
  }
  resumingAgentId.value = agentId;
  try {
    await resumeAgent(agentId);
    showGlobalSuccessToast(t('agent.resumeSuccess'));
  } catch (error) {
    console.error(error);
  } finally {
    if (resumingAgentId.value === agentId) {
      resumingAgentId.value = null;
    }
  }
}

/**
 * 是否能发言 / 输入区提示：判定与文案口径在 `utils/composerAccess`（#630，与手机端
 * `MobileChatPage` 共用同一份），这里只把 props 接进去。
 */
const canOperatorCompose = computed(() => canOperatorComposeInRoom(props.currentRoom));
/** #716：撤回只在控制房可用（Operator 与某个 Agent 的一对一控制房）。 */
const isControlRoom = computed(() => props.currentRoom?.tags?.includes('CONTROL') ?? false);

const composerNotice = computed(() => resolveComposerNotice({
  teamEnabled: props.teamEnabled,
  room: props.currentRoom,
  t: (key) => t(key),
}));

function isDeptRoom(room: RoomState | null): boolean {
  return Boolean(room && Array.isArray(room.tags) && room.tags.includes('DEPT'));
}

function parseDeptIdFromBizId(bizId: string | null | undefined): number | null {
  const matched = String(bizId ?? '').match(/^DEPT:(\d+)$/);
  if (!matched) {
    return null;
  }

  const deptId = Number(matched[1]);
  return Number.isFinite(deptId) ? deptId : null;
}

function findDeptNodeById(tree: DeptTreeNode | null, deptId: number): DeptTreeNode | null {
  if (!tree) {
    return null;
  }
  if (tree.id === deptId) {
    return tree;
  }
  for (const child of tree.children) {
    const matched = findDeptNodeById(child, deptId);
    if (matched) {
      return matched;
    }
  }
  return null;
}

function findDeptNodeByName(tree: DeptTreeNode | null, deptName: string): DeptTreeNode | null {
  if (!tree) {
    return null;
  }
  if (tree.name === deptName) {
    return tree;
  }
  for (const child of tree.children) {
    const matched = findDeptNodeByName(child, deptName);
    if (matched) {
      return matched;
    }
  }
  return null;
}

const currentDeptLeaderId = computed<number | null>(() => {
  const room = props.currentRoom;
  if (!room || !isDeptRoom(room)) {
    return null;
  }

  const deptId = parseDeptIdFromBizId(room.biz_id);
  const deptNode = deptId !== null
    ? findDeptNodeById(props.deptTree, deptId)
    : findDeptNodeByName(props.deptTree, room.room_name);
  if (!deptNode || typeof deptNode.manager_id !== 'number') {
    return null;
  }
  return deptNode.manager_id;
});

const memberProfiles = computed<RoomMemberProfile[]>(() => {
  if (!props.currentRoom) {
    return [];
  }

  const agentMap = new Map(props.agents.map((agent) => [agent.id, agent]));
  const templateMap = new Map(props.roleTemplates.map((template) => [template.id, displayName(template)]));
  const memberAgents: AgentInfo[] = [];

  for (const agentId of props.currentRoom.agents) {
    const agent = agentMap.get(agentId);
    if (agent) {
      memberAgents.push(agent);
    }
  }

  return memberAgents.map((agent) => {
    const templateName = agent.role_template_id ? (templateMap.get(agent.role_template_id) ?? null) : null;
    return {
      id: agent.id as number,
      name: agent.name,
      i18n: agent.i18n,
      employee_number: typeof agent.employee_number === 'number' ? agent.employee_number : null,
      role_template_name: templateName,
      is_leader: agent.id === currentDeptLeaderId.value,
    };
  });
});

const controlAgentMeta = computed(() => {
  const room = props.currentRoom;
  if (!room) {
    return null;
  }

  if (isDeptRoom(room)) {
    const deptId = parseDeptIdFromBizId(room.biz_id);
    const departmentPath = findDepartmentPathByDept(props.deptTree, deptId, room.room_name)?.join(' / ') ?? null;
    return {
      roleName: t('room.deptGroup'),
      departmentPath,
    };
  }

  if (room.room_type !== 'private' || !room.agents.includes(OPERATOR_MEMBER_ID)) {
    return null;
  }

  const aiMembers = memberProfiles.value.filter((member) => member.id > 0);
  if (aiMembers.length !== 1) {
    return null;
  }

  const target = aiMembers[0];
  const departmentPath = findDepartmentPath(props.deptTree, target.id)?.join(' / ') ?? null;
  const roleName = target.role_template_name ?? null;
  const roleBadge = isTeamMainBot(props.deptTree, target.id)
    ? { kind: 'main-bot' as const, label: t('agent.mainBot') }
    : isDepartmentLeader(props.deptTree, target.id)
      ? { kind: 'leader' as const, label: t('agent.deptMainBot') }
      : null;
  if (!departmentPath && !roleName && !roleBadge) {
    return null;
  }
  return {
    departmentPath,
    roleName,
    roleBadge,
  };
});

const {
  imageAttachments,
  canSendMessage,
  imageNotice,
  escalatingMessageIds,
  handleAddImages,
  handleRemoveImage,
  handleRetryImage,
  handleImageDropUnsupported,
  handleSubmit,
  handleEscalateMessage,
  recallingMessageIds,
  handleRecallMessage,
} = useRoomChatController({
  teamId: () => props.teamId,
  roomId: () => props.currentRoom?.room_id ?? null,
  draft,
  canCompose: canOperatorCompose,
  t: (key, params) => t(key, params ?? {}),
  sendFailedMessage: () => '消息发送失败。',
  onError: (msg) => emit('updateError', msg),
  canRecall: () => isControlRoom.value,
  findMessage: (dbId) => props.messages.find((item) => item.db_id === dbId) ?? null,
});

function openRoomSettings(): void {
  if (!props.currentRoom) {
    return;
  }
  roomSettingsOpen.value = true;
}

function closeRoomSettings(): void {
  roomSettingsOpen.value = false;
}

function handleRoomUpdated(): void {
  emit('roomUpdated');
}

watch(
  () => props.currentRoom?.room_id ?? null,
  async () => {
    await nextTick();
    bindMessageScrollListener();
    await scrollMessagesToBottom();
  },
);

/**
 * #610：末尾来了新消息（收到或自己发出）就滚到底，**不再看「用户是不是在底部」**。
 *
 * 触发源从 `messages.length` 换成「末尾消息标识」：长度变大还可能是向上 prepend 了更早历史，
 * 那种情况视口必须保持原位（由 `MessageStream` 的 prepend anchor 负责），绝不能跳到底部。
 * 末尾没换人 = 不是新消息 ⇒ 这里什么都不用做。
 */
const messagesTailKey = computed(() => resolveMessageTailKey(props.messages));

watch(messagesTailKey, async (tailKey) => {
  await nextTick();
  bindMessageScrollListener();
  if (tailKey === null) {
    return;
  }
  await scrollMessagesToBottom();
});

onMounted(() => {
  bindMessageScrollListener();
});

onBeforeUnmount(() => {
  cleanupMessageScroll();
});
</script>

<template>
  <div ref="messageViewport" class="console-chat-panel">
    <ChatPanel
      :current-room="currentRoom"
      :member-profiles="memberProfiles"
      :agents="agents"
      :control-agent-meta="controlAgentMeta"
      :messages="messages"
      :has-more-history="hasMoreHistory"
      :loading-older-messages="loadingOlderMessages"
      :error-message="errorMessage"
      :reloading-messages="reloadingMessages"
      :draft="draft"
      :composer-notice="composerNotice"
      :team-id="props.teamId ?? null"
      :image-attachments="imageAttachments.items.value"
      :can-send="canSendMessage"
      :image-notice="imageNotice"
      :escalating-message-ids="escalatingMessageIds"
      :can-recall="isControlRoom"
      :recalling-message-ids="recallingMessageIds"
      :resuming-control-agent="resumingAgentId !== null && Boolean(currentRoom?.agents.includes(resumingAgentId))"
      @update-draft="draft = $event"
      @submit="handleSubmit"
      @click-agent="emit('clickAgent', $event)"
      @click-working-agent="emit('clickWorkingAgent', $event)"
      @resume-agent="handleResumeAgent"
      @load-older-messages="emit('loadOlderMessages')"
      @escalate-message="handleEscalateMessage"
      @recall-message="handleRecallMessage"
      @open-room-settings="openRoomSettings"
      @add-images="handleAddImages"
      @remove-image="handleRemoveImage"
      @retry-image="handleRetryImage"
      @image-drop-unsupported="handleImageDropUnsupported"
    />
    <RoomSettingsDialog
      :open="roomSettingsOpen"
      :room="currentRoom"
      @close="closeRoomSettings"
      @updated="handleRoomUpdated"
    />
  </div>
</template>

<style scoped>
.console-chat-panel {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  height: 100%;
  width: 100%;
  display: flex;
}

.console-chat-panel > * {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  height: 100%;
  width: 100%;
}
</style>
