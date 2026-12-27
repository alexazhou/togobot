<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { getDeptTree } from '../../api';
import { useSettingsTeamDetailState } from '../../composables/useSettingsTeamDetailState';
import { useSettingsTeamMutations } from '../../composables/useSettingsTeamMutations';
import { useTeamSummaries } from '../../composables/useTeamSummaries';
import { loadTeams, teams, teamsLoadFailed } from '../../teamStore';
import { displayName } from '../../utils';
import TeamInfoCard from '../team/TeamInfoCard.vue';
import TeamTreeEditor from '../team/TeamTreeEditor.vue';
import ConfirmDialog from '../ui/ConfirmDialog.vue';
import ToggleSwitch from '../ui/ToggleSwitch.vue';
import UiTag from '../ui/UiTag.vue';
import ClearDataChoiceDialog from './ClearDataChoiceDialog.vue';
import SettingsBreadcrumb from './SettingsBreadcrumb.vue';
import TeamCreateSection from './TeamCreateSection.vue';
import type { DeptTreeNode, TeamDetail } from '../../types';
import type { SettingsBreadcrumbItem } from './types';

/**
 * 团队设置段（#399 阶段三-A）：团队列表 + 详情 + 新建流程 + 全部确认弹窗都自持。
 *
 * 页面只负责「布局与导航」：路由段切换、面包屑、返回；因此这里只向页面要两样东西：
 *   - `breadcrumbItems`（页面按路由算好的面包屑）
 *   - `detailTeamId`（页面从 URL query 解析出来的团队详情 id；本组件不自己解析 URL）
 * 并反向 `v-model:selected-team-detail` 交出团队详情对象——页面拿它**只为面包屑显示团队名**。
 */
const props = defineProps<{
  breadcrumbItems: SettingsBreadcrumbItem[];
  detailTeamId: number | null;
}>();

const selectedTeamDetail = defineModel<TeamDetail | null>('selectedTeamDetail', { default: null });

const emit = defineEmits<{
  navigateBreadcrumb: [key: string];
  openTeamDetail: [teamId: number];
  clearTeamDetail: [];
}>();

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const teamId = computed(() => Number(route.params.teamId));
const deptTree = ref<DeptTreeNode | null>(null);
const isCreatingTeam = ref(false);

const { loadTeamSummaries, teamSummaries } = useTeamSummaries(teams);

const teamListLoadFailed = teamsLoadFailed;
const enabledTeams = computed(() => teams.value.filter((team) => team.enabled));
const disabledTeams = computed(() => teams.value.filter((team) => !team.enabled));
const teamGroups = computed(() => [
  { key: 'enabled', title: t('settings.teams.enabledGroup'), items: enabledTeams.value, disabled: false },
  { key: 'disabled', title: t('settings.teams.disabledGroup'), items: disabledTeams.value, disabled: true },
].filter((group) => group.items.length > 0));

const {
  clearSelectedTeamDetail,
  handleTeamTreeSaved,
  hasTeamInfoChanges,
  isSavingTeamInfo,
  loadSelectedTeamDetail,
  resetTeamInfoDraft,
  saveTeamInfo,
  teamInfoDraft,
  teamInfoStatus,
} = useSettingsTeamDetailState({
  // 本组件只在 `teams` 段挂载：段切走即卸载（页面用 v-if 编排，无 v-show / keep-alive）
  currentSectionId: computed(() => 'teams'),
  detailTeamId: computed(() => props.detailTeamId),
  selectedTeamDetail,
  teams,
  loadTeams,
  loadTeamSummaries,
  t,
});

async function loadFullTeamDetail(targetTeamId: number | null): Promise<void> {
  await loadSelectedTeamDetail(targetTeamId);
  if (targetTeamId !== null) {
    try {
      deptTree.value = await getDeptTree(targetTeamId);
    } catch (error) {
      console.error(error);
      deptTree.value = null;
    }
  } else {
    deptTree.value = null;
  }
}

const {
  closeTeamClearDataConfirm,
  closeTeamDeleteConfirm,
  closeTeamToggleConfirm,
  confirmClearAgentData,
  confirmClearTeamData,
  confirmDeleteTeam,
  confirmTeamToggle,
  requestClearTeamData,
  requestDeleteSelectedTeam,
  requestTeamEnabledToggle,
  teamClearDataConfirm,
  teamDeleteConfirm,
  teamEnabledPending,
  teamToggleConfirm,
  updateTeamEnabledState,
} = useSettingsTeamMutations({
  teamId,
  teams,
  selectedTeamDetail,
  loadTeams,
  loadTeamSummaries,
  loadSelectedTeamDetail: loadFullTeamDetail,
  clearSelectedTeamDetail,
  router,
  t,
});

watch(
  () => props.detailTeamId,
  (targetTeamId) => {
    if (targetTeamId === null) {
      deptTree.value = null;
      return;
    }
    getDeptTree(targetTeamId)
      .then((tree) => {
        deptTree.value = tree;
      })
      .catch((error) => {
        console.error(error);
        deptTree.value = null;
      });
  },
  { immediate: true },
);

function openCreateTeam(): void {
  isCreatingTeam.value = true;
}

function handleTeamCreated(createdTeamId: number): void {
  isCreatingTeam.value = false;
  void loadTeams();
  emit('openTeamDetail', createdTeamId);
}

function handleCreateTeamCancel(): void {
  isCreatingTeam.value = false;
}

const createTeamBreadcrumbItems = computed<SettingsBreadcrumbItem[]>(() => [
  { key: 'settings', label: t('settings.title'), current: false },
  { key: 'teams', label: t('settings.nav.teams'), current: false },
  { key: 'create', label: t('settings.teams.newTeam'), current: true },
]);

function handleCreateTeamBreadcrumbNavigate(key: string): void {
  if (key === 'teams' || key === 'settings') {
    handleCreateTeamCancel();
  }
}

function handleDisableTeamForEdit(targetTeamId: number): void {
  void updateTeamEnabledState(targetTeamId, false);
}

function formatDateTime(value: string): string {
  if (!value) {
    return t('common.unknown');
  }

  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    return value.replace('T', ' ').split('.')[0];
  }

  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}
</script>

<template>
  <TeamCreateSection
    v-if="isCreatingTeam"
    :breadcrumb-items="createTeamBreadcrumbItems"
    @navigate-breadcrumb="handleCreateTeamBreadcrumbNavigate"
    @created="handleTeamCreated"
    @cancel="handleCreateTeamCancel"
  />

  <section v-else id="teams" class="config-section">
    <SettingsBreadcrumb :items="breadcrumbItems" @navigate="emit('navigateBreadcrumb', $event)" />

    <template v-if="selectedTeamDetail">
      <div class="team-detail-head team-detail-head--compact">
        <div class="team-detail-actions">
          <ToggleSwitch
            :checked="selectedTeamDetail.enabled"
            :disabled="teamEnabledPending[selectedTeamDetail.id]"
            :label="teamEnabledPending[selectedTeamDetail.id]
              ? t('settings.teams.switching')
              : (selectedTeamDetail.enabled ? t('settings.teams.enabled') : t('settings.teams.disabled'))"
            @toggle="requestTeamEnabledToggle(selectedTeamDetail.id, $event)"
          />
        </div>
      </div>

      <div class="team-detail-stack">
        <TeamInfoCard
          :name="teamInfoDraft.name"
          :working-directory="teamInfoDraft.workingDirectory"
          :slogan="teamInfoDraft.slogan"
          :rules="teamInfoDraft.rules"
          :editable-name="true"
          :show-working-directory="true"
          @update:name="teamInfoDraft.name = $event"
          @update:working-directory="teamInfoDraft.workingDirectory = $event"
          @update:slogan="teamInfoDraft.slogan = $event"
          @update:rules="teamInfoDraft.rules = $event"
        >
          <template #actions>
            <span v-if="teamInfoStatus" class="team-detail-status">{{ teamInfoStatus }}</span>
            <button
              v-if="hasTeamInfoChanges"
              type="button"
              class="secondary-button team-info-action-button team-info-action-button--compact"
              :disabled="isSavingTeamInfo"
              @click="resetTeamInfoDraft"
            >
              {{ t('settings.teams.reset') }}
            </button>
            <button
              type="button"
              class="secondary-button team-info-action-button"
              :disabled="!hasTeamInfoChanges || isSavingTeamInfo"
              @click="saveTeamInfo"
            >
              {{ isSavingTeamInfo ? t('settings.teams.saving') : t('settings.teams.saveBtn') }}
            </button>
          </template>
        </TeamInfoCard>

        <TeamTreeEditor
          :team-id="selectedTeamDetail.id"
          :team-name="selectedTeamDetail.name"
          :team-enabled="selectedTeamDetail.enabled"
          @saved="handleTeamTreeSaved"
          @disable-team="handleDisableTeamForEdit"
        />

        <div class="team-detail-danger-actions">
          <button type="button" class="secondary-button team-delete-button" @click="requestDeleteSelectedTeam">
            {{ t('settings.teams.deleteTeam') }}
          </button>
          <button type="button" class="secondary-button team-delete-button" @click="requestClearTeamData">
            {{ t('settings.teams.clearData') }}
          </button>
        </div>
      </div>
    </template>

    <div v-else class="teams-grid">
      <div class="section-head section-head--compact teams-list-head">
        <button type="button" class="secondary-button" @click="openCreateTeam">{{ t('settings.teams.newTeam') }}</button>
      </div>
      <section v-for="group in teamGroups" :key="group.key" class="team-group">
        <div class="team-group-head">
          <span class="team-group-title">{{ group.title }}</span>
          <span class="team-group-count">{{ t('settings.teams.count', { count: group.items.length }) }}</span>
        </div>
        <div class="team-group-grid">
          <article
            v-for="team in group.items"
            :key="team.id"
            class="team-card"
            :class="{ 'team-card--disabled': group.disabled }"
          >
            <div class="team-card-head">
              <div class="team-card-title-group">
                <strong>{{ displayName(team) }}</strong>
                <span class="team-card-id">#{{ team.id }}</span>
              </div>
              <ToggleSwitch
                :checked="team.enabled"
                :disabled="teamEnabledPending[team.id]"
                :label="teamEnabledPending[team.id] ? t('settings.teams.switching') : (team.enabled ? t('settings.teams.enabled') : t('settings.teams.disabled'))"
                @toggle="requestTeamEnabledToggle(team.id, $event)"
              />
            </div>
            <div class="team-summary-row">
              <UiTag size="sm" :tone="team.enabled ? 'default' : 'muted'" class="team-summary-ui">{{ t('settings.teams.memberCount', { count: teamSummaries[team.id]?.activeMemberCount ?? 0 }) }}</UiTag>
              <UiTag size="sm" :tone="team.enabled ? 'default' : 'muted'" class="team-summary-ui">{{ t('settings.teams.deptCount', { count: teamSummaries[team.id]?.deptCount ?? 0 }) }}</UiTag>
              <UiTag size="sm" :tone="team.enabled ? 'default' : 'muted'" class="team-summary-ui">{{ t('settings.teams.roomCount', { count: teamSummaries[team.id]?.roomCount ?? 0 }) }}</UiTag>
              <UiTag size="sm" :tone="team.enabled ? 'default' : 'muted'" class="team-summary-ui">{{ t('settings.teams.hierarchyCount', { count: teamSummaries[team.id]?.hierarchyLevelCount ?? 0 }) }}</UiTag>
              <UiTag
                v-if="(teamSummaries[team.id]?.offBoardMemberCount ?? 0) > 0"
                size="sm"
                :tone="team.enabled ? 'default' : 'muted'"
                class="team-summary-ui"
              >
                {{ t('settings.teams.offboardCount', { count: teamSummaries[team.id]?.offBoardMemberCount ?? 0 }) }}
              </UiTag>
            </div>
            <div class="team-card-footer">
              <span class="team-last-active">{{ t('settings.teams.lastActive', { time: formatDateTime(team.updated_at) }) }}</span>
              <div class="team-card-actions">
                <button type="button" class="ghost-button" @click="emit('openTeamDetail', team.id)">{{ t('settings.teams.viewDetail') }}</button>
              </div>
            </div>
          </article>
        </div>
      </section>

      <article v-if="teamListLoadFailed" class="empty-card">
        <strong>{{ t('settings.teams.loadFailed') }}</strong>
        <p>{{ t('settings.teams.loadFailedMsg') }}</p>
      </article>

      <article v-else-if="teams.length === 0" class="empty-card">
        <strong>{{ t('settings.teams.noTeams') }}</strong>
        <p>{{ t('settings.teams.noTeamsMsg') }}</p>
      </article>
    </div>
  </section>

  <ConfirmDialog
    :open="teamToggleConfirm.open"
    :title="teamToggleConfirm.enabled ? t('settings.page.toggleEnableTitle') : t('settings.page.toggleDisableTitle')"
    :message="teamToggleConfirm.enabled
      ? t('settings.page.toggleEnableMsg', { name: teamToggleConfirm.teamName })
      : t('settings.page.toggleDisableMsg', { name: teamToggleConfirm.teamName })"
    :confirm-label="teamToggleConfirm.enabled ? t('settings.page.toggleEnableBtn') : t('settings.page.toggleDisableBtn')"
    @close="closeTeamToggleConfirm"
    @confirm="confirmTeamToggle"
  />

  <ConfirmDialog
    :open="teamDeleteConfirm.open"
    :title="t('settings.page.deleteTitle')"
    :message="t('settings.page.deleteMsg')"
    :confirm-label="t('settings.page.deleteBtn')"
    danger
    @close="closeTeamDeleteConfirm"
    @confirm="confirmDeleteTeam"
  />

  <ClearDataChoiceDialog
    :open="teamClearDataConfirm.open"
    :team-name="teamClearDataConfirm.teamName"
    :members="selectedTeamDetail?.members || []"
    :dept-tree="deptTree"
    @close="closeTeamClearDataConfirm"
    @clear-team-data="confirmClearTeamData"
    @clear-agent-data="confirmClearAgentData"
  />
</template>

<style scoped>
.team-card,
.empty-card {
  border: 1px solid var(--panel-border);
  border-radius: 10px;
  background: var(--panel-bg);
}

.config-section {
  padding: 12px 0 0;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.section-head,
.team-detail-head {
  margin-bottom: 8px;
}

.section-head--compact,
.team-detail-head--compact {
  justify-content: flex-end;
}

.teams-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 14px;
  margin-top: 8px;
}

.teams-list-head {
  margin-bottom: 2px;
}

.team-group {
  display: grid;
  gap: 8px;
}

.team-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 2px 0;
}

.team-group-title {
  color: var(--text-strong);
  font-size: 0.82rem;
  font-weight: 700;
}

.team-group-count {
  color: var(--settings-card-hint-text);
  font-size: 0.68rem;
}

.team-group-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 10px;
}

.team-detail-head {
  margin-top: 4px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.team-detail-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 6px;
}

.team-detail-status {
  color: var(--muted);
  font-size: 0.72rem;
}

.team-detail-stack {
  display: grid;
  grid-template-columns: 1fr;
  gap: 10px;
  margin-top: 10px;
  min-height: 0;
  align-items: start;
}

.team-detail-danger-actions {
  display: flex;
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 12px;
}

.team-info-action-button {
  min-width: 132px;
}

.team-info-action-button--compact {
  min-width: 88px;
}

.team-delete-button {
  min-width: 112px;
  border-color: color-mix(in srgb, #ef4444 30%, var(--team-create-control-border) 70%);
  background: color-mix(in srgb, var(--danger) 18%, var(--panel-bg) 82%);
  color: color-mix(in srgb, var(--text-strong) 82%, var(--danger) 18%);
}

.team-delete-button:hover:not(:disabled) {
  border-color: color-mix(in srgb, #ef4444 62%, var(--focus-border) 38%);
  background: color-mix(in srgb, var(--danger) 26%, var(--panel-bg) 74%);
  color: color-mix(in srgb, var(--text-strong) 72%, var(--danger) 28%);
}

.team-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px;
}

.empty-card {
  padding: 14px 18px;
}

.team-card--disabled {
  border-color: color-mix(in srgb, var(--panel-border) 84%, transparent 16%);
  background: color-mix(in srgb, var(--surface-soft) 72%, var(--panel-bg) 28%);
}

.team-card--disabled .team-card-head strong,
.team-card--disabled .team-summary-row,
.team-card--disabled .team-last-active {
  opacity: 0.74;
}

.team-card--disabled .team-card-id {
  color: color-mix(in srgb, var(--hint-text) 78%, var(--muted) 22%);
}

.team-card--disabled .ghost-button {
  border-color: color-mix(in srgb, var(--panel-border) 88%, transparent 12%);
  color: color-mix(in srgb, var(--muted) 82%, var(--text-strong) 18%);
  background: color-mix(in srgb, var(--panel-bg) 94%, var(--surface-soft) 6%);
}

.team-card--disabled .ghost-button:hover:not(:disabled) {
  background: color-mix(in srgb, var(--selected) 18%, var(--panel-bg) 82%);
  color: var(--state-info);
}

.team-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.team-card-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.team-card-footer {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
}

.team-card-actions {
  justify-content: flex-end;
  flex: 0 0 auto;
}

.team-card-title-group {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.team-card-title-group strong,
.empty-card strong {
  color: var(--text-strong);
  font-size: 1rem;
  line-height: 1.25;
  margin: 0;
}

.team-card-id {
  color: var(--settings-card-hint-text);
  font-size: 0.72rem;
  white-space: nowrap;
}

.team-summary-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.team-summary-ui {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.team-last-active {
  min-width: 0;
  color: var(--text-secondary);
  font-size: 0.72rem;
  line-height: 1.25;
  white-space: nowrap;
}

.empty-card p {
  margin: 4px 0 0;
  color: var(--settings-card-muted-text);
  font-size: 0.74rem;
  line-height: 1.35;
}

@media (max-width: 780px) {
  .team-card-footer {
    align-items: flex-start;
    flex-direction: column;
  }
}
</style>
