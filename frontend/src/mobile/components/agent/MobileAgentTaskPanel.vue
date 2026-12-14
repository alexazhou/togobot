<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { useAgentTaskList } from '../../../composables/useAgentTaskList';
import { formatBackendDateTime } from '../../../utils';
import type { AgentTask } from '../../../types';
import SettingsSection from '../settings/SettingsSection.vue';
import { taskPriorityLabelKey, taskStatusLabelKey } from './agentCardView';

/**
 * 手机端「任务」面板（#514）。
 *
 * 数据走 PC 同一接口 `GET /agents/<id>/tasks.json`（`getAgentTasks`）。
 * `includeClosed = true`：PC 面板默认档是「全部任务」（`taskFilter !== 'undone'`），
 * 手机端对齐同一口径——只看未完成会把「这个 Agent 到底交付过什么」看漏。
 *
 * 分两段（未完成 / 已结束）是为了让「当前在办」不被一堆已完成任务淹掉；
 * 两段的空态各自说话，不合并成一句，否则会和另一段的条数自相矛盾。
 *
 * #570：两段的每一条都是 `button`（整行可点）→ 点进现成的 `/tasks/:taskId` 详情。
 */
const props = defineProps<{ agentId: number }>();

const { t } = useI18n();
const router = useRouter();

const {
  tasks,
  loading,
  failed,
  openTasks,
  closedTasks,
  loadTasks: load,
} = useAgentTaskList({
  agentId: () => props.agentId,
  includeClosed: true,
  onLoadFailedMessage: () => t('agent.tasksLoadFailed'),
});

function statusLabel(task: AgentTask): string {
  return t(taskStatusLabelKey(task.status));
}

function priorityLabel(task: AgentTask): string {
  return t(taskPriorityLabelKey(task.priority));
}

function updatedLabel(task: AgentTask): string {
  return formatBackendDateTime(task.updated_at) || formatBackendDateTime(task.created_at);
}

/**
 * #570：点条目进任务详情 —— 复用现成的 `/tasks/:taskId`（`mobile-task-detail`），
 * 那里就是 `MobileTasksPage` + `MobileTaskDetailPanel`（不另造一套详情）。
 *
 * 两个必须的点：
 * 1. **先把当前这条历史记录改写为 `?tab=tasks`**：详情页的返回是 `router.back()`，
 *    而卡片页被重建时只会回到默认的「运行活动」tab；把 tab 写进 query（同一路由记录，
 *    不新增路由），返回重建时就能按 `route.query.tab` 落回「任务」tab。
 *    `replace` 而非 `push`：不在历史里塞一条中间态，返回一步就到卡片页。
 * 2. 跳转用 `push`（详情叠在卡片页之上），返回才有得回。
 */
async function openTask(task: AgentTask): Promise<void> {
  await router.replace({
    name: 'mobile-agent-card',
    params: { agentId: String(props.agentId) },
    query: { tab: 'tasks' },
  });
  await router.push({ name: 'mobile-task-detail', params: { taskId: String(task.id) } });
}
</script>

<template>
  <div class="mx-agent-panel">
    <p v-if="loading" class="mx-hint">{{ t('agent.loadingTasks') }}</p>
    <SettingsSection v-else-if="failed">
      <p class="mx-hint mx-hint--error">{{ t('agent.tasksLoadFailed') }}</p>
      <button type="button" class="mx-cell-action mx-cell-action--primary mx-agent-panel__retry" @click="load">
        {{ t('common.refresh') }}
      </button>
    </SettingsSection>
    <p v-else-if="tasks.length === 0" class="mx-hint">{{ t('agent.taskFilterNoTasksAll') }}</p>

    <template v-else>
      <SettingsSection :title="`${t('agent.taskFilterUndone')} (${openTasks.length})`">
        <p v-if="openTasks.length === 0" class="mx-empty">{{ t('agent.noTasks') }}</p>
        <ul v-else class="mx-agent-panel__list">
          <li v-for="task in openTasks" :key="task.id" class="mx-agent-task">
            <button
              type="button"
              class="mx-agent-task__row"
              :data-status="task.status"
              :data-task-id="task.id"
              @click="openTask(task)"
            >
              <span class="mx-agent-task__main">
                <span class="mx-agent-task__title">{{ task.title }}</span>
                <span class="mx-agent-task__meta">
                  #{{ task.id }} · {{ priorityLabel(task) }}<template v-if="updatedLabel(task)"> · {{ updatedLabel(task) }}</template>
                </span>
              </span>
              <span class="mx-agent-task__status" :data-status="task.status">{{ statusLabel(task) }}</span>
              <span class="mx-agent-task__chevron" aria-hidden="true">›</span>
            </button>
          </li>
        </ul>
      </SettingsSection>

      <SettingsSection :title="`${t('agent.taskFilterDone')} (${closedTasks.length})`">
        <p v-if="closedTasks.length === 0" class="mx-empty">{{ t('agent.taskFilterNoTasksDone') }}</p>
        <ul v-else class="mx-agent-panel__list">
          <li v-for="task in closedTasks" :key="task.id" class="mx-agent-task">
            <button
              type="button"
              class="mx-agent-task__row"
              :data-status="task.status"
              :data-task-id="task.id"
              @click="openTask(task)"
            >
              <span class="mx-agent-task__main">
                <span class="mx-agent-task__title">{{ task.title }}</span>
                <span class="mx-agent-task__meta">
                  #{{ task.id }} · {{ priorityLabel(task) }}<template v-if="updatedLabel(task)"> · {{ updatedLabel(task) }}</template>
                </span>
              </span>
              <span class="mx-agent-task__status" :data-status="task.status">{{ statusLabel(task) }}</span>
              <span class="mx-agent-task__chevron" aria-hidden="true">›</span>
            </button>
          </li>
        </ul>
      </SettingsSection>
    </template>
  </div>
</template>

<style scoped>
.mx-agent-task {
  border-top: 1px solid var(--border-subtle);
}

.mx-agent-task:first-child {
  border-top: 0;
}

/* #570：整行是一个 button（可点进任务详情）——样式清零，靠 `:active` 给按压反馈，
   触达区就是整行、命中高度 ≥44px（iOS HIG）。 */
.mx-agent-task__row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 44px;
  box-sizing: border-box;
  padding: 12px 14px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  -webkit-tap-highlight-color: transparent;
}

.mx-agent-task__row:active {
  background: var(--surface-panel-muted);
}

.mx-agent-task__chevron {
  flex: 0 0 auto;
  align-self: center;
  color: var(--text-tertiary, var(--muted));
  font-size: 1.05rem;
  line-height: 1;
}

.mx-agent-task__main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.mx-agent-task__status {
  flex: 0 0 auto;
  font-size: 0.82rem;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
}

.mx-agent-task__status[data-status='IN_PROGRESS'],
.mx-agent-task__status[data-status='REVIEWING'],
.mx-agent-task__status[data-status='WAIT_REVIEW'] {
  color: var(--state-info, var(--accent));
}

.mx-agent-task__status[data-status='DONE'] {
  color: var(--state-success, var(--good));
}

.mx-agent-task__status[data-status='CANCELLED'] {
  color: var(--state-danger, var(--danger));
}

.mx-agent-task__title {
  display: block;
  margin: 0;
  font-size: 0.92rem;
  color: var(--text-primary);
  word-break: break-word;
}

.mx-agent-task__meta {
  display: block;
  margin: 0;
  font-size: 0.78rem;
  color: var(--text-tertiary, var(--muted));
}
</style>
