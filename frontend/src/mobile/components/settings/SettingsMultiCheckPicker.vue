<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import SettingsSection from './SettingsSection.vue';

export interface MultiCheckPickerOption {
  value: string;
  label: string;
  sub?: string;
  dataTest?: string;
}

const props = withDefaults(defineProps<{
  title: string;
  options: MultiCheckPickerOption[];
  modelValue: string[];
  emptyText?: string;
}>(), {
  emptyText: undefined,
});

const emit = defineEmits<{
  toggle: [value: string];
  confirm: [];
}>();

const { t } = useI18n();

function isSelected(value: string): boolean {
  return props.modelValue.includes(value);
}
</script>

<template>
  <div class="mx-stack">
    <SettingsSection :title="title">
      <button
        v-for="opt in options"
        :key="opt.value"
        type="button"
        class="mx-menu-row mx-pick-row"
        role="checkbox"
        :aria-checked="isSelected(opt.value)"
        :data-test="opt.dataTest"
        @click="emit('toggle', opt.value)"
      >
        <span class="mx-menu-row__main">
          <span class="mx-menu-row__label">{{ opt.label }}</span>
          <span v-if="opt.sub" class="mx-menu-row__sub">{{ opt.sub }}</span>
        </span>
        <span class="mx-menu-row__right">
          <span v-if="isSelected(opt.value)" class="mx-check-mark" aria-hidden="true">✓</span>
        </span>
      </button>
      <p v-if="options.length === 0" class="mx-hint">{{ emptyText ?? t('common.none') }}</p>
      <button type="button" class="mx-cell-action mx-cell-action--primary" @click="emit('confirm')">
        {{ t('common.confirm') }}
      </button>
    </SettingsSection>
  </div>
</template>
