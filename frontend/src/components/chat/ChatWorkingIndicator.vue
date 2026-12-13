<script setup lang="ts">
import { useI18n } from 'vue-i18n';

withDefaults(defineProps<{
  agentId: number;
  name: string;
  avatarUrl: string;
  variant?: 'stream' | 'bar';
  dockBottom?: boolean;
  aboveQueue?: boolean;
}>(), {
  variant: 'stream',
  dockBottom: false,
  aboveQueue: false,
});

const emit = defineEmits<{
  click: [agentId: number];
}>();

const { t } = useI18n();
</script>

<template>
  <button
    v-if="variant === 'bar'"
    type="button"
    class="mx-working"
    :aria-label="t('chat.processing', { name })"
    @click="emit('click', agentId)"
  >
    <img
      class="mx-working__avatar"
      :src="avatarUrl"
      :alt="name"
      width="22"
      height="22"
    />
    <span class="mx-working__text">{{ t('chat.processing', { name }) }}</span>
    <span class="mx-working__dots" aria-hidden="true">
      <i></i><i></i><i></i>
    </span>
    <span class="mx-working__chevron" aria-hidden="true">›</span>
  </button>

  <div
    v-else
    class="working-indicator working-indicator--clickable"
    :class="{
      'working-indicator--dock-bottom': dockBottom,
      'working-indicator--above-queue': aboveQueue,
    }"
    role="button"
    tabindex="0"
    @click="emit('click', agentId)"
    @keydown.enter="emit('click', agentId)"
  >
    <img
      class="working-indicator-avatar"
      :src="avatarUrl"
      :alt="`${name} avatar`"
    />
    <span class="working-indicator-text">{{ t('chat.processing', { name }) }}</span>
    <span class="working-indicator-dots">
      <span class="dot"></span>
      <span class="dot"></span>
      <span class="dot"></span>
    </span>
    <span class="working-indicator-icon" aria-hidden="true">›</span>
  </div>
</template>

<style scoped>
:global(html.bp-compact) .working-indicator {
  padding: 10px 8px;
  font-size: 0.76rem;
}

.working-indicator {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  color: var(--text-secondary);
  font-size: 0.78rem;
  animation: working-fade-in 0.25s ease-out;
}

.working-indicator--dock-bottom {
  margin-top: auto;
}

.working-indicator--above-queue {
  margin-bottom: -12px;
}

.working-indicator--clickable {
  cursor: pointer;
  border-radius: 8px;
  transition: background 0.15s ease;
}

.working-indicator--clickable:hover {
  background: color-mix(in srgb, var(--border-default) 20%, transparent);
}

.working-indicator-avatar {
  width: 24px;
  height: 24px;
  box-sizing: border-box;
  border-radius: 6px;
  object-fit: contain;
  flex-shrink: 0;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--border-strong) 30%, transparent);
  background: color-mix(in srgb, var(--surface-elevated) 84%, var(--border-default) 16%);
}

.working-indicator-text {
  color: var(--text-primary);
  font-weight: 500;
}

.working-indicator-dots {
  display: inline-flex;
  gap: 3px;
  align-items: center;
}

.working-indicator-dots .dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--text-secondary);
  animation: working-dot-pulse 1.4s infinite ease-in-out;
}

.working-indicator-dots .dot:nth-child(2) {
  animation-delay: 0.2s;
}

.working-indicator-dots .dot:nth-child(3) {
  animation-delay: 0.4s;
}

.working-indicator-icon {
  margin-left: 6px;
  font-size: 1rem;
  line-height: 1;
  color: var(--text-secondary);
  opacity: 0.75;
  transition: opacity 0.15s ease, color 0.15s ease, transform 0.15s ease;
}

.working-indicator--clickable:hover .working-indicator-icon {
  opacity: 1;
  color: var(--text-primary);
  transform: translateX(2px);
}

.mx-working {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 10px 4px;
  padding: 7px 10px;
  border: 0;
  border-radius: 14px;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 0.78rem;
  text-align: left;
  cursor: pointer;
  animation: working-fade-in 0.18s ease-out;
}

.mx-working:active {
  opacity: 0.72;
}

.mx-working__avatar {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  object-fit: cover;
}

.mx-working__text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.mx-working__dots {
  flex: 0 0 auto;
  display: inline-flex;
  gap: 3px;
}

.mx-working__dots i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.3;
  animation: mx-working-dot 1.1s ease-in-out infinite;
}

.mx-working__dots i:nth-child(2) {
  animation-delay: 0.15s;
}

.mx-working__dots i:nth-child(3) {
  animation-delay: 0.3s;
}

.mx-working__chevron {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-size: 1rem;
  line-height: 1;
}

@keyframes working-dot-pulse {
  0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
  40% { opacity: 1; transform: scale(1); }
}

@keyframes mx-working-dot {
  0%, 80%, 100% { opacity: 0.25; }
  40% { opacity: 1; }
}

@keyframes working-fade-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (prefers-reduced-motion: reduce) {
  .working-indicator,
  .mx-working {
    animation: none;
  }
  .working-indicator-dots .dot,
  .mx-working__dots i {
    animation: none;
    opacity: 0.6;
  }
}
</style>
