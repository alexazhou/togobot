<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterView, useRoute, useRouter } from 'vue-router';
import {
  connectionState,
  reconnectProgress,
  scheduleNotRunningReason,
  scheduleState,
  showGlobalSuccessToast,
  showQuickInit,
  showTokenDialog,
  authEnabled,
  autoCheckUpdate,
  hasUpdate,
  latestVersion,
  releaseUrl,
  updateScheduleState,
} from './appUiState';
import { checkUpdate, resumeSchedule, setTeamEnabled } from './api';
import { getToken } from './authStore';
import { fetchAndApplySystemStatus } from './composables/useSystemStatusBootstrap';
import { usePcThemeManager } from './composables/useThemeManager';
import GlobalToastOverlay from './components/layout/GlobalToastOverlay.vue';
import QuickInitModal from './components/layout/QuickInitModal.vue';
import TokenDialog from './components/ui/TokenDialog.vue';
import TopBar from './components/layout/TopBar.vue';
import WindowControls from './components/layout/WindowControls.vue';
import WindowResizeHandles from './components/layout/WindowResizeHandles.vue';
import { DEFAULT_SETTINGS_SECTION } from './components/settings/sections';
import ConfirmDialog from './components/ui/ConfirmDialog.vue';
import { useTeamAgents } from './realtime/selectors';
import { installRuntimeActions } from './realtime/runtimeActions';
import { startRealtimeClient, stopRealtimeClient } from './realtime/wsClient';
import { findTeamById, firstTeamId, loadTeams, preferredTeamId, setPreferredTeamId, teams, teamsLoaded } from './teamStore';
import { isTeamEnabledFlag } from './utils/composerAccess';
import { displayName, formatConnectionState } from './utils';
import {
  hasOverlayTitlebar,
  hasWindowsCustomTitlebar,
} from './utils/platform';

type ConsoleMainView = 'chat' | 'tasks';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();

const { isLightMode, toggleTheme } = usePcThemeManager();
const overlayTitlebar = hasOverlayTitlebar();
const windowsCustomTitlebar = hasWindowsCustomTitlebar();

const teamIdFromRoute = computed<number | null>(() => {
  const raw = route.params.teamId;
  if (typeof raw !== 'string') {
    return null;
  }

  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
});

const currentTeam = computed(() => findTeamById(teamIdFromRoute.value));
const activeTeamId = computed(() => currentTeam.value?.id ?? preferredTeamId.value ?? firstTeamId.value);
const activeTeam = computed(() => findTeamById(activeTeamId.value));
const teamAgents = useTeamAgents(activeTeamId);
const activeAgents = computed(() =>
  teamAgents.value.filter((agent) => agent.status === 'active'),
);
const activeAgentCount = computed(() => activeAgents.value.length);
const activeAgentNames = computed(() => activeAgents.value.map((agent) => displayName(agent)));
/** 口径与手机端共用（`utils/composerAccess.isTeamEnabledFlag`）。 */
const activeTeamEnabled = computed(() => isTeamEnabledFlag(activeTeam.value?.enabled));
const activeTeamEnabledPending = ref<Record<number, boolean>>({});
const isActiveTeamTogglePending = computed(() => (
  activeTeamId.value !== null ? Boolean(activeTeamEnabledPending.value[activeTeamId.value]) : false
));
const teamToggleConfirm = ref<{
  open: boolean;
  teamId: number | null;
  enabled: boolean;
}>({
  open: false,
  teamId: null,
  enabled: false,
});
const showTeamDisabledPill = computed(() => route.name === 'console' && !activeTeamEnabled.value);
const showTopbarConnectionStatus = computed(() => route.name === 'console');
const showTopbarBackToConsole = computed(() => route.name === 'settings');
const statusLabel = computed(() => formatConnectionState(connectionState.value));
const scheduleResumePending = ref(false);
const isConsoleRoute = computed(() => route.name === 'console');
const isSettingsRoute = computed(() => route.name === 'settings');
const consoleView = computed<ConsoleMainView>(() => (route.query.view === 'tasks' ? 'tasks' : 'chat'));

async function checkSystemStatus(): Promise<void> {
  try {
    await fetchAndApplySystemStatus({ enableQuickInit: true });
    if (authEnabled.value && !getToken()) {
      showTokenDialog.value = true;
    }
  } catch {
    showQuickInit.value = false;
    authEnabled.value = false;
    updateScheduleState('', '');
  }
}

function handleInitSkip(): void {
  showQuickInit.value = false;
}

function handleInitDone(): void {
  showQuickInit.value = false;
  window.dispatchEvent(new CustomEvent('settings-reload'));
}

function openSettings(): void {
  if (activeTeamId.value === null) {
    return;
  }
  router.push({
    name: 'settings',
    params: { teamId: activeTeamId.value, section: DEFAULT_SETTINGS_SECTION },
  }).catch(console.error);
}

function backToConsole(): void {
  if (activeTeamId.value === null) {
    router.push({ name: 'home' }).catch(console.error);
    return;
  }

  router.push({ name: 'console', params: { teamId: activeTeamId.value } }).catch(console.error);
}

function selectTeam(teamId: number): void {
  setPreferredTeamId(teamId);
  router.push({ name: 'console', params: { teamId } }).catch(console.error);
}

function switchConsoleView(view: ConsoleMainView): void {
  if (!isConsoleRoute.value) {
    return;
  }

  router.replace({
    query: {
      ...route.query,
      view: view === 'chat' ? undefined : view,
    },
  }).catch(console.error);
}

function requestActiveTeamEnabledToggle(enabled: boolean): void {
  if (!activeTeam.value) {
    return;
  }

  teamToggleConfirm.value = {
    open: true,
    teamId: activeTeam.value.id,
    enabled,
  };
}

function closeTeamToggleConfirm(): void {
  teamToggleConfirm.value = {
    open: false,
    teamId: null,
    enabled: false,
  };
}

async function updateTeamEnabledState(teamIdToUpdate: number, enabled: boolean): Promise<void> {
  if (activeTeamEnabledPending.value[teamIdToUpdate]) {
    return;
  }

  activeTeamEnabledPending.value = {
    ...activeTeamEnabledPending.value,
    [teamIdToUpdate]: true,
  };

  try {
    await setTeamEnabled(teamIdToUpdate, enabled);
    await loadTeams();
    showGlobalSuccessToast(enabled ? t('settings.page.teamEnabled') : t('settings.page.teamDisabled'));
  } catch (error) {
    console.error(error);
  } finally {
    const nextPending = { ...activeTeamEnabledPending.value };
    delete nextPending[teamIdToUpdate];
    activeTeamEnabledPending.value = nextPending;
  }
}

function confirmTeamToggle(): void {
  const { teamId: targetTeamId, enabled } = teamToggleConfirm.value;
  closeTeamToggleConfirm();
  if (targetTeamId === null) {
    return;
  }
  void updateTeamEnabledState(targetTeamId, enabled);
}

async function handleResumeSchedule(): Promise<void> {
  if (scheduleResumePending.value) {
    return;
  }

  scheduleResumePending.value = true;
  try {
    const result = await resumeSchedule();
    updateScheduleState(result.schedule_state ?? '', result.not_running_reason ?? '');
    if (String(result.schedule_state ?? '').trim().toLowerCase() === 'running') {
      showGlobalSuccessToast(t('topbar.resumeScheduleSuccess'));
    }
  } catch (error) {
    console.error(error);
  } finally {
    scheduleResumePending.value = false;
  }
}

function redirectToTeam(teamId: number | null): void {
  if (teamId === null) {
    return;
  }
  router.replace({ name: 'console', params: { teamId } }).catch(console.error);
}

watch(currentTeam, (team) => {
  if (team) {
    setPreferredTeamId(team.id);
  }
});

watch(
  [teamsLoaded, teamIdFromRoute, () => route.name],
  ([loaded, routeTeamId, routeName]) => {
    if (!loaded) {
      return;
    }

    if (routeName === 'home') {
      redirectToTeam(preferredTeamId.value ?? firstTeamId.value);
      return;
    }

    if (routeTeamId === null || !findTeamById(routeTeamId)) {
      redirectToTeam(preferredTeamId.value ?? firstTeamId.value);
    }
  },
  { immediate: true },
);

onMounted(async () => {
  // 实时连接打开时需要知道是否开启鉴权，先取系统状态再建立连接；
  // 否则 authEnabled 还是初始 false，连接不会发送认证消息，后端不订阅事件。
  await checkSystemStatus();
  // 装配 action 层的 `team_reloaded` 重拉处理器，必须早于实时连接建立。
  installRuntimeActions();
  // 鉴权开启且尚无 token 时，等待 TokenDialog 校验通过后再拉起 WS 与团队列表，避免首屏 401 风暴。
  if (!showTokenDialog.value) {
    startRealtimeClient();
    await loadTeams();
  }

  // Auto-check for updates on startup if enabled
  if (autoCheckUpdate.value) {
    checkUpdate()
      .then((result) => {
        // #780：启动时的静默检查——没查成（ok:false）就什么都不做，既不弹错也不冲掉已有状态
        if (result.ok === false) return;
        hasUpdate.value = result.has_update;
        latestVersion.value = result.latest_version;
        releaseUrl.value = result.release_url;
      })
      .catch(() => {
        // silently ignore
      });
  }
});

onBeforeUnmount(() => {
  stopRealtimeClient();
});
</script>

<template>
  <div class="shell-scroll-host">
    <div class="shell" :class="{ 'shell-console': isConsoleRoute, 'shell-settings': isSettingsRoute }">
    <div
      v-if="overlayTitlebar || windowsCustomTitlebar"
      class="titlebar-drag-region"
      :class="{ 'titlebar-drag-region--windows': windowsCustomTitlebar }"
      data-tauri-drag-region
    ></div>
    <WindowControls v-if="windowsCustomTitlebar" />
    <WindowResizeHandles v-if="windowsCustomTitlebar" />
    <div class="ambient ambient-left"></div>
    <div class="ambient ambient-right"></div>

    <TopBar
      :connection-state="connectionState"
      :is-light-mode="isLightMode"
      :status-label="statusLabel"
      :reconnect-progress="reconnectProgress"
      :active-agent-count="activeAgentCount"
      :active-agent-names="activeAgentNames"
      :teams="teams"
      :active-team-id="activeTeamId"
      :active-team-enabled="activeTeamEnabled"
      :active-team-enabled-pending="isActiveTeamTogglePending"
      :show-team-disabled-pill="showTeamDisabledPill"
      :show-connection-status="showTopbarConnectionStatus"
      :show-back-to-console="showTopbarBackToConsole"
      :schedule-state="scheduleState"
      :schedule-not-running-reason="scheduleNotRunningReason"
      :schedule-resume-pending="scheduleResumePending"
      :auth-enabled="authEnabled"
      :show-console-view-tabs="isConsoleRoute"
      :console-view="consoleView"
      :has-update="hasUpdate"
      :latest-version="latestVersion"
      :release-url="releaseUrl"
      @toggle-theme="toggleTheme"
      @select-team="selectTeam"
      @toggle-active-team-enabled="requestActiveTeamEnabledToggle"
      @back-to-console="backToConsole"
      @open-settings="openSettings"
      @resume-schedule="handleResumeSchedule"
      @switch-console-view="switchConsoleView"
    />

    <GlobalToastOverlay />

    <main class="workspace" :class="{ 'workspace-console': isConsoleRoute, 'workspace-settings': isSettingsRoute }">
      <RouterView />
    </main>

    <QuickInitModal
      v-if="showQuickInit"
      @skip="handleInitSkip"
      @done="handleInitDone"
    />

    <TokenDialog
      v-if="showTokenDialog"
    />

    <ConfirmDialog
      :open="teamToggleConfirm.open"
      :title="teamToggleConfirm.enabled ? t('settings.page.toggleEnableTitle') : t('settings.page.toggleDisableTitle')"
      :message="teamToggleConfirm.enabled ? t('settings.page.toggleEnableMsg') : t('settings.page.toggleDisableMsg')"
      :confirm-label="teamToggleConfirm.enabled ? t('settings.page.toggleEnableBtn') : t('settings.page.toggleDisableBtn')"
      @close="closeTeamToggleConfirm"
      @confirm="confirmTeamToggle"
    />
    </div>
  </div>
</template>

<style scoped>
.shell-scroll-host {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior: contain;
}

.shell-scroll-host::-webkit-scrollbar {
  height: 7px;
}

.shell-scroll-host::-webkit-scrollbar-track {
  background: var(--scrollbar-track);
  border-radius: 999px;
}

.shell-scroll-host::-webkit-scrollbar-thumb {
  min-width: 48px;
  border-radius: 999px;
  background: var(--scrollbar-thumb);
}

.shell-scroll-host::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-thumb-hover);
}

.shell {
  position: relative;
  height: 100%;
  min-height: 100%;
  min-width: 800px;
  padding: 8px 10px;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 8px;
  box-sizing: border-box;
}

/*
 * macOS 覆盖式标题栏：`#app` 已为原生红绿灯预留 28px，
 * 这里不能再叠加 8px 顶边距，否则红绿灯下方会明显比上方空。
 */
html.macos-overlay-titlebar .shell {
  padding-top: 0;
}

.shell-settings {
  overflow-x: auto;
}

html.bp-console-mobile .shell-settings {
  overflow-x: auto;
}

/*
 * macOS 覆盖式标题栏：顶部这条透明区域用于拖动窗口，同时让出红绿灯位置。
 *
 * 层级铁律：拖动带必须压在所有全屏遮罩之上。
 * Tauri 的拖动判定是 document 级 mousedown + e.composedPath()（tauri 2.x
 * src/window/scripts/drag.js），命中路径上有没有拖动带说了算，与 pointer-events 无关；
 * 一旦被 `position: fixed; inset: 0` 的遮罩盖住，顶部就再没有可命中的拖动目标，
 * 而系统标题栏已是 TitleBarStyle::Overlay + hidden_title ⇒ 窗口彻底拖不动。
 * 分层：浮层遮罩（当前最高 80）< 拖动带 200 < 窗口缩放手柄 900 / 自绘窗口按钮 1000。
 * 新增遮罩请让 z-index 保持在 200 以下，否则下面这道守护会直接报红：
 * frontend/src/__tests__/titlebarDragRegionStacking.test.ts
 */
.titlebar-drag-region {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: var(--macos-titlebar-height, 28px);
  z-index: 200;
}

/* Windows 无边框窗口：顶部同样是一条透明拖动区，右侧留给自绘窗口按钮。 */
.titlebar-drag-region--windows {
  height: var(--windows-titlebar-height, 32px);
}

.ambient {
  display: none;
}

.ambient-left {
  top: -8rem;
  left: -8rem;
  background: var(--shell-glow-left);
}

.ambient-right {
  right: -8rem;
  bottom: -10rem;
  background: var(--shell-glow-right);
}

.workspace {
  min-height: 0;
  height: 100%;
  overflow: hidden;
  position: relative;
  z-index: 1;
  display: grid;
  grid-template-rows: minmax(0, 1fr);
}

.workspace-settings {
  overflow-x: auto;
}

html.bp-console-mobile .shell {
  height: auto;
  min-height: 100%;
  padding: 8px 8px calc(12px + env(safe-area-inset-bottom, 0px));
  overflow-x: hidden;
  overflow-y: auto;
}

html.bp-console-mobile .workspace {
  height: auto;
  overflow: visible;
}

html.bp-console-mobile .shell.shell-console {
  height: 100%;
  min-height: 0;
  padding: 12px 0 0;
  gap: 6px;
  overflow: hidden;
}

html.bp-console-mobile .workspace.workspace-console {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

html.bp-console-short .shell.shell-console {
  padding: 8px 0 0;
  gap: 6px;
}
</style>
