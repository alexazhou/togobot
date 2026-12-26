<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { getAgentErrorMessage } from '../../api';

/**
 * 控制房 Agent 运行失败时的提示与重试条（展示在输入区正上方）。
 *
 * 与侧边栏红点、Agent 详情弹窗共用 `useAgentStatus`（status === 'failed'）口径：
 * - 出现或切换 agentId 时按需拉取 `getAgentErrorMessage` 展示失败原因；
 * - 点击「重试」触发 `resumeAgent` 续跑；
 * - 点击「查看详情」打开该 Agent 的活动详情以查看完整报错。
 */
const props = defineProps<{
  agentId: number;
  resuming?: boolean;
}>();

const emit = defineEmits<{
  retry: [];
  inspect: [];
}>();

const { t } = useI18n();
const errorMessage = ref('');
let requestSeq = 0;

const trimmedError = computed(() => errorMessage.value.trim());

watch(
  () => props.agentId,
  async (agentId) => {
    const seq = ++requestSeq;
    errorMessage.value = '';
    if (!Number.isInteger(agentId) || agentId <= 0) {
      return;
    }
    try {
      const msg = await getAgentErrorMessage(agentId);
      if (seq === requestSeq) {
        errorMessage.value = typeof msg === 'string' ? msg : '';
      }
    } catch (error) {
      console.error(error);
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="agent-failed-bar" role="status" data-test="agent-failed-bar">
    <div class="agent-failed-bar__info">
      <span class="agent-failed-bar__dot" aria-hidden="true"></span>
      <span
        v-if="trimmedError"
        class="agent-failed-bar__text agent-failed-bar__text--detail"
        data-test="agent-failed-message"
        :title="trimmedError"
      >
        <strong class="agent-failed-bar__prefix">{{ t('chat.agentFailedPrefix') }}</strong>{{ trimmedError }}
      </span>
      <span v-else class="agent-failed-bar__text" data-test="agent-failed-fallback">
        {{ t('chat.agentFailedHint') }}
      </span>
    </div>
    <div class="agent-failed-bar__actions">
      <button
        type="button"
        class="agent-failed-bar__inspect"
        data-test="agent-failed-inspect"
        @click="emit('inspect')"
      >
        {{ t('chat.viewFailureDetail') }}
      </button>
      <button
        type="button"
        class="agent-failed-bar__retry"
        data-test="agent-failed-retry"
        :disabled="resuming"
        @click="emit('retry')"
      >
        <svg class="agent-failed-bar__retry-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M13 8a5 5 0 1 1-1.6-3.7" />
          <path d="M13 2.8V5.2h-2.4" />
        </svg>
        <span>{{ resuming ? t('agent.resuming') : t('agent.resume') }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.agent-failed-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 6px 2px 2px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--banner-error-border);
  background: var(--banner-error-bg);
  color: var(--banner-error-text);
  font-size: 0.78rem;
  line-height: 1.35;
}

.agent-failed-bar__info {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}

.agent-failed-bar__dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--state-danger, var(--banner-error-text));
}

.agent-failed-bar__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.agent-failed-bar__text--detail {
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
  font-weight: 400;
}

.agent-failed-bar__prefix {
  font-weight: 600;
}

.agent-failed-bar__actions {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.agent-failed-bar__inspect {
  padding: 4px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 0.75rem;
  line-height: 1.2;
  cursor: pointer;
  opacity: 0.85;
  transition: opacity 140ms ease, background 140ms ease;
}

.agent-failed-bar__inspect:hover {
  opacity: 1;
  background: color-mix(in srgb, var(--banner-error-text) 10%, transparent);
}

.agent-failed-bar__retry {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--banner-error-text) 38%, transparent);
  background: var(--surface-panel);
  color: var(--banner-error-text);
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 140ms ease,
    border-color 140ms ease;
}

.agent-failed-bar__retry:hover:not(:disabled) {
  background: color-mix(in srgb, var(--banner-error-text) 12%, var(--surface-panel));
  border-color: color-mix(in srgb, var(--banner-error-text) 62%, transparent);
}

.agent-failed-bar__retry:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.agent-failed-bar__retry-icon {
  width: 13px;
  height: 13px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
