<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmProviderConfig } from '../../types';
import type { ModelSelectProviderOption } from '../../utils/modelPickerOptions';
import InfoTooltip from '../ui/InfoTooltip.vue';
import ModelSelect from '../ui/ModelSelect.vue';
import FormField from '../ui/FormField.vue';

const props = defineProps<{
  label: string;
  description: string;
  modelValue: string | null;
  providers: LlmProviderConfig[];
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const { t } = useI18n();

const modelProviders = computed<ModelSelectProviderOption[]>(() => props.providers
  .filter(provider => provider.enable && provider.models.length > 0)
  .map(provider => ({
    name: provider.name,
    models: provider.models.map(model => ({
      name: model.name,
      input: model.input && model.input.length ? model.input : null,
    })),
  })));
</script>

<template>
  <FormField>
    <template #label>
      {{ label }}
      <InfoTooltip :text="description" />
    </template>
    <ModelSelect
      :model-value="modelValue"
      :providers="modelProviders"
      :placeholder="t('common.notConfigured', '未配置')"
      @update:model-value="emit('update:modelValue', $event)"
    />
  </FormField>
</template>
