<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

/**
 * 下拉刷新指示器（#523）。
 *
 * 高度就是跟手位移：内容被它顶下去，松手回弹到 0 时高度归零——
 * 这样不需要给列表另套一层 `transform`，也就不会和列表既有的定位/粘性样式打架。
 * 文案零新增：读屏标签复用既有 `common.refresh`。
 */
const props = defineProps<{
  distance: number;
  armed: boolean;
  refreshing: boolean;
  pulling?: boolean;
  refreshed?: boolean;
  threshold: number;
}>();

const { t } = useI18n();

/** 转动角度：跟手从 0° 转到 180°（朝上提示松手刷新），封顶 180° 不再歪转。 */
const rotation = computed(() => Math.min(180, Math.round((props.distance / props.threshold) * 180)));

const visible = computed(() => props.refreshing || props.distance > 0);
const isDragging = computed(() => props.pulling ?? (props.distance > 0 && !props.refreshing));
const statusText = computed(() => {
  if (props.refreshing) {
    return t('mobile.refreshing');
  }
  return props.armed ? t('mobile.releaseToRefresh') : t('mobile.pullToRefresh');
});
</script>

<template>
  <div
    class="mx-ptr"
    :class="{
      'mx-ptr--dragging': isDragging,
      'mx-ptr--armed': armed && !refreshing,
      'mx-ptr--refreshing': refreshing,
      'mx-ptr--refreshed': !visible && refreshed,
    }"
    :style="{ height: `${refreshing ? threshold : distance}px` }"
    role="status"
    :aria-label="t('common.refresh')"
    :aria-hidden="!visible && !refreshed"
    data-test="pull-indicator"
  >
    <div v-if="visible" class="mx-ptr__content" :class="{ 'is-armed': armed && !refreshing }">
      <span class="mx-ptr__badge">
        <svg
          class="mx-ptr__icon"
          :class="{ 'mx-ptr__icon--armed': armed, 'mx-ptr__icon--spin': refreshing }"
          :style="refreshing ? undefined : { transform: `rotate(${rotation}deg)` }"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <circle
            v-if="refreshing"
            cx="12"
            cy="12"
            r="7.5"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-dasharray="33 15"
          />
          <path
            v-else
            d="M12 5v12M6 12l6 6 6-6"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </span>
      <span class="mx-ptr__label">{{ statusText }}</span>
    </div>

    <Transition name="mx-ptr-toast">
      <p v-if="!visible && refreshed" class="mx-ptr__toast" aria-live="polite" data-test="pull-refreshed-toast">
        <svg class="mx-ptr__toast-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M5 12.5l4.5 4.5L19 7.5"
            fill="none"
            stroke="currentColor"
            stroke-width="2.1"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span>{{ t('mobile.refreshed') }}</span>
      </p>
    </Transition>
  </div>
</template>

<style scoped>
.mx-ptr {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  color: var(--text-tertiary);
  /* 仅松手回弹 / 刷新结束收起时启用高度过渡 */
  transition: height 0.22s cubic-bezier(0.22, 1, 0.36, 1);
}

.mx-ptr--refreshed {
  overflow: visible;
}

/* 跟手拖拽阶段禁用过渡，确保高度与角度零延迟跟随手指 */
.mx-ptr--dragging {
  transition: none;
}

.mx-ptr__content {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px 5px 7px;
  border-radius: 999px;
  transition: background 0.16s ease, color 0.16s ease, transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1);
}

.mx-ptr__content.is-armed {
  background: color-mix(in srgb, var(--state-info) 16%, transparent);
  color: var(--state-info);
  transform: scale(1.06);
}

.mx-ptr__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1.5px solid transparent;
  transition: background 0.16s ease, border-color 0.16s ease;
}

.mx-ptr__content.is-armed .mx-ptr__badge {
  background: color-mix(in srgb, var(--state-info) 18%, transparent);
  border-color: var(--state-info);
}

.mx-ptr__icon {
  width: 16px;
  height: 16px;
  transition: color 0.16s ease;
}

.mx-ptr__icon--armed {
  color: var(--state-info);
}

.mx-ptr__icon--spin {
  width: 18px;
  height: 18px;
  color: var(--state-info);
  animation: mx-ptr-spin 0.8s linear infinite;
}

.mx-ptr__label {
  font-size: 0.78rem;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.mx-ptr__content.is-armed .mx-ptr__label {
  font-weight: 600;
}

.mx-ptr__toast {
  position: absolute;
  top: 10px;
  left: 50%;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin: 0;
  padding: 5px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--surface-elevated);
  color: var(--text-primary);
  font-size: 0.74rem;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.14);
  transform: translateX(-50%);
  pointer-events: none;
}

.mx-ptr__toast-icon {
  width: 13px;
  height: 13px;
  color: var(--state-info);
}

.mx-ptr-toast-enter-active,
.mx-ptr-toast-leave-active {
  transition: opacity 0.16s ease, transform 0.16s ease;
}

.mx-ptr-toast-enter-from,
.mx-ptr-toast-leave-to {
  opacity: 0;
  transform: translate(-50%, -6px);
}

@keyframes mx-ptr-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
