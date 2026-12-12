<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import SettingsSection from './SettingsSection.vue';

export interface CheckPickerOption {
  value: string;
  label: string;
  sub?: string;
  note?: string;
  group?: string;
  dataTest?: string;
}

export type SettingsOption = CheckPickerOption;

const props = withDefaults(
  defineProps<{
    options: CheckPickerOption[];
    modelValue: string | null | undefined;
    title?: string;
    showCancel?: boolean;
    rowClass?: string;
    disabled?: boolean;
    preventReselect?: boolean;
  }>(),
  {
    title: undefined,
    showCancel: true,
    rowClass: undefined,
    disabled: false,
    preventReselect: false,
  },
);

const emit = defineEmits<{
  select: [value: string];
  cancel: [];
}>();

const { t } = useI18n();

const hasGroups = computed(() => props.options.some((opt) => Boolean(opt.group)));

const groupedSections = computed(() => {
  const map = new Map<string, CheckPickerOption[]>();
  for (const opt of props.options) {
    const key = opt.group || props.title || '';
    const list = map.get(key);
    if (list) {
      list.push(opt);
    } else {
      map.set(key, [opt]);
    }
  }
  return [...map.entries()].map(([sectionTitle, items]) => ({ title: sectionTitle, items }));
});

function choose(value: string): void {
  if (props.disabled) {
    return;
  }
  if (props.preventReselect && value === props.modelValue) {
    return;
  }
  emit('select', value);
}

function subTextOf(opt: CheckPickerOption): string | undefined {
  return opt.sub ?? opt.note;
}
</script>

<template>
  <div v-if="hasGroups" class="mx-stack" role="radiogroup">
    <SettingsSection
      v-for="section in groupedSections"
      :key="section.title"
      :title="section.title || undefined"
    >
      <button
        v-for="opt in section.items"
        :key="opt.value"
        type="button"
        class="mx-menu-row mx-pick-row"
        :class="[rowClass, { 'is-active': modelValue === opt.value }]"
        role="radio"
        :aria-checked="modelValue === opt.value"
        :disabled="disabled"
        :data-test="opt.dataTest"
        @click="choose(opt.value)"
      >
        <span class="mx-menu-row__main">
          <span class="mx-menu-row__label">{{ opt.label }}</span>
          <span v-if="subTextOf(opt)" class="mx-menu-row__sub">{{ subTextOf(opt) }}</span>
        </span>
        <span class="mx-menu-row__right">
          <span v-if="modelValue === opt.value" class="mx-check-mark" aria-hidden="true">✓</span>
        </span>
      </button>
    </SettingsSection>
    <SettingsSection v-if="showCancel">
      <button type="button" class="mx-cell-action" :disabled="disabled" @click="emit('cancel')">
        {{ t('common.cancel') }}
      </button>
    </SettingsSection>
  </div>

  <SettingsSection v-else-if="title !== undefined" :title="title">
    <div role="radiogroup">
      <button
        v-for="opt in options"
        :key="opt.value"
        type="button"
        class="mx-menu-row mx-pick-row"
        :class="[rowClass, { 'is-active': modelValue === opt.value }]"
        role="radio"
        :aria-checked="modelValue === opt.value"
        :disabled="disabled"
        :data-test="opt.dataTest"
        @click="choose(opt.value)"
      >
        <span class="mx-menu-row__main">
          <span class="mx-menu-row__label">{{ opt.label }}</span>
          <span v-if="subTextOf(opt)" class="mx-menu-row__sub">{{ subTextOf(opt) }}</span>
        </span>
        <span class="mx-menu-row__right">
          <span v-if="modelValue === opt.value" class="mx-check-mark" aria-hidden="true">✓</span>
        </span>
      </button>
    </div>
    <button v-if="showCancel" type="button" class="mx-cell-action" :disabled="disabled" @click="emit('cancel')">
      {{ t('common.cancel') }}
    </button>
  </SettingsSection>

  <div v-else class="mx-panel-block" role="radiogroup">
    <button
      v-for="opt in options"
      :key="opt.value"
      type="button"
      class="mx-menu-row mx-pick-row"
      :class="[rowClass, { 'is-active': modelValue === opt.value }]"
      role="radio"
      :aria-checked="modelValue === opt.value"
      :disabled="disabled"
      :data-test="opt.dataTest"
      @click="choose(opt.value)"
    >
      <span class="mx-menu-row__main">
        <span class="mx-menu-row__label">{{ opt.label }}</span>
        <span v-if="subTextOf(opt)" class="mx-menu-row__sub">{{ subTextOf(opt) }}</span>
      </span>
      <span class="mx-menu-row__right">
        <span v-if="modelValue === opt.value" class="mx-check-mark" aria-hidden="true">✓</span>
      </span>
    </button>
    <button v-if="showCancel" type="button" class="mx-cell-action" :disabled="disabled" @click="emit('cancel')">
      {{ t('common.cancel') }}
    </button>
  </div>
</template>
