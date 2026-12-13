<script setup lang="ts">
/** 上下文容量进度条（PC 与手机端共享同一套绝对值色温与触发线算法）。 */
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentContextUsage } from '../../types';
import { showGlobalSuccessToast } from '../../appUiState';
import { compactAgentContext } from '../../api';

const props = withDefaults(defineProps<{
  /** 上下文用量；`null` = 不知道（未装载 / 负 id / 配置解析失败），整条不渲染。 */
  usage: AgentContextUsage | null;
  /** Agent 忙闲状态；`active` 期间禁止手动压缩。 */
  status?: string | null;
  /** 要压缩的 Agent；null 时不渲染（与 usage 为 null 同义）。 */
  agentId: number | null;
  /** `compact-readonly` 用于手机端顶栏只读横条展示。 */
  variant?: 'default' | 'compact-readonly';
}>(), {
  status: null,
  variant: 'default',
});

const { t } = useI18n();

const WARN_RATIO = 0.7;

const compacting = ref(false);

const visible = computed(
  () => props.agentId !== null && props.agentId > 0 && props.usage !== null,
);

const widthPercent = computed(() => {
  if (!props.usage) {
    return 0;
  }
  return Math.min(100, Math.max(0, props.usage.ratio * 100));
});

const triggerPercent = computed(() => {
  if (!props.usage || props.usage.limit_tokens <= 0) {
    return null;
  }
  const percent = (props.usage.compact_trigger_tokens / props.usage.limit_tokens) * 100;
  return Math.min(100, Math.max(0, percent));
});

const tier = computed<'normal' | 'warn' | 'danger'>(() => {
  if (!props.usage) {
    return 'normal';
  }
  const { used_tokens: used, limit_tokens: limit, compact_trigger_tokens: trigger } = props.usage;
  if (used >= trigger) {
    return 'danger';
  }
  if (limit > 0 && used >= limit * WARN_RATIO) {
    return 'warn';
  }
  return 'normal';
});

const displayPercent = computed(() => Math.round(widthPercent.value));

const tooltip = computed(() => {
  if (!props.usage) {
    return '';
  }
  const { used_tokens: used, limit_tokens: limit, compact_trigger_tokens: trigger, context_window_tokens: window } = props.usage;
  const percent = limit > 0 ? ((used / limit) * 100).toFixed(1) : '0.0';
  const triggerPct = limit > 0 ? ((trigger / limit) * 100).toFixed(1) : '0.0';
  return t('agent.contextUsageTooltip', {
    used: used.toLocaleString(),
    limit: limit.toLocaleString(),
    percent,
    trigger: trigger.toLocaleString(),
    triggerPercent: triggerPct,
    window: window.toLocaleString(),
  });
});

const disabled = computed(() => compacting.value || props.status === 'active');

async function handleCompact(): Promise<void> {
  if (disabled.value || props.agentId === null) {
    return;
  }
  compacting.value = true;
  try {
    await compactAgentContext(props.agentId);
    showGlobalSuccessToast(t('agent.contextCompactSuccess'));
  } catch {
    // requestJson 已通过全局错误提示展示 error_desc
  } finally {
    compacting.value = false;
  }
}
</script>

<template>
  <div
    v-if="visible && variant === 'compact-readonly'"
    class="mx-agent-card__context-row"
  >
    <span class="mx-agent-card__context-label">{{ t('agent.contextUsage') }}</span>
    <div
      class="mx-agent-card__context-track"
      :data-tier="tier"
      aria-hidden="true"
    >
      <div class="mx-agent-card__context-fill" :style="{ width: `${widthPercent}%` }" />
      <div
        v-if="triggerPercent !== null"
        class="mx-agent-card__context-trigger"
        :style="{ left: `${triggerPercent}%` }"
      />
    </div>
  </div>

  <div
    v-else-if="visible"
    class="agent-context-meter"
    :data-tier="tier"
    :title="tooltip"
  >
    <div class="agent-context-meter__head">
      <span class="agent-context-meter__label">{{ t('agent.contextUsage') }}</span>
      <span class="agent-context-meter__percent">{{ displayPercent }}%</span>
      <button
        type="button"
        class="agent-context-meter__compact"
        :disabled="disabled"
        :title="status === 'active' ? t('agent.contextCompactAgentActive') : t('agent.contextCompact')"
        @click="handleCompact"
      >
        {{ t('agent.contextCompact') }}
      </button>
    </div>
    <div class="agent-context-meter__track">
      <div
        class="agent-context-meter__fill"
        :style="{ width: `${widthPercent}%` }"
      ></div>
      <div
        v-if="triggerPercent !== null"
        class="agent-context-meter__trigger"
        :style="{ left: `${triggerPercent}%` }"
      ></div>
    </div>
  </div>
</template>

<style scoped>
.agent-context-meter {
  --entity-card-width: 132px;
  width: var(--entity-card-width);
  margin: 8px 0 6px;
  --meter-color: var(--accent, #6b8afd);
}

.agent-context-meter[data-tier='warn'],
.mx-agent-card__context-track[data-tier='warn'] {
  --meter-color: #f59e0b;
}

.agent-context-meter[data-tier='danger'],
.mx-agent-card__context-track[data-tier='danger'] {
  --meter-color: #ef4444;
}

.agent-context-meter__head {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 3px;
  font-size: 0.62rem;
  line-height: 1;
  color: var(--text-secondary, var(--muted));
}

.agent-context-meter__label {
  white-space: nowrap;
}

.agent-context-meter__percent {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--meter-color);
}

.agent-context-meter__compact {
  margin-left: auto;
  padding: 0 4px;
  height: 14px;
  font-size: 0.58rem;
  line-height: 1;
  border: 1px solid currentColor;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary, var(--muted));
  cursor: pointer;
}

.agent-context-meter__compact:hover:not(:disabled) {
  color: var(--meter-color);
}

.agent-context-meter__compact:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.agent-context-meter__track {
  position: relative;
  height: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-secondary) 26%, transparent);
  overflow: hidden;
}

.agent-context-meter__trigger,
.mx-agent-card__context-trigger {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  transform: translateX(-50%);
  background: color-mix(in srgb, var(--text-secondary) 48%, transparent);
  pointer-events: none;
}

.agent-context-meter__fill,
.mx-agent-card__context-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--meter-color);
  transition: width 300ms cubic-bezier(0.4, 0, 0.2, 1);
}

.mx-agent-card__context-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 3px;
}

.mx-agent-card__context-label {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 0.68rem;
  line-height: 1;
}

.mx-agent-card__context-track {
  --meter-color: var(--accent, #6b8afd);
  position: relative;
  flex: 1 1 auto;
  max-width: 120px;
  height: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-secondary) 24%, transparent);
  overflow: hidden;
}
</style>
