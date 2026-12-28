<script setup lang="ts">
import '../theme/legacy-aliases.css';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import AgentActivityDialog from '../components/agent/AgentActivityDialog.vue';
import ConsoleAgentListPanel from '../components/console/ConsoleAgentListPanel.vue';
import ConsoleChatPanel from '../components/console/ConsoleChatPanel.vue';
import ConsoleRoomListPanel from '../components/console/ConsoleRoomListPanel.vue';
import ConsoleSidebarPanel from '../components/console/ConsoleSidebarPanel.vue';
import ConsoleTaskBoardView from '../components/console/tasks/ConsoleTaskBoardView.vue';
import CreateRoomDialog from '../components/console/CreateRoomDialog.vue';
import { useAgentActivityDialogState } from '../composables/useAgentActivityDialogState';
import { useConsoleRuntimeState } from '../composables/useConsoleRuntimeState';
import { useWsReconnectRefresh } from '../composables/useRoomChatController';
import { COMPACT_SIDEBAR_WIDTH, EXPANDED_SIDEBAR_WIDTH, useSidebarWidth } from '../composables/useSidebarWidth';
import { loadDeptTree, loadRoleTemplates } from '../realtime/runtimeActions';
import { getAgentControlRoom } from '../api';
import { useDeptTree, useRoleTemplates } from '../realtime/selectors';
import { findTeamById } from '../teamStore';
import { displayName } from '../utils';
import { roomDisplayName } from '../utils/roomDisplay';

type MobileSheetTab = 'rooms' | 'agents';
type ConsoleMainView = 'chat' | 'tasks';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();

const loading = ref(true);
const reloadingMessages = ref(false);
const errorMessage = ref('');
const createRoomDialogOpen = ref(false);
const isMobileLayout = ref(false);
const mobileSheetOpen = ref(false);
const mobileSheetTab = ref<MobileSheetTab>('rooms');
const runtimeRefreshToken = ref(0);

const teamId = computed(() => Number(route.params.teamId));
const routeRoomId = computed<number | null>(() => {
  const raw = route.params.roomId;
  if (typeof raw !== 'string') {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
});
const currentTeam = computed(() => findTeamById(teamId.value));
const currentTeamLabel = computed(() => (
  currentTeam.value ? displayName(currentTeam.value) : t('topbar.selectTeam')
));
const currentConsoleView = computed<ConsoleMainView>(() => (route.query.view === 'tasks' ? 'tasks' : 'chat'));
const isTasksView = computed(() => currentConsoleView.value === 'tasks');

/**
 * 任务视图全宽展示，聊天面板**不卸载**（`v-show`）：选中房间与消息列表状态都留在原组件里，
 * 切回对话不需要重新拉一遍。
 *
 * 滚动位置单独存取一次：`v-show` 只是 `display: none`，隐藏期间 `scrollTop` 读不到真实值，
 * 而新消息到达时的 `scrollMessagesToBottom` 也会把隐藏容器写坏 ⇒ 离开前记下偏移，
 * 回来后写回并**补发一次 `scroll` 事件**，让消息流的「是否跟随最新」重新按真实位置判定
 * （否则用户明明停在历史中间，回来一有新消息就被拽到底部）。
 */
const chatPaneRef = ref<HTMLElement | null>(null);
const {
  sidebarWidth,
  isResizing: isResizingSidebar,
  hideAvatars: hideSidebarAvatars,
  startResize: startSidebarResize,
  toggleCompact: toggleSidebarCompact,
  handleSplitterKeydown,
} = useSidebarWidth();

const workspaceGridStyle = computed(() => (
  isMobileLayout.value || isTasksView.value
    ? undefined
    : { '--console-sidebar-width': `${sidebarWidth.value}px` }
));
let chatStreamScrollTop = 0;

function messageStreamEl(): HTMLElement | null {
  const el = chatPaneRef.value?.querySelector('.message-stream');
  return el instanceof HTMLElement ? el : null;
}

watch(currentConsoleView, async (view, previous) => {
  if (view === previous) {
    return;
  }
  if (view === 'tasks') {
    chatStreamScrollTop = messageStreamEl()?.scrollTop ?? 0;
    return;
  }
  await nextTick();
  const stream = messageStreamEl();
  if (!stream) {
    return;
  }
  stream.scrollTop = chatStreamScrollTop;
  stream.dispatchEvent(new Event('scroll'));
});

async function navigateToRoom(roomId: number, replace = false): Promise<void> {
  const method = replace ? router.replace : router.push;
  await method({
    name: 'console',
    params: { teamId: teamId.value, roomId },
  });
}

const {
  agents,
  currentRoom,
  hasMoreHistory,
  loadingOlderMessages,
  messages,
  rooms,
  selectedRoomId,
  clearSelectedRoom,
  refreshRuntimeState,
  loadRoomMessages: loadRuntimeRoomMessages,
  loadOlderMessages,
  clearRuntimeContext,
} = useConsoleRuntimeState({
  teamId,
  routeRoomId,
  navigateToRoom,
});
const deptTree = useDeptTree(teamId);
const roleTemplates = useRoleTemplates();
const {
  open: agentDetailOpen,
  selectedAgentId,
  selectedAgentName,
  selectedAgentAvatarSeed,
  selectedAgentStatus,
  selectedAgentTemplateName,
  openAgent,
  closeAgentDetail,
} = useAgentActivityDialogState(agents, roleTemplates);

async function handleNavigateToChat(agentId: number): Promise<void> {
  try {
    const { room_id } = await getAgentControlRoom(agentId);
    closeAgentDetail();
    await navigateToRoom(room_id);
  } catch (error) {
    errorMessage.value = String(error);
    console.error(error);
  }
}

const mobileRoomLabel = computed(() => (
  currentConsoleView.value === 'tasks'
    ? t('console.viewTasks')
    : currentRoom.value
    ? roomDisplayName(currentRoom.value, agents.value)
    : t('chat.noRoom')
));
const mobileRoomStatusLabel = computed(() => (
  currentConsoleView.value === 'tasks'
    ? t('console.taskTreeEyebrow')
    : currentRoom.value?.state === 'scheduling' ? t('chat.active') : t('chat.idle')
));
const mobileSheetTitle = computed(() => (
  mobileSheetTab.value === 'rooms' ? t('room.chatRooms') : t('agent.teamMembersLabel')
));

function openMobileSheet(tab: MobileSheetTab): void {
  if (!isMobileLayout.value) {
    return;
  }

  mobileSheetTab.value = tab;
  mobileSheetOpen.value = true;
}

function closeMobileSheet(): void {
  mobileSheetOpen.value = false;
}

async function loadRoomMessages(
  roomId: number,
  options?: { force?: boolean; replaceRoute?: boolean; syncRoute?: boolean },
): Promise<void> {
  if (!options?.force && selectedRoomId.value === roomId) {
    return;
  }

  reloadingMessages.value = true;
  errorMessage.value = '';

  try {
    await loadRuntimeRoomMessages(roomId, options);
  } catch (error) {
    errorMessage.value = t('console.loadFailed');
    console.error(error);
  } finally {
    reloadingMessages.value = false;
  }
}

async function refreshAll(): Promise<void> {
  if (!currentTeam.value) {
    return;
  }

  loading.value = true;
  errorMessage.value = '';

  try {
    const [{ rooms: nextRooms }] = await Promise.all([
      refreshRuntimeState(),
      loadRoleTemplates(),
      loadDeptTree(teamId.value),
    ]);

    const fallbackRoomId = nextRooms[0]?.room_id ?? null;
    const targetRoomId =
      routeRoomId.value && nextRooms.some((room) => room.room_id === routeRoomId.value)
        ? routeRoomId.value
        : fallbackRoomId;

    if (targetRoomId !== null) {
      await loadRoomMessages(targetRoomId, {
        force: true,
        replaceRoute: routeRoomId.value !== targetRoomId,
        syncRoute: true,
      });
    } else {
      clearSelectedRoom();
    }

    runtimeRefreshToken.value += 1;
  } catch (error) {
    errorMessage.value = t('console.connectFailed');
    console.error(error);
  } finally {
    loading.value = false;
  }
}

function openCreateRoomDialog(): void {
  if (loading.value || !currentTeam.value) {
    return;
  }

  closeMobileSheet();
  createRoomDialogOpen.value = true;
}

function closeCreateRoomDialog(): void {
  createRoomDialogOpen.value = false;
}

async function handleSelectRoom(roomId: number): Promise<void> {
  await loadRoomMessages(roomId, { force: true });
  closeMobileSheet();
}

function handleSelectAgent(agentId: number): void {
  closeMobileSheet();
  openAgent(agentId);
}

watch(
  () => currentTeam.value?.name,
  (teamName, previousTeamName) => {
    if (!teamName || teamName === previousTeamName) {
      return;
    }
    refreshAll().catch(console.error);
  },
);

watch(
  () => routeRoomId.value,
  (roomId) => {
    if (roomId === null || roomId === selectedRoomId.value) {
      return;
    }
    if (!rooms.value.some((room) => room.room_id === roomId)) {
      return;
    }
    loadRoomMessages(roomId, { force: true, syncRoute: false }).catch(console.error);
  },
);

useWsReconnectRefresh(
  () => Boolean(currentTeam.value),
  () => {
    refreshAll().catch(console.error);
  },
);

onMounted(async () => {
  if (currentTeam.value) {
    await refreshAll();
  }
});

onBeforeUnmount(() => {
  clearRuntimeContext();
});
</script>

<template>
  <div
    class="workspace-grid"
    :class="{
      'workspace-grid-mobile': isMobileLayout,
      'workspace-grid-tasks': isTasksView,
      'workspace-grid-resizing': isResizingSidebar,
    }"
    :style="workspaceGridStyle"
  >
    <div v-if="!isMobileLayout && !isTasksView" class="left-stack">
      <ConsoleSidebarPanel
        :team-id="teamId"
        :loading="loading"
        :current-room-id="selectedRoomId"
        :hide-avatars="hideSidebarAvatars"
        @select-room="handleSelectRoom"
        @create-room="openCreateRoomDialog"
        @select-agent="openAgent"
      />
    </div>

    <div
      v-if="!isMobileLayout && !isTasksView"
      class="workspace-splitter"
      role="separator"
      aria-orientation="vertical"
      :aria-valuenow="sidebarWidth"
      :aria-valuemin="COMPACT_SIDEBAR_WIDTH"
      :aria-valuemax="EXPANDED_SIDEBAR_WIDTH"
      tabindex="0"
      data-testid="workspace-splitter"
      @pointerdown="startSidebarResize"
      @dblclick="toggleSidebarCompact"
      @keydown="handleSplitterKeydown"
    >
      <span class="workspace-splitter__handle" aria-hidden="true"></span>
    </div>

    <div ref="chatPaneRef" class="chat-pane" :class="{ 'chat-pane-mobile': isMobileLayout }">
      <div class="chat-pane-shell">
        <section v-if="isMobileLayout" class="mobile-console-bar panel">
          <button type="button" class="mobile-room-chip" @click="openMobileSheet('rooms')">
            <span class="mobile-room-chip__eyebrow">{{ currentTeamLabel }}</span>
            <strong>{{ mobileRoomLabel }}</strong>
            <span class="mobile-room-chip__meta">
              <span>
                {{
                  currentConsoleView === 'tasks'
                    ? t('console.taskTreeEyebrow')
                    : currentRoom
                      ? t('room.membersCount', { count: currentRoom.agents.length })
                      : t('console.mobileSelectRoom')
                }}
              </span>
              <span v-if="currentConsoleView === 'tasks' || currentRoom">{{ mobileRoomStatusLabel }}</span>
            </span>
          </button>

          <div class="mobile-console-actions">
            <button
              type="button"
              class="mobile-console-action"
              :class="{ active: mobileSheetOpen && mobileSheetTab === 'rooms' }"
              @click="openMobileSheet('rooms')"
            >
              <span>{{ t('room.chatRooms') }}</span>
              <strong>{{ rooms.length }}</strong>
            </button>
            <button
              type="button"
              class="mobile-console-action"
              :class="{ active: mobileSheetOpen && mobileSheetTab === 'agents' }"
              @click="openMobileSheet('agents')"
            >
              <span>{{ t('agent.teamMembersLabel') }}</span>
              <strong>{{ agents.length }}</strong>
            </button>
          </div>
        </section>

        <ConsoleChatPanel
          v-show="!isTasksView"
          :current-room="currentRoom"
          :agents="agents"
          :dept-tree="deptTree"
          :role-templates="roleTemplates"
          :messages="messages"
          :has-more-history="hasMoreHistory"
          :loading-older-messages="loadingOlderMessages"
          :error-message="errorMessage"
          :reloading-messages="reloadingMessages"
          :team-enabled="currentTeam?.enabled ?? true"
          :team-id="teamId"
          @update-error="errorMessage = $event"
          @click-agent="openAgent"
          @click-working-agent="openAgent"
          @load-older-messages="loadOlderMessages().catch(console.error)"
          @room-updated="refreshAll().catch(console.error)"
        />

        <ConsoleTaskBoardView
          v-if="isTasksView"
          :team-id="teamId"
          :active="isTasksView"
          :agents="agents"
          :refresh-token="runtimeRefreshToken"
          :agent-dialog-open="agentDetailOpen"
          @open-agent="openAgent"
        />
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="isMobileLayout && mobileSheetOpen"
        class="mobile-console-sheet-backdrop"
        @click.self="closeMobileSheet"
      >
        <section class="mobile-console-sheet panel">
          <span class="mobile-console-sheet__grabber" aria-hidden="true"></span>
          <div class="mobile-console-sheet__head">
            <div class="mobile-console-sheet__title-wrap">
              <p class="mobile-console-sheet__eyebrow">{{ currentTeamLabel }}</p>
              <h2>{{ mobileSheetTitle }}</h2>
            </div>
            <button type="button" class="mobile-console-sheet__close" @click="closeMobileSheet">
              {{ t('common.close') }}
            </button>
          </div>

          <div class="mobile-console-sheet__tabs">
            <button
              type="button"
              class="mobile-console-sheet__tab"
              :class="{ active: mobileSheetTab === 'rooms' }"
              @click="mobileSheetTab = 'rooms'"
            >
              <span>{{ t('room.chatRooms') }}</span>
              <strong>{{ rooms.length }}</strong>
            </button>
            <button
              type="button"
              class="mobile-console-sheet__tab"
              :class="{ active: mobileSheetTab === 'agents' }"
              @click="mobileSheetTab = 'agents'"
            >
              <span>{{ t('agent.teamMembersLabel') }}</span>
              <strong>{{ agents.length }}</strong>
            </button>
          </div>

          <div class="mobile-console-sheet__body">
            <ConsoleRoomListPanel
              v-if="mobileSheetTab === 'rooms'"
              :team-id="teamId"
              :loading="loading"
              :current-room-id="selectedRoomId"
              @select-room="handleSelectRoom"
              @create-room="openCreateRoomDialog"
              @select-agent="handleSelectAgent"
            />

            <ConsoleAgentListPanel
              v-else
              :team-id="teamId"
              @select-agent="handleSelectAgent"
            />
          </div>
        </section>
      </div>
    </Teleport>

    <CreateRoomDialog :open="createRoomDialogOpen" @close="closeCreateRoomDialog" />

    <AgentActivityDialog
      :open="agentDetailOpen"
      :agent-id="selectedAgentId"
      :agent-name="selectedAgentName"
      :agent-avatar-seed="selectedAgentAvatarSeed"
      :agent-status="selectedAgentStatus"
      :role-template-name="selectedAgentTemplateName"
      @close="closeAgentDetail"
      @navigate-to-chat="handleNavigateToChat"
    />
  </div>
</template>

<style scoped>
.workspace-grid {
  display: grid;
  grid-template-columns: var(--console-sidebar-width, 280px) 8px minmax(0, 1fr);
  gap: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.workspace-grid-resizing {
  user-select: none;
  cursor: col-resize;
}

.workspace-splitter {
  width: 8px;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: col-resize;
  touch-action: none;
  outline: none;
}

.workspace-splitter__handle {
  width: 2px;
  height: 36px;
  border-radius: 999px;
  background: transparent;
  transition:
    background 140ms ease,
    height 140ms ease;
}

.workspace-splitter:hover .workspace-splitter__handle,
.workspace-splitter:focus-visible .workspace-splitter__handle,
.workspace-grid-resizing .workspace-splitter__handle {
  height: 56px;
  background: color-mix(in srgb, var(--text-secondary) 42%, transparent);
}

/* 任务视图：隐藏左侧对话列表，主区全宽展示。 */
.workspace-grid-tasks {
  grid-template-columns: minmax(0, 1fr);
}

.left-stack {
  display: flex;
  min-height: 0;
  min-width: 0;
  height: 100%;
}

.left-stack > * {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

.chat-pane {
  min-height: 0;
  min-width: 0;
  height: 100%;
  display: flex;
  overflow: hidden;
}

.chat-pane-shell {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.chat-pane-shell > :last-child {
  flex: 1 1 auto;
  min-height: 0;
}

.mobile-console-bar {
  display: none;
}

.mobile-console-sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 58;
  display: none;
}

html.bp-layout-narrow .workspace-grid {
  grid-template-columns: 1fr;
  grid-template-rows: minmax(280px, 38vh) minmax(0, 1fr);
  gap: 8px;
}

html.bp-layout-narrow .workspace-splitter {
  display: none;
}

html.bp-layout-narrow .left-stack {
  min-height: 0;
}

html.bp-console-mobile .workspace-grid,
html.bp-console-mobile .workspace-grid-mobile {
  grid-template-columns: 1fr;
  grid-template-rows: minmax(0, 1fr);
  gap: 8px;
  height: 100%;
  min-height: 100%;
  overflow: hidden;
}

html.bp-console-mobile .chat-pane-mobile {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

html.bp-console-mobile .chat-pane-shell {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  height: 100%;
  min-height: 0;
  gap: 6px;
}

html.bp-console-mobile .chat-pane-shell > :last-child {
  min-height: 0;
}

html.bp-console-mobile .mobile-console-bar {
  display: grid;
  gap: 8px;
  padding: 8px;
  border-radius: 16px;
  border-color: color-mix(in srgb, var(--interactive-focus-border) 16%, var(--border-default) 84%);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--surface-panel) 92%, var(--surface-pill) 8%), color-mix(in srgb, var(--surface-panel) 96%, black 4%));
}

html.bp-console-mobile .mobile-room-chip,
html.bp-console-mobile .mobile-console-action,
html.bp-console-mobile .mobile-console-sheet__tab,
html.bp-console-mobile .mobile-console-sheet__close {
  appearance: none;
}

html.bp-console-mobile .mobile-room-chip {
  width: 100%;
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--interactive-focus-border) 18%, var(--border-default) 82%);
  border-radius: 14px;
  background:
    linear-gradient(145deg, color-mix(in srgb, var(--surface-overlay) 94%, var(--surface-pill) 6%), color-mix(in srgb, var(--surface-panel) 96%, black 4%));
  color: inherit;
  text-align: left;
  box-shadow: 0 8px 20px rgba(3, 14, 24, 0.1);
}

html.bp-console-mobile .mobile-room-chip__eyebrow,
html.bp-console-mobile .mobile-console-sheet__eyebrow {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.68rem;
  letter-spacing: 0.08em;
}

html.bp-console-mobile .mobile-room-chip strong {
  color: var(--text-primary);
  font-size: 0.98rem;
  line-height: 1.2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

html.bp-console-mobile .mobile-room-chip__meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
  color: var(--text-secondary);
  font-size: 0.72rem;
}

html.bp-console-mobile .mobile-console-actions,
html.bp-console-mobile .mobile-console-sheet__tabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

html.bp-console-mobile .mobile-console-action,
html.bp-console-mobile .mobile-console-sheet__tab {
  min-height: 44px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 12px;
  border: 1px solid color-mix(in srgb, var(--border-default) 82%, transparent);
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-panel-muted) 74%, var(--surface-panel) 26%);
  color: var(--text-secondary);
  cursor: pointer;
  transition:
    border-color 0.18s ease,
    background 0.18s ease,
    color 0.18s ease,
    transform 0.18s ease;
}

html.bp-console-mobile .mobile-console-action strong,
html.bp-console-mobile .mobile-console-sheet__tab strong {
  color: var(--text-primary);
  font-size: 0.96rem;
  line-height: 1;
}

html.bp-console-mobile .mobile-console-action.active,
html.bp-console-mobile .mobile-console-action:hover,
html.bp-console-mobile .mobile-console-sheet__tab.active {
  border-color: color-mix(in srgb, var(--interactive-focus-border) 44%, var(--border-default) 56%);
  background: color-mix(in srgb, var(--interactive-selected) 74%, var(--surface-panel) 26%);
  color: var(--text-primary);
  transform: translateY(-1px);
}

html.bp-console-mobile .mobile-console-sheet-backdrop {
  display: flex;
  align-items: flex-end;
  padding: 12px;
  background: rgba(4, 12, 20, 0.42);
  backdrop-filter: blur(10px);
}

html.bp-console-mobile .mobile-console-sheet {
  width: min(100%, 760px);
  max-height: min(76vh, 720px);
  margin: 0 auto;
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  gap: 12px;
  padding: 12px 12px calc(14px + env(safe-area-inset-bottom, 0px));
  border-radius: 24px 24px 18px 18px;
  border-color: color-mix(in srgb, var(--interactive-focus-border) 18%, var(--border-default) 82%);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--surface-overlay) 94%, var(--surface-pill) 6%), color-mix(in srgb, var(--surface-panel) 92%, black 8%));
  box-shadow: 0 22px 54px rgba(4, 14, 24, 0.3);
  overflow: hidden;
  animation: mobile-sheet-rise 0.22s ease-out;
}

html.bp-console-mobile .mobile-console-sheet__grabber {
  width: 46px;
  height: 5px;
  margin: 0 auto;
  border-radius: 999px;
  background: color-mix(in srgb, var(--border-default) 50%, transparent);
}

html.bp-console-mobile .mobile-console-sheet__head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
}

html.bp-console-mobile .mobile-console-sheet__title-wrap {
  min-width: 0;
}

html.bp-console-mobile .mobile-console-sheet__title-wrap h2 {
  margin: 4px 0 0;
  color: var(--text-primary);
  font-size: 1.08rem;
  line-height: 1.2;
}

html.bp-console-mobile .mobile-console-sheet__close {
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: color-mix(in srgb, var(--surface-pill) 88%, var(--surface-panel) 12%);
  color: var(--text-secondary);
  min-height: 34px;
  padding: 0 13px;
  cursor: pointer;
}

html.bp-console-mobile .mobile-console-sheet__close:hover {
  border-color: var(--interactive-focus-border);
  color: var(--text-primary);
}

html.bp-console-mobile .mobile-console-sheet__body {
  min-height: 0;
  overflow: hidden;
}

html.bp-console-mobile .mobile-console-sheet__body > * {
  height: 100%;
}

html.bp-compact .mobile-room-chip__meta {
  flex-wrap: wrap;
  justify-content: flex-start;
}

html.bp-compact .mobile-console-sheet-backdrop {
  padding: 0;
  align-items: flex-end;
}

html.bp-compact .mobile-console-sheet {
  width: 100%;
  max-height: min(80vh, 780px);
  border-radius: 22px 22px 0 0;
  padding-left: 10px;
  padding-right: 10px;
}

html.bp-console-short .workspace-grid,
html.bp-console-short .workspace-grid-mobile {
  gap: 4px;
}

html.bp-console-short .chat-pane-shell {
  gap: 6px;
}

html.bp-console-short .mobile-console-bar {
  gap: 0;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
}

html.bp-console-short .mobile-room-chip {
  display: none;
}

html.bp-console-short .mobile-console-actions {
  gap: 4px;
}

html.bp-console-short .mobile-console-action {
  min-height: 34px;
  padding: 0 8px;
  border-radius: 9px;
  font-size: 0.76rem;
}

html.bp-console-short .mobile-console-action strong {
  font-size: 0.88rem;
}

@keyframes mobile-sheet-rise {
  from {
    opacity: 0;
    transform: translateY(18px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>
