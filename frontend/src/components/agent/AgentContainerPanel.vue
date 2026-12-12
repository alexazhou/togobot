<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentDetail, ContainerRuntimeInfo } from '../../types';

const props = withDefaults(defineProps<{
  initialAgent?: AgentDetail | null;
  agent?: AgentDetail | null;
  variant?: 'table' | 'cards';
}>(), {
  initialAgent: null,
  agent: null,
  variant: 'table',
});

const { t } = useI18n();

const targetAgent = computed(() => props.agent ?? props.initialAgent ?? null);

const execEnvLabel = computed(() => (
  targetAgent.value?.exec_env === 'container' ? t('agent.execEnv.container') : t('agent.execEnv.host')
));

const currentContainerId = computed(() => targetAgent.value?.current_container_id ?? null);

const containers = computed<ContainerRuntimeInfo[]>(() => targetAgent.value?.containers ?? []);

/** 徽标数字优先用接口的 container_count；缺失时退回列表长度，避免显示 0 而实际有行。 */
const containerCount = computed(() => {
  const fromApi = targetAgent.value?.container_count;
  if (typeof fromApi === 'number') {
    return fromApi;
  }
  return containers.value.length;
});
</script>

<template>
  <div v-if="variant === 'cards'" class="mx-agent-panel">
    <p v-if="!targetAgent" class="mx-hint">{{ t('agent.loadingInfo') }}</p>

    <template v-else>
      <section class="mx-set-section">
        <h3 class="mx-set-section__title">{{ t('agent.execEnv.label') }}</h3>
        <div class="mx-set-section__card">
          <div class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.execEnv.label') }}</span>
            <span class="mx-kv-row__value mx-env__value">{{ execEnvLabel }}</span>
          </div>
          <div v-if="currentContainerId" class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('agent.execEnv.currentContainer') }}</span>
            <span class="mx-kv-row__value mx-env__value--mono">{{ currentContainerId }}</span>
          </div>
        </div>
      </section>

      <section class="mx-set-section">
        <h3 class="mx-set-section__title">
          {{ containerCount > 0 ? `${t('agent.containers.label')} · ${containerCount}` : t('agent.containers.label') }}
        </h3>
        <div class="mx-set-section__card">
          <p v-if="containers.length === 0" class="mx-empty">{{ t('agent.containers.empty') }}</p>

          <ul v-else class="mx-container-list">
            <li v-for="item in containers" :key="item.record_id" class="mx-container">
              <div class="mx-kv-row">
                <span class="mx-kv-row__label mx-container__name">{{ item.container_name }}</span>
                <span v-if="item.is_entered" class="mx-kv-row__value mx-container__entered">{{ t('agent.containers.entered') }}</span>
              </div>
              <div class="mx-kv-row">
                <span class="mx-kv-row__label">{{ t('agent.containers.containerId') }}</span>
                <span class="mx-kv-row__value mx-container__mono">{{ item.container_id || t('agent.containers.pending') }}</span>
              </div>
              <div class="mx-kv-row">
                <span class="mx-kv-row__label">{{ t('agent.containers.image') }}</span>
                <span class="mx-kv-row__value mx-container__mono">{{ item.image }}</span>
              </div>
              <div class="mx-kv-row">
                <span class="mx-kv-row__label">{{ t('agent.containers.state') }}</span>
                <span class="mx-kv-row__value mx-container__mono">{{ item.state }}</span>
              </div>
            </li>
          </ul>
        </div>
      </section>
    </template>
  </div>

  <div v-else class="agent-container-panel">
    <div class="form-section">
      <h3 class="section-title">
        {{ t('agent.execEnv.sectionTitle') }}
      </h3>
      <div class="config-mode-row">
        <span class="row-label">{{ t('agent.execEnv.label') }}</span>
        <span class="env-value">{{ execEnvLabel }}</span>
      </div>
      <div v-if="currentContainerId" class="config-mode-row">
        <span class="row-label">{{ t('agent.execEnv.currentContainer') }}</span>
        <span class="env-value mono">{{ currentContainerId }}</span>
      </div>
    </div>

    <div class="form-section">
      <h3 class="section-title">
        {{ t('agent.containers.label') }}
        <span v-if="containerCount > 0" class="count-hint">{{ containerCount }}</span>
      </h3>
      <p v-if="!containers.length" class="empty-hint">{{ t('agent.containers.empty') }}</p>
      <table v-else class="container-table">
        <thead>
          <tr>
            <th>{{ t('agent.containers.name') }}</th>
            <th>{{ t('agent.containers.containerId') }}</th>
            <th>{{ t('agent.containers.image') }}</th>
            <th>{{ t('agent.containers.state') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in containers" :key="item.record_id">
            <td>
              {{ item.container_name }}
              <span v-if="item.is_entered" class="entered-badge">{{ t('agent.containers.entered') }}</span>
            </td>
            <td class="mono">
              {{ item.container_id || t('agent.containers.pending') }}
            </td>
            <td class="mono">{{ item.image }}</td>
            <td class="mono">{{ item.state }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.agent-container-panel {
  padding: 16px;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 16px;
  overflow-y: auto;
}

.form-section {
  display: flex;
  flex-direction: column;
}

.section-title {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 12px;
  color: var(--text-primary);
  display: flex;
  align-items: center;
}

.config-mode-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}

.row-label {
  font-size: 13px;
  color: var(--text-secondary);
  width: 72px;
  flex-shrink: 0;
}

.env-value {
  font-size: 13px;
  color: var(--text-primary);
}

.env-value.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--text-secondary);
}

.count-hint {
  margin-left: 8px;
  padding: 0 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--state-info) 14%, var(--surface-panel) 86%);
  color: color-mix(in srgb, var(--state-info) 84%, var(--text-primary) 16%);
  font-size: 0.7rem;
  font-weight: 500;
}

.empty-hint {
  margin: 0;
  font-size: 13px;
  color: var(--text-tertiary);
}

.container-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.container-table th,
.container-table td {
  padding: 6px 8px;
  text-align: left;
  border-bottom: 1px solid var(--border-default);
  vertical-align: top;
}

.container-table th {
  color: var(--text-secondary);
  font-weight: 500;
  white-space: nowrap;
}

.container-table td {
  color: var(--text-primary);
  word-break: break-all;
}

.container-table .mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--text-secondary);
}

.entered-badge {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--state-success) 14%, var(--surface-panel) 86%);
  color: color-mix(in srgb, var(--state-success) 84%, var(--text-primary) 16%);
  font-size: 0.66rem;
  white-space: nowrap;
}

.mx-set-section {
  margin-top: 14px;
}

.mx-set-section:first-child {
  margin-top: 0;
}

.mx-set-section__title {
  margin: 0 0 6px;
  padding: 0 14px;
  color: var(--text-secondary);
  font-size: 0.78rem;
  font-weight: 600;
}

.mx-set-section__card {
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  background: var(--surface-panel);
  overflow: hidden;
}

.mx-env__value--mono,
.mx-container__mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.84rem;
}

.mx-container-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.mx-container {
  border-top: 1px solid var(--border-subtle);
}

.mx-container:first-child {
  border-top: 0;
}

.mx-container__name {
  font-weight: 600;
  word-break: break-all;
}

.mx-container__entered {
  color: var(--state-success);
  font-weight: 500;
}
</style>
