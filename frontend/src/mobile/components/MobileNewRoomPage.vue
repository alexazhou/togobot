<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentAvatarUrl } from '../../avatar';
import { filterCreateRoomCandidates, useCreateRoomForm } from '../../composables/useCreateRoomForm';
import { loadRoleTemplates } from '../../realtime/runtimeActions';
import { useRoleTemplates } from '../../realtime/selectors';
import { displayName } from '../../utils';
import type { AgentInfo } from '../../types';
import MobileBackButton from './MobileBackButton.vue';
import SettingsSection from './settings/SettingsSection.vue';

/**
 * 手机端「新建聊天室」独立配置页（对齐 PC `CreateRoomDialog`）：
 * - 包含人类操作者（`includeOperator: true`）；
 * - 成员以 iOS 列表行展示头像、名字、角色/类型与勾选状态；
 * - 复用 `api.createTeamRoom`（由 `useCreateRoomForm` 统一处理）。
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
const roleTemplates = useRoleTemplates();

onMounted(() => {
  void loadRoleTemplates().catch(() => undefined);
});

const roleTemplateNameMap = computed<Record<number, string>>(() =>
  Object.fromEntries(roleTemplates.value.map((template) => [template.id, displayName(template)])),
);

const candidates = computed(() =>
  filterCreateRoomCandidates(props.agents, { includeOperator: true }).map((agent) => ({
    id: agent.id as number,
    name: displayName(agent),
    avatarName: agent.name,
    subtitle: agent.special === 'operator'
      ? t('createRoom.operator')
      : agent.special === 'system'
        ? t('createRoom.systemSender')
        : ((agent.role_template_id ? roleTemplateNameMap.value[agent.role_template_id] : null) || t('createRoom.noRole')),
  })),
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

const membersSectionTitle = computed(() =>
  selectedIds.value.length > 0
    ? `${t('createRoom.selectMembers')} · ${t('createRoom.selectedCount', { count: selectedIds.value.length })}`
    : t('createRoom.selectMembers'),
);

async function submit(): Promise<void> {
  const createdName = await submitCreateRoom();
  if (createdName !== null) {
    emit('created', createdName);
  }
}
</script>

<template>
  <section class="mx-page mx-page--detail" data-test="mx-new-room-page">
    <header class="mx-page__header mx-page__header--detail">
      <MobileBackButton data-test="mx-new-room-back" @click="emit('close')" />
      <div class="mx-page__title-block">
        <h1 class="mx-page__title mx-page__title--detail">{{ t('createRoom.title') }}</h1>
      </div>
    </header>

    <div class="mx-page__body mx-new-room__body">
      <SettingsSection :title="t('createRoom.nameLabel')">
        <div class="mx-panel-block">
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('createRoom.nameLabel') }}</span>
            <input
              v-model="name"
              class="mx-kv-row__input mx-new-room__input"
              data-test="mx-new-room-name"
              type="text"
              maxlength="64"
              :placeholder="t('createRoom.namePlaceholder')"
              autocomplete="off"
              enterkeyhint="done"
            >
          </label>
        </div>
      </SettingsSection>

      <SettingsSection :title="membersSectionTitle">
        <div class="mx-panel-block">
          <p v-if="candidates.length === 0" class="mx-empty">{{ t('createRoom.noAvailableMembers') }}</p>
          <button
            v-for="member in candidates"
            v-else
            :key="member.id"
            type="button"
            class="mx-new-room__member"
            :class="{ 'is-selected': selectedIds.includes(member.id) }"
            :aria-pressed="selectedIds.includes(member.id)"
            :data-test="`mx-new-room-member-${member.id}`"
            @click="toggleMember(member.id)"
          >
            <img
              class="mx-new-room__avatar"
              :src="getAgentAvatarUrl(member.avatarName)"
              :alt="member.name"
              loading="lazy"
            >
            <span class="mx-new-room__member-text">
              <span class="mx-new-room__member-name">{{ member.name }}</span>
              <span class="mx-new-room__member-sub">{{ member.subtitle }}</span>
            </span>
            <span class="mx-new-room__check" aria-hidden="true">
              {{ selectedIds.includes(member.id) ? '✓' : '' }}
            </span>
          </button>
        </div>
      </SettingsSection>

      <p v-if="errorMessage" class="mx-inline-error" role="alert">{{ errorMessage }}</p>

      <SettingsSection>
        <div class="mx-panel-block">
          <button
            type="button"
            class="mx-cell-action mx-cell-action--primary"
            data-test="mx-new-room-submit"
            :disabled="!canSubmit"
            @click="submit"
          >
            {{ submitting ? t('common.saving') : t('common.create') }}
          </button>
        </div>
      </SettingsSection>
    </div>
  </section>
</template>

<style scoped>
.mx-new-room__body {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 14px 12px 28px;
}

.mx-new-room__input {
  font-size: 1rem;
}

.mx-new-room__member {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 54px;
  padding: 9px 14px;
  border: 0;
  border-top: 1px solid var(--border-subtle);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-new-room__member:first-child {
  border-top: 0;
}

.mx-new-room__member:active {
  background: var(--surface-panel-muted);
}

.mx-new-room__member.is-selected {
  background: color-mix(in srgb, var(--state-info) 6%, transparent);
}

.mx-new-room__avatar {
  flex: 0 0 auto;
  width: 36px;
  height: 36px;
  padding: 2px 2px 0;
  box-sizing: border-box;
  border-radius: 50%;
  background: var(--surface-panel-muted);
  object-fit: contain;
  object-position: center bottom;
}

.mx-new-room__member-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mx-new-room__member-name {
  color: var(--text-primary);
  font-size: 0.94rem;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mx-new-room__member-sub {
  color: var(--text-tertiary);
  font-size: 0.78rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mx-new-room__check {
  flex: 0 0 auto;
  width: 22px;
  text-align: center;
  color: var(--state-info);
  font-size: 1rem;
  font-weight: 700;
}
</style>
