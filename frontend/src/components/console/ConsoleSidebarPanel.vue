<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useShowAgentChatsPreference } from '../../composables/useRoomListFilter';
import { useTeamAgents, useTeamRooms } from '../../realtime/selectors';
import ConsoleRoomListPanel from './ConsoleRoomListPanel.vue';

const props = defineProps<{
  teamId: number | null;
  loading: boolean;
  currentRoomId: number | null;
  hideAvatars?: boolean;
}>();

const emit = defineEmits<{
  selectRoom: [roomId: number];
  createRoom: [];
  selectAgent: [agentId: number];
}>();

const { t } = useI18n();
const roomSearch = ref('');

const agents = useTeamAgents(() => props.teamId);
const rooms = useTeamRooms(() => props.teamId);

const {
  showAgentChats,
  hiddenAgentChatCount,
  toggleAgentChats,
} = useShowAgentChatsPreference(rooms);

const createDisabled = computed(() => props.loading || !agents.value.length);

/**
 * #594：这个按钮只表达「会话筛选」，**不带任何成员状态**。
 *
 * 原先按钮右上角挂了团队级状态点（`active > 0` 绿点，`v-else-if failed > 0` 红点），title 里也拼了
 * `console.activeAgentsCount` / `console.failedAgentsCount`。三处问题：
 *   ① 语义错位 —— 按钮做的是「显示 / 隐藏 Agent 间对话」，与成员状态没有关系；
 *   ② 作为失败提示不可靠 —— active 优先，只要有成员在跑红点就永远出不来（失败被盖掉）；
 *   ③ 信息重复 —— 「运行中」在顶栏「N 名成员运行中」胶囊（含名单气泡，PC 与手机端都有）里已有正规位置，
 *      失败在成员级也有（私聊条目头像旁 `.room-avatar-status`，#568 起还让失败房上浮）。
 * 所以团队级汇总**不在这里留**（也不另造一处）：按钮只说筛选，title 保留筛选说明 + 已隐藏条数。
 */
const agentChatToggleTitle = computed(() => (
  showAgentChats.value
    ? t('console.hideAgentChats')
    : t('console.showAgentChats', { count: hiddenAgentChatCount.value })
));
</script>

<template>
  <section class="sidebar-card panel console-sidebar-panel">
    <div class="sidebar-toolbar">
      <div class="sidebar-search-box">
        <svg class="sidebar-search-icon" viewBox="0 0 20 20" aria-hidden="true">
          <path
            fill="currentColor"
            d="M8.5 3a5.5 5.5 0 1 0 3.473 9.766l3.63 3.63a.75.75 0 1 0 1.06-1.06l-3.63-3.63A5.5 5.5 0 0 0 8.5 3Zm-4 5.5a4 4 0 1 1 8 0 4 4 0 0 1-8 0Z"
          />
        </svg>
        <input
          v-model="roomSearch"
          type="search"
          class="sidebar-search-input"
          :placeholder="t('console.searchRoomsPlaceholder')"
          :aria-label="t('console.searchRoomsPlaceholder')"
        />
        <button
          v-if="roomSearch"
          type="button"
          class="sidebar-search-clear"
          :aria-label="t('common.clear')"
          @click="roomSearch = ''"
        >
          ×
        </button>
      </div>

      <div class="sidebar-toolbar-actions">
        <!-- 隐藏 Agent 间对话：与手机端顶栏同一形态——**没被隐藏时是普通图标，隐藏时压一道
             灰色斜杠**（不再是「显示中打勾」的反向表达）。斜杠先垫一道面板底色的挖槽，
             否则同色的线压在实心人像上会像图标被切成两半。 -->
        <button
          type="button"
          class="sidebar-icon-button agent-chat-filter-button"
          :aria-pressed="!showAgentChats"
          :aria-label="agentChatToggleTitle"
          :title="agentChatToggleTitle"
          @click="toggleAgentChats"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              fill="currentColor"
              d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5s-3 1.34-3 3 1.34 3 3 3Zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3Zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13Zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5Z"
            />
            <template v-if="!showAgentChats">
              <path class="agent-chat-slash-halo" d="M5 21 19 3" fill="none" stroke-linecap="round" />
              <path class="agent-chat-slash" d="M5 21 19 3" fill="none" stroke-linecap="round" />
            </template>
          </svg>
        </button>

        <button
          type="button"
          class="sidebar-icon-button room-add-button"
          :disabled="createDisabled"
          :aria-label="t('room.newRoom')"
          :title="t('room.newRoom')"
          @click="emit('createRoom')"
        >
          +
        </button>
      </div>
    </div>

    <div class="sidebar-panel-body">
      <ConsoleRoomListPanel
        :team-id="teamId"
        :loading="loading"
        :current-room-id="currentRoomId"
        :search-query="roomSearch"
        :show-agent-chats="showAgentChats"
        :hide-avatars="hideAvatars"
        embedded
        @select-room="emit('selectRoom', $event)"
        @create-room="emit('createRoom')"
        @select-agent="emit('selectAgent', $event)"
      />
    </div>
  </section>
</template>

<style scoped>
.console-sidebar-panel {
  box-shadow: inset 0 0 0 1px var(--panel-border-soft);
  gap: 8px;
}

.sidebar-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border-subtle);
}

.sidebar-search-box {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
}

.sidebar-search-icon {
  position: absolute;
  left: 8px;
  width: 13px;
  height: 13px;
  color: var(--text-secondary);
  pointer-events: none;
}

.sidebar-search-input {
  width: 100%;
  height: 28px;
  padding: 0 24px 0 26px;
  border: 1px solid var(--border-subtle);
  border-radius: 7px;
  background: var(--surface-panel-muted);
  color: var(--text-primary);
  font-size: 0.76rem;
  outline: none;
  transition:
    border-color 120ms ease,
    background 120ms ease;
}

.sidebar-search-input::placeholder {
  color: var(--text-secondary);
}

.sidebar-search-input:focus {
  border-color: var(--interactive-focus-border);
  background: var(--surface-panel);
}

.sidebar-search-input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}

.sidebar-search-clear {
  position: absolute;
  right: 5px;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.85rem;
  line-height: 1;
  cursor: pointer;
}

.sidebar-search-clear:hover {
  background: var(--surface-pill);
  color: var(--text-primary);
}

.sidebar-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: 0 0 auto;
}

.sidebar-icon-button {
  position: relative;
  width: 22px;
  height: 24px;
  flex: 0 0 22px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition:
    background 140ms ease,
    color 140ms ease;
}

.sidebar-icon-button:hover:not(:disabled) {
  background: var(--surface-panel-muted);
  color: var(--text-primary);
}

.sidebar-icon-button.active {
  background: transparent;
  color: var(--text-primary);
}

/* 「隐藏 Agent 间对话」的斜杠（与手机端顶栏同一画法，底色取按钮所在的面板底色）。 */
.agent-chat-slash-halo {
  stroke: var(--surface-panel);
  stroke-width: 4.6px;
}

.agent-chat-slash {
  stroke: currentColor;
  stroke-width: 2px;
}

.sidebar-icon-button:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

.agent-chat-filter-button svg {
  width: 15px;
  height: 15px;
}

.room-add-button {
  font-size: 1rem;
  font-weight: 500;
  line-height: 1;
}

.sidebar-panel-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  margin: 0 -8px 0 -6px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.sidebar-panel-body > * {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}
</style>
