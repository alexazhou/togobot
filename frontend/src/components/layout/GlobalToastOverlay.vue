<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import {
  clearGlobalRequestError,
  globalRequestErrors,
  globalSuccessToasts,
  type GlobalRequestErrorToast,
} from '../../appUiState';

const { t } = useI18n();

function getRequestErrorCountdownStyle(toast: GlobalRequestErrorToast): Record<string, string> | undefined {
  if (toast.dismissAt === null || toast.autoDismissMs === null) {
    return undefined;
  }

  return {
    '--countdown-duration': `${toast.autoDismissMs}ms`,
    '--countdown-delay': `${toast.countdownDelayMs}ms`,
  };
}

function formatRequestErrorDetail(toast: GlobalRequestErrorToast): string {
  const parts: string[] = [];
  if (toast.statusCode !== null) {
    parts.push(`${t('error.statusLabel')} ${toast.statusCode}`);
  }
  if (toast.detail) {
    parts.push(toast.detail);
  }
  return parts.join(' · ');
}
</script>

<template>
  <Teleport to="body">
    <div class="global-error-toast-layer">
      <div
        v-for="toast in globalRequestErrors"
        :key="toast.id"
        class="global-error-toast"
        role="alert"
      >
        <div class="global-error-toast__header">
          <strong class="global-error-toast__title">{{ toast.title }}</strong>
          <div class="global-error-toast__actions">
            <button
              type="button"
              class="global-error-toast__close"
              :aria-label="t('common.closeAlert')"
              @click="clearGlobalRequestError(toast.id)"
            >
              <svg
                v-if="toast.dismissAt !== null"
                viewBox="0 0 36 36"
                class="global-error-toast__countdown-svg"
                :style="getRequestErrorCountdownStyle(toast)"
                aria-hidden="true"
              >
                <circle class="global-error-toast__countdown-track" cx="18" cy="18" r="15"></circle>
                <circle class="global-error-toast__countdown-progress" cx="18" cy="18" r="15"></circle>
              </svg>
              <span class="global-error-toast__close-icon">×</span>
            </button>
          </div>
        </div>

        <div class="global-error-toast__line">
          <span class="global-error-toast__line-label">{{ t('error.pathLabel') }}</span>
          <code class="global-error-toast__path">{{ toast.path }}</code>
        </div>

        <div class="global-error-toast__line">
          <span class="global-error-toast__line-label">{{ t('error.detailLabel') }}</span>
          <p class="global-error-toast__detail">{{ formatRequestErrorDetail(toast) || t('error.noDetail') }}</p>
        </div>
      </div>
    </div>
  </Teleport>

  <Teleport to="body">
    <div class="global-success-toast-layer">
      <div
        v-for="toast in globalSuccessToasts"
        :key="toast.id"
        class="global-success-toast"
        role="status"
        aria-live="polite"
      >
        <span>{{ toast.message }}</span>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/**
 * 层级（#448）：错误提示必须高于任何弹窗（最大 150），低于 `WindowControls` 的 1000。
 * PC 与手机端同时挂载本组件，保证 `api/client.ts` 与跨端 Composable 的全局提示在双端均可见。
 */
.global-error-toast-layer {
  position: fixed;
  top: calc(8px + env(safe-area-inset-top, 0px));
  right: calc(8px + env(safe-area-inset-right, 0px));
  z-index: 300;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 12px;
  pointer-events: none;
}

.global-error-toast {
  display: grid;
  gap: 10px;
  width: min(392px, calc(100vw - 16px));
  padding: 14px 15px;
  border: 1px solid color-mix(in srgb, var(--state-danger) 38%, var(--border-default) 62%);
  border-radius: 22px;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--state-danger) 10%, var(--surface-overlay) 90%) 0%, color-mix(in srgb, var(--surface-panel-deep) 82%, var(--state-danger) 18%) 100%);
  color: color-mix(in srgb, var(--state-danger) 72%, var(--text-primary) 28%);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.24);
  backdrop-filter: blur(16px);
  pointer-events: auto;
}

.global-error-toast__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.global-error-toast__title {
  min-width: 0;
  margin: 0;
  color: color-mix(in srgb, var(--state-danger) 92%, var(--text-primary) 8%);
  font-size: 1.08rem;
  font-weight: 700;
  line-height: 1.15;
}

.global-error-toast__actions {
  display: flex;
  align-items: center;
  gap: 0;
  flex-shrink: 0;
}

.global-error-toast__close {
  position: relative;
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border: none;
  border-radius: 999px;
  background: color-mix(in srgb, var(--surface-panel) 82%, transparent);
  color: inherit;
  cursor: pointer;
  padding: 0;
  line-height: 1;
  font-size: 1.08rem;
  transition: transform 0.15s ease, background 0.15s ease;
  isolation: isolate;
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--border-default) 72%, transparent),
    0 0 0 1px color-mix(in srgb, var(--state-danger) 10%, transparent);
}

.global-error-toast__countdown-svg {
  --countdown-duration: 5000ms;
  --countdown-delay: 0ms;
  position: absolute;
  inset: 0;
  display: block;
  width: 34px;
  height: 34px;
  transform: rotate(-90deg);
  overflow: visible;
  pointer-events: none;
  z-index: 0;
}

.global-error-toast__countdown-track,
.global-error-toast__countdown-progress {
  fill: none;
  stroke-width: 4;
}

.global-error-toast__countdown-track {
  stroke: color-mix(in srgb, var(--state-danger) 14%, var(--border-default) 86%);
}

.global-error-toast__countdown-progress {
  stroke: color-mix(in srgb, var(--state-danger) 82%, white 18%);
  stroke-linecap: round;
  stroke-dasharray: 94.2478;
  stroke-dashoffset: 94.2478;
  animation-name: error-toast-countdown;
  animation-duration: var(--countdown-duration, 5000ms);
  animation-timing-function: linear;
  animation-delay: var(--countdown-delay, 0ms);
  animation-fill-mode: forwards;
  will-change: stroke-dashoffset;
}

.global-error-toast__close:hover {
  transform: translateY(-1px);
  background: color-mix(in srgb, var(--state-danger) 10%, var(--surface-panel) 90%);
}

.global-error-toast__close-icon {
  position: relative;
  z-index: 1;
  display: block;
  transform: translateY(-0.5px);
}

.global-error-toast__line-label {
  display: block;
  margin-bottom: 2px;
  color: color-mix(in srgb, var(--text-secondary) 70%, var(--state-danger) 30%);
  font-size: 0.69rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.global-error-toast__line {
  display: grid;
  gap: 3px;
}

.global-error-toast__path {
  display: block;
  color: color-mix(in srgb, var(--state-info) 68%, var(--text-primary) 32%);
  font-family: "IBM Plex Mono", "SFMono-Regular", Consolas, monospace;
  font-size: 0.78rem;
  line-height: 1.42;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.global-error-toast__detail {
  margin: 0;
  color: color-mix(in srgb, var(--state-danger) 88%, var(--text-primary) 12%);
  font-size: 0.92rem;
  line-height: 1.42;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.global-success-toast {
  width: min(360px, calc(100vw - 40px));
  min-height: 44px;
  padding: 10px 18px;
  border: 1px solid color-mix(in srgb, var(--state-success) 42%, var(--border-default) 58%);
  border-radius: 14px;
  background: color-mix(in srgb, var(--state-success) 18%, var(--surface-panel) 82%);
  color: color-mix(in srgb, var(--state-success) 78%, var(--text-primary) 22%);
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.16);
  font-size: 0.92rem;
  line-height: 1.3;
  text-align: center;
  pointer-events: none;
  animation: success-toast-drop 0.22s ease-out;
}

.global-success-toast-layer {
  position: fixed;
  top: calc(18px + env(safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  z-index: 300;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  pointer-events: none;
}

.global-success-toast span {
  flex: 1;
}

@keyframes success-toast-drop {
  from {
    opacity: 0;
    transform: translateY(-12px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes error-toast-countdown {
  from {
    stroke-dashoffset: 94.2478;
  }

  to {
    stroke-dashoffset: 0;
  }
}
</style>
