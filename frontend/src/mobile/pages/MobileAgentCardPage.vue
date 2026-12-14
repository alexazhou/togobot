<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { getAgentDetail } from '../../api';
import { getAgentAvatarUrl } from '../../avatar';
import { seedAgentContextUsage } from '../../realtime/runtimeStore';
import { useAgentContextUsage, useAgentStatus } from '../../realtime/selectors';
import { displayName } from '../../utils';
import type { AgentDetail } from '../../types';
import AgentContainerPanel from '../../components/agent/AgentContainerPanel.vue';
import AgentContextCapacityMeter from '../../components/agent/AgentContextCapacityMeter.vue';
import MobileAgentActivityPanel from '../components/agent/MobileAgentActivityPanel.vue';
import MobileAgentMemoryPanel from '../components/agent/MobileAgentMemoryPanel.vue';
import MobileAgentPropertiesPanel from '../components/agent/MobileAgentPropertiesPanel.vue';
import MobileAgentTaskPanel from '../components/agent/MobileAgentTaskPanel.vue';
import MobileBackButton from '../components/MobileBackButton.vue';
import { useKeyboardViewport } from '../composables/useKeyboardViewport';
import { useMobileBack } from '../composables/useMobileBack';
import {
  AGENT_CARD_TABS,
  agentCardTabLabelKey,
  type AgentCardTab,
} from '../components/agent/agentCardView';

/**
 * 手机端 Agent 活动卡片（#514）。
 *
 * 对齐 PC `AgentActivityDialog` 的 5 个维度（运行活动 / 任务 / 记忆 / 属性 / 容器），
 * 但**只读**：不做停止/重试/保存/加星等写操作（本单边界：手机端是查看卡片）。
 *
 * 三个实现取舍：
 * 1. **走路由而不是弹层**：`/agents/:agentId` + `meta.hideTabBar`，返回走浏览器历史，
 *    这样「从聊天页点发送者头像进来 → 返回」能回到原来那个房间，而不是回到列表页。
 * 2. **面板懒挂载但只挂一次**：`visited` 记录点过的 tab，用 `v-show` 保活。
 *    否则每次切回来都重新请求一次活动/任务/记忆，来回切两下就把后端刷三遍。
 * 3. **详情只拉一次**（属性与容器两个面板都吃这份数据）：`getAgentDetail` 内部已经
 *    并发取了 containers 与 error_message，不必为容器面板再请求一次。
 */
const props = defineProps<{ agentId: number }>();

const { t } = useI18n();
const route = useRoute();
const navigateBack = useMobileBack({ name: 'mobile-rooms' });

const agent = ref<AgentDetail | null>(null);
const loading = ref(false);
const failed = ref(false);

const activeTab = ref<AgentCardTab>('activities');
/** 已经打开过的面板（懒挂载 + 保活），用数组而不是 Set，模板里判断更直观。 */
const visitedTabs = ref<AgentCardTab[]>(['activities']);
const memoryPanelRef = ref<{ handleBack?: () => boolean } | null>(null);
const memoryDetailOpen = ref(false);
const propsPanelRef = ref<{ handleBack?: () => boolean } | null>(null);
const propsDetailTitle = ref('');

const subpageActive = computed(() => memoryDetailOpen.value || Boolean(propsDetailTitle.value));

const runtimeStatus = useAgentStatus(() => props.agentId);
const contextUsage = useAgentContextUsage(() => props.agentId);

const displayAgentName = computed(() => (agent.value ? displayName(agent.value) : ''));
const avatarUrl = computed(() => (agent.value?.name ? getAgentAvatarUrl(agent.value.name) : ''));

const currentStatus = computed(() => runtimeStatus.value ?? agent.value?.status ?? null);

const statusDot = computed<'active' | 'failed' | null>(() => {
  if (currentStatus.value === 'active') {
    return 'active';
  }
  return currentStatus.value === 'failed' ? 'failed' : null;
});

const statusLabel = computed(() => {
  if (!currentStatus.value) {
    return '';
  }
  return t(`agent.status.${currentStatus.value}`);
});

const employeeLabel = computed(() => {
  const number = agent.value?.employee_number;
  return typeof number === 'number' && number > 0 ? `#${number}` : '';
});

const subtitleParts = computed(() => [employeeLabel.value, statusLabel.value].filter(Boolean));

function selectTab(tab: AgentCardTab): void {
  activeTab.value = tab;
  if (!visitedTabs.value.includes(tab)) {
    visitedTabs.value = [...visitedTabs.value, tab];
  }
}

async function load(): Promise<void> {
  loading.value = true;
  failed.value = false;
  agent.value = null;
  try {
    const detail = await getAgentDetail(props.agentId);
    agent.value = detail;
    seedAgentContextUsage(props.agentId, detail.context_usage);
  } catch (error) {
    failed.value = true;
    console.error('[mobile][agent-card] detail load failed', error);
  } finally {
    loading.value = false;
  }
}

function goBack(): void {
  if (activeTab.value === 'memories' && memoryPanelRef.value?.handleBack?.()) {
    return;
  }
  if (activeTab.value === 'properties' && propsPanelRef.value?.handleBack?.()) {
    return;
  }
  navigateBack();
}

/**
 * #570：`?tab=` 让「进任务详情 → 返回」能回到刚才那个 tab。
 *
 * 详情是另一条路由（`/tasks/:taskId`），返回时本页会被重建；`activeTab` 是组件内 state，
 * 不落 query 就只能落回默认的「运行活动」。query 属于同一条路由记录（`router.ts` 不新增
 * 路由），与 `MobileTasksPage` 用 `?filter=` 记住筛选是同一个做法。
 * 值不认识（手写 URL / 旧参数）一律落回默认 tab，不报错。
 */
function tabFromQuery(raw: unknown): AgentCardTab | null {
  return typeof raw === 'string' && (AGENT_CARD_TABS as readonly string[]).includes(raw)
    ? (raw as AgentCardTab)
    : null;
}

watch(
  () => props.agentId,
  () => {
    const initial = tabFromQuery(route.query.tab) ?? 'activities';
    activeTab.value = initial;
    visitedTabs.value = [initial];
    void load();
  },
  { immediate: true },
);
  useKeyboardViewport(useTemplateRef<HTMLElement>('pageRef'));
</script>

<template>
  <section ref="pageRef" class="mx-page mx-page--detail">
    <header class="mx-page__header mx-page__header--detail">
      <MobileBackButton @click="goBack" />

      <span v-if="avatarUrl && !subpageActive" class="mx-agent-card__avatar-wrap">
        <img class="mx-agent-card__avatar" :src="avatarUrl" :alt="displayAgentName" width="36" height="36" />
        <span
          v-if="statusDot"
          class="mx-agent-card__dot"
          :class="`mx-agent-card__dot--${statusDot}`"
          role="img"
          :aria-label="statusLabel"
        />
      </span>
      <div class="mx-page__title-block mx-agent-card__title-block">
        <div class="mx-agent-card__title-row">
          <h1 class="mx-page__title mx-page__title--detail">
            {{
              propsDetailTitle
                ? propsDetailTitle
                : (memoryDetailOpen ? t('agent.memoryDetail') : (displayAgentName || t('agent.loadingInfo')))
            }}
          </h1>
          <span v-if="!subpageActive && subtitleParts.length" class="mx-agent-card__meta">
            <span v-for="(part, index) in subtitleParts" :key="part">
              <span v-if="index > 0"> · </span>{{ part }}
            </span>
          </span>
        </div>
        <AgentContextCapacityMeter
          v-if="!subpageActive"
          variant="compact-readonly"
          :agent-id="agentId"
          :usage="contextUsage"
          :status="currentStatus"
        />
      </div>
    </header>

    <nav v-show="!subpageActive" class="mx-agent-tabs" role="tablist" :aria-label="t('agent.panelTabs')">
      <button
        v-for="tab in AGENT_CARD_TABS"
        :key="tab"
        type="button"
        role="tab"
        class="mx-agent-tabs__tab"
        :class="{ 'mx-agent-tabs__tab--active': activeTab === tab }"
        :aria-selected="activeTab === tab"
        :data-tab="tab"
        @click="selectTab(tab)"
      >
        {{ t(agentCardTabLabelKey(tab)) }}
      </button>
    </nav>

    <div class="mx-page__body mx-agent-card__body" :class="{ 'mx-agent-card__body--activities': activeTab === 'activities' }">
      <p v-if="failed" class="mx-hint mx-hint--error">{{ t('agent.infoLoadFailed') }}</p>
      <p v-else-if="loading" class="mx-hint">{{ t('agent.loadingInfo') }}</p>

      <template v-else>
        <div v-show="activeTab === 'activities'" class="mx-agent-card__activity-pane" role="tabpanel">
          <MobileAgentActivityPanel :agent-id="agentId" :team-id="agent?.team_id ?? null" />
        </div>
        <div v-if="visitedTabs.includes('tasks')" v-show="activeTab === 'tasks'" role="tabpanel">
          <MobileAgentTaskPanel :agent-id="agentId" />
        </div>
        <div v-if="visitedTabs.includes('memories')" v-show="activeTab === 'memories'" role="tabpanel">
          <MobileAgentMemoryPanel ref="memoryPanelRef" :agent-id="agentId" @detail-change="memoryDetailOpen = $event" />
        </div>
        <div v-if="visitedTabs.includes('properties')" v-show="activeTab === 'properties'" role="tabpanel">
          <MobileAgentPropertiesPanel
            ref="propsPanelRef"
            :agent="agent"
            @saved="agent = $event"
            @detail-change="propsDetailTitle = $event"
          />
        </div>
        <div v-if="visitedTabs.includes('container')" v-show="activeTab === 'container'" role="tabpanel">
          <AgentContainerPanel variant="cards" :agent="agent" />
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.mx-agent-card__avatar-wrap {
  position: relative;
  flex: 0 0 auto;
  width: 36px;
  height: 36px;
  margin-right: 4px;
}

.mx-agent-card__avatar {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 10px;
  object-fit: cover;
}

.mx-agent-card__dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid var(--mx-page-bg);
}

.mx-agent-card__dot--active {
  background: var(--state-success);
  animation: mx-agent-dot-pulse 1.8s ease-in-out infinite;
}

.mx-agent-card__dot--failed {
  background: var(--state-danger);
}

@keyframes mx-agent-dot-pulse {
  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: 0.45;
  }
}

.mx-agent-card__title-block {
  flex: 1 1 auto;
  gap: 5px;
}

.mx-agent-card__title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.mx-agent-card__meta {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.76rem;
  white-space: nowrap;
}

.mx-agent-tabs {
  flex: 0 0 auto;
  display: flex;
  gap: 6px;
  padding: 8px 14px;
  overflow-x: auto;
  scrollbar-width: none;
  border-bottom: 1px solid var(--mx-row-divider, var(--border-subtle));
}

.mx-agent-tabs::-webkit-scrollbar {
  display: none;
}

.mx-agent-tabs__tab {
  flex: 0 0 auto;
  padding: 6px 12px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.82rem;
  white-space: nowrap;
}

.mx-agent-tabs__tab--active {
  color: var(--accent);
  background: var(--mx-row-selected-bg, var(--interactive-selected));
  font-weight: 600;
}

.mx-agent-card__body {
  padding-top: 10px;
}

.mx-agent-card__body--activities {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}

.mx-agent-card__activity-pane {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
