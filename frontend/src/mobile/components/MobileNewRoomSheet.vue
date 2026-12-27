<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { filterCreateRoomCandidates, useCreateRoomForm } from '../../composables/useCreateRoomForm';
import { displayName } from '../../utils';
import type { AgentInfo } from '../../types';
import MobileBottomSheet from './MobileBottomSheet.vue';

/**
 * 手机端「新建对话」底部弹层（#492 标准 3 的顶栏第 3 项）。
 *
 * 复用 PC 的 `api.createTeamRoom`（`POST /teams/{id}/rooms/create.json`）与相同的 payload
 * `{ name, agent_ids }`——`type` 不传，走后端默认（与 PC `CreateRoomDialog` 一致）。
 * 不新造接口、不改后端。
 *
 * 建完**不在这里直接进聊天页**：房间 id 要等列表重拉后才拿得到，由父组件处理跳转，
 * 这样「列表 → 新建 → 新房间」的数据刷新只发生在列表页一处。
 */
const props = defineProps<{
  teamId: number | null;
  agents: AgentInfo[];
}>();

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'created', roomName: string): void;
}>();

const { t } = useI18n();

const candidates = computed(() =>
  filterCreateRoomCandidates(props.agents, { includeOperator: false }),
);

const {
  roomName: name,
  selectedMemberIds: selectedIds,
  submitting,
  errorMessage,
  canSubmit,
  toggleMember,
  submitCreateRoom,
} = useCreateRoomForm({
  teamId: () => props.teamId,
  minMembers: 1,
  onCreateFailedMessage: () => t('createRoom.createFailed'),
});

async function submit(): Promise<void> {
  const createdName = await submitCreateRoom();
  if (createdName !== null) {
    emit('created', createdName);
  }
}
</script>

<template>
  <MobileBottomSheet :title="t('createRoom.title')" @close="emit('close')">
    <label class="mx-sheet__field">
        <span class="mx-sheet__label">{{ t('createRoom.nameLabel') }}</span>
        <input
          v-model="name"
          class="mx-sheet__input"
          type="text"
          maxlength="64"
          :placeholder="t('createRoom.namePlaceholder')"
          autocomplete="off"
          enterkeyhint="done"
        >
      </label>

      <div class="mx-sheet__field">
        <span class="mx-sheet__label">
          {{ t('createRoom.selectMembers') }}
          <span v-if="selectedIds.length" class="mx-sheet__count">{{ t('createRoom.selectedCount', { count: selectedIds.length }) }}</span>
        </span>
        <p v-if="candidates.length === 0" class="mx-sheet__hint">{{ t('createRoom.noAvailableMembers') }}</p>
        <ul v-else class="mx-sheet__members">
          <li v-for="agent in candidates" :key="agent.id as number">
            <button
              type="button"
              class="mx-sheet__member"
              :class="{ 'mx-sheet__member--selected': selectedIds.includes(agent.id as number) }"
              :aria-pressed="selectedIds.includes(agent.id as number)"
              @click="toggleMember(agent.id as number)"
            >
              <span class="mx-sheet__member-name">{{ displayName(agent) }}</span>
              <svg v-if="selectedIds.includes(agent.id as number)" viewBox="0 0 24 24" class="mx-sheet__check" aria-hidden="true">
                <path d="M5 12.5 10 17l9-9.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </li>
        </ul>
      </div>

      <p v-if="errorMessage" class="mx-sheet__error" role="alert">{{ errorMessage }}</p>

    <button type="button" class="mx-sheet__submit" :disabled="!canSubmit" @click="submit">
      {{ submitting ? t('common.saving') : t('common.create') }}
    </button>
  </MobileBottomSheet>
</template>

<style scoped>
.mx-sheet__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mx-sheet__label {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-secondary);
  font-size: 0.8rem;
}

.mx-sheet__count {
  color: var(--state-info);
  font-size: 0.75rem;
}

.mx-sheet__input {
  height: 42px;
  padding: 0 12px;
  border: 1px solid var(--border-default);
  border-radius: 12px;
  background: var(--surface-input);
  color: var(--text-primary);
  /* 16px 防 iOS 聚焦缩放 */
  font-size: 16px;
  font-family: inherit;
  outline: none;
}

.mx-sheet__input:focus {
  border-color: var(--input-focus-border);
}

.mx-sheet__members {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.mx-sheet__member {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--surface-chip);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 0.84rem;
  -webkit-tap-highlight-color: transparent;
}

.mx-sheet__member--selected {
  border-color: var(--interactive-focus-border);
  background: color-mix(in srgb, var(--interactive-selected) 34%, transparent);
  color: var(--text-primary);
}

.mx-sheet__check {
  width: 14px;
  height: 14px;
  color: var(--state-success);
}

.mx-sheet__hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: 0.82rem;
}

.mx-sheet__error {
  margin: 0;
  color: var(--state-danger);
  font-size: 0.82rem;
}

/*
 * 主按钮配色（#757）。
 *
 * 原写法 `background: var(--state-info)` **实心** + `color: var(--text-on-accent)`：
 * 浅色系正常（#2f6fb2 底 + #fbfbfb 字 5.07:1），深色系 `--state-info` 是亮蓝 #78b8ee、
 * `--text-on-accent` 是近白 #eef6ff → 亮底压近白字只有 **1.95:1**（WCAG AA 要 4.5:1），字发虚。
 *
 * 改法：**底色不动**（仍是整屏唯一一块 info 蓝实心，主次层级一点没丢），只把深色系的
 * **字色**换成墨字 `var(--surface-page)`（深色 #08121e / dark-black #121212，也就是按钮
 * 背后页面那一层的颜色）：实测 深色 1.95 → 8.83:1、dark-black 1.96 → 8.81:1；
 * 浅色系仍用 `--text-on-accent`（浅色 5.07:1 / light-blue 5.1:1，本来就达标）。
 * 这也是 Material 3 深色方案的同一思路：深色底上 primary 是亮色，on-primary 反过来取深色。
 * 不改 `--state-info` / `--text-on-accent` 的全局取值（改动只落在这一条规则上）。
 */
.mx-sheet__submit {
  height: 46px;
  border: 0;
  border-radius: 14px;
  background: var(--state-info);
  color: var(--text-on-accent);
  font-family: inherit;
  font-size: 0.96rem;
  font-weight: 600;
  -webkit-tap-highlight-color: transparent;
}

/* 深色系（与 tokens.css 的深色分支同一口径：`data-theme='light'` 以外都是深色） */
:root:not([data-theme='light']) .mx-sheet__submit {
  color: var(--surface-page);
}

.mx-sheet__submit:disabled {
  opacity: 0.5;
}
</style>
