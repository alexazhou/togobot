<script setup lang="ts">
import '../theme/legacy-aliases.css';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { showQuickInit, totalMessageCount, appVersion, hasUpdate, latestVersion } from '../appUiState';
import ConfirmDialog from '../components/ui/ConfirmDialog.vue';
import ModelsSettingsSection from '../components/settings/ModelsSettingsSection.vue';
import RolesSettingsSection from '../components/settings/RolesSettingsSection.vue';
import SkillsSettingsSection from '../components/settings/SkillsSettingsSection.vue';
import McpServersSection from '../components/settings/McpServersSection.vue';
import ResourcesSettingsSection from '../components/settings/ResourcesSettingsSection.vue';
import SettingsNavSidebar from '../components/settings/SettingsNavSidebar.vue';
import SystemMaintenanceSection from '../components/settings/SystemMaintenanceSection.vue';
import TokenUsageSettingsSection from '../components/settings/tokenUsage/TokenUsageSettingsSection.vue';
import AppearanceSettingsSection from '../components/settings/AppearanceSettingsSection.vue';
import AdvancedSettingsSection from '../components/settings/AdvancedSettingsSection.vue';
import ThirdPartyServicesSection from '../components/settings/ThirdPartyServicesSection.vue';
import TeamsSettingsSection from '../components/settings/TeamsSettingsSection.vue';
import { useSettingsNavItems } from '../components/settings/settingsNavItems';
import { useSettingsRouting } from '../composables/useSettingsRouting';
import { isTauri, openExternal } from '../utils/platform';
import type { TeamDetail } from '../types';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();

totalMessageCount.value = 0;

const teamId = computed(() => Number(route.params.teamId));
/**
 * 团队详情对象：**仅供面包屑显示团队名**（`useSettingsRouting` 需要它）。
 * 加载/草稿/保存/删除/清空等动作全部在 `TeamsSettingsSection` 内闭合，页面不持有这些逻辑。
 */
const selectedTeamDetail = ref<TeamDetail | null>(null);
const settingsMainRef = ref<HTMLElement | null>(null);
const settingsScrollbarHovered = ref(false);

/**
 * 头部「切换到手机版」入口是否给：**只在浏览器（web 服务）里给**（#547）。
 *
 * 设备切换全靠后端 Tornado 的 `/` 分流：点 `/?view=mobile` → 后端写 `tg_view` Cookie 再 302 回干净 `/`。
 * Tauri 桌面壳不经这条路（打包态主窗口是 `WebviewUrl::App("index.html")`，走 tauri 资源协议），
 * 点它切不了端，留着就是一个点了没反应的按钮。
 *
 * 判据与全仓一致用 `isTauri()`（`utils/platform.ts`，`main.ts` / `desktopLog.ts` / `TopBarUtilityGroup.vue` 同口径），
 * 不另造开关：桌面端与浏览器端唯一客观的差异就是这个运行时标记。用 `computed` 而非 setup 常量，
 * 挂载前后标记变化都能跟上（测试亦依赖这点）。
 */
const showDeviceSwitch = computed(() => !isTauri());
const deviceSwitchConfirmOpen = ref(false);

const navItems = useSettingsNavItems();
const {
  breadcrumbItems,
  currentSectionId,
  detailTeamId,
  detailProviderIndex,
  detailThirdPartyService,
  goBack,
  handleBreadcrumbNavigate,
  openSection,
  openTeamDetail,
  clearTeamDetail,
  openProviderModels,
  clearProviderModels,
  openThirdPartyService,
  clearThirdPartyService,
  topbarBackLabel,
} = useSettingsRouting({
  route,
  router,
  teamId,
  navItems,
  selectedTeamDetail,
  openQuickInit: () => {
    showQuickInit.value = true;
  },
  t,
});

function updateSettingsScrollbarHover(event: PointerEvent): void {
  const element = settingsMainRef.value;
  if (!element) {
    settingsScrollbarHovered.value = false;
    return;
  }

  const rect = element.getBoundingClientRect();
  const hoverInset = 18;
  const hoverVertical = element.scrollHeight > element.clientHeight
    && event.clientX >= rect.right - hoverInset
    && event.clientX <= rect.right;
  const hoverHorizontal = element.scrollWidth > element.clientWidth
    && event.clientY >= rect.bottom - hoverInset
    && event.clientY <= rect.bottom;

  settingsScrollbarHovered.value = hoverVertical || hoverHorizontal;
}

function clearSettingsScrollbarHover(): void {
  settingsScrollbarHovered.value = false;
}
</script>

<template>
  <section class="settings-shell panel">
    <header class="settings-head">
      <div class="settings-head-main">
        <div class="settings-title-row">
          <h2>{{ t('settings.title') }}</h2>
          <div class="settings-eyebrow-group">
            <a
              v-if="appVersion && hasUpdate"
              :href="'https://github.com/alexazhou/togobot/releases'"
              target="_blank"
              rel="noopener"
              class="settings-version-badge settings-version-badge--has-update"
              :data-tooltip="t('settings.advanced.updateAvailable', { version: latestVersion })"
              @click.prevent="openExternal('https://github.com/alexazhou/togobot/releases')"
            >v{{ appVersion }}*</a>
            <span v-else-if="appVersion" class="settings-version-badge">v{{ appVersion }}</span>
            <p class="settings-eyebrow">Admin Console</p>
          </div>
        </div>
      </div>
      <div class="settings-head-actions">
        <button type="button" class="secondary-button" @click="goBack">{{ topbarBackLabel }}</button>
      </div>
    </header>

    <div class="settings-layout">
      <SettingsNavSidebar
        :items="navItems"
        :active-id="currentSectionId"
        @select="openSection"
      >
        <template v-if="showDeviceSwitch" #footer>
          <!-- #543 手动设备切换（方案 §4.2）：普通 `<a>` 整页导航，由后端 `/?view=mobile`
               写 `tg_view` Cookie 后 302 回干净 `/`，不依赖客户端脚本。
               #547：Tauri 壳不经后端 `/` 分流，切不动，故只在浏览器形态渲染。 -->
          <a class="settings-device-switch" href="/?view=mobile" @click.prevent="deviceSwitchConfirmOpen = true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <rect x="6" y="2" width="12" height="20" rx="2.5" />
              <line x1="11" y1="18" x2="13" y2="18" stroke-linecap="round" />
            </svg>
            <span>{{ t('settings.deviceSwitch.toMobile') }}</span>
          </a>
        </template>
      </SettingsNavSidebar>

      <main
        ref="settingsMainRef"
        class="settings-main"
        :class="{ 'settings-main--scrollbar-hover': settingsScrollbarHovered }"
        @pointermove="updateSettingsScrollbarHover"
        @pointerleave="clearSettingsScrollbarHover"
      >
        <TeamsSettingsSection
          v-if="currentSectionId === 'teams'"
          v-model:selected-team-detail="selectedTeamDetail"
          :breadcrumb-items="breadcrumbItems"
          :detail-team-id="detailTeamId"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
          @open-team-detail="openTeamDetail"
          @clear-team-detail="clearTeamDetail"
        />

        <RolesSettingsSection
          v-else-if="currentSectionId === 'roles'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <ModelsSettingsSection
          v-else-if="currentSectionId === 'models'"
          :breadcrumb-items="breadcrumbItems"
          :detail-provider-index="detailProviderIndex"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
          @open-provider-models="openProviderModels"
          @clear-provider-models="clearProviderModels"
        />

        <ThirdPartyServicesSection
          v-else-if="currentSectionId === 'thirdPartyServices'"
          :breadcrumb-items="breadcrumbItems"
          :detail-service="detailThirdPartyService"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
          @open-service="openThirdPartyService"
          @clear-service="clearThirdPartyService"
        />

        <SkillsSettingsSection
          v-else-if="currentSectionId === 'skills'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <McpServersSection
          v-else-if="currentSectionId === 'mcpServers'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <ResourcesSettingsSection
          v-else-if="currentSectionId === 'resources'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <TokenUsageSettingsSection
          v-else-if="currentSectionId === 'tokenUsage'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <AppearanceSettingsSection
          v-else-if="currentSectionId === 'appearance'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <SystemMaintenanceSection
          v-else-if="currentSectionId === 'maintenance'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />

        <AdvancedSettingsSection
          v-else-if="currentSectionId === 'advanced'"
          :breadcrumb-items="breadcrumbItems"
          @navigate-breadcrumb="handleBreadcrumbNavigate"
        />
      </main>
    </div>

    <ConfirmDialog
      :open="deviceSwitchConfirmOpen"
      :title="t('settings.deviceSwitch.toMobileConfirmTitle')"
      :message="t('settings.deviceSwitch.toMobileConfirmMsg')"
      :confirm-label="t('settings.deviceSwitch.toMobile')"
      confirm-href="/?view=mobile"
      @close="deviceSwitchConfirmOpen = false"
      @confirm="deviceSwitchConfirmOpen = false"
    />
  </section>
</template>

<style scoped src="../styles/settings-shell.css"></style>
