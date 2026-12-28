<script setup lang="ts">
import { useI18n } from 'vue-i18n';

const open = defineModel<boolean>('open', { default: false });

withDefaults(defineProps<{
  title: string;
  eyebrow?: string;
  compact?: boolean;
}>(), {
  eyebrow: '',
  compact: false,
});

const { t } = useI18n();
</script>

<template>
  <section class="advanced-card" :class="{ 'advanced-card--compact': compact }">
    <button
      type="button"
      class="advanced-toggle"
      :aria-expanded="open"
      @click="open = !open"
    >
      <div>
        <p v-if="eyebrow" class="advanced-eyebrow">{{ eyebrow }}</p>
        <strong>{{ title }}</strong>
      </div>
      <span class="advanced-toggle__state">{{ open ? t('common.collapse') : t('common.expand') }}</span>
    </button>

    <div v-if="open" class="advanced-body">
      <slot />
    </div>
  </section>
</template>

<style scoped>
.advanced-card {
  border: 1px solid var(--panel-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--surface-soft) 84%, var(--panel-bg) 16%);
  overflow: hidden;
}

.advanced-toggle {
  width: 100%;
  min-height: 52px;
  padding: 10px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
}

.advanced-eyebrow {
  margin: 0 0 2px;
  color: var(--muted);
  font-size: 0.68rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.advanced-toggle strong {
  color: var(--text-strong);
  font-size: 0.94rem;
}

.advanced-toggle__state {
  color: var(--muted);
  font-size: 0.76rem;
  flex-shrink: 0;
}

.advanced-body {
  padding: 0 14px 14px;
}

.advanced-card--compact {
  border-radius: 10px;
}

.advanced-card--compact .advanced-toggle {
  min-height: 34px;
  padding: 6px 12px;
}

.advanced-card--compact .advanced-toggle strong {
  font-size: 0.86rem;
}

.advanced-card--compact .advanced-body {
  padding: 0 12px 12px;
}
</style>
