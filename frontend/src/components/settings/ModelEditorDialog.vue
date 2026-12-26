<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmContextConfig, LlmModelConfig } from '../../types';
import { useModelFormState } from '../../composables/settings/useModelFormState';
import ContextConfigSection from './ContextConfigSection.vue';
import ExtraParamsConfigSection from './ExtraParamsConfigSection.vue';
import KeyValueMapEditorModal from './KeyValueMapEditorModal.vue';
import CollapsibleCard from '../ui/CollapsibleCard.vue';
import ModalDialog from '../ui/ModalDialog.vue';
import FormField from '../ui/FormField.vue';

const props = defineProps<{
  contextConfigDefaults?: LlmContextConfig;
}>();

const emit = defineEmits<{
  save: [model: LlmModelConfig];
}>();

const { t } = useI18n();

const visible = ref(false);
/**
 * 正在编辑的原对象：表单只覆盖它暴露的字段，其余字段原样带回去。
 * 「先铺开原对象再覆盖表单字段」的唯一实现点在 `useModelFormState.buildModel()`——
 * 保存走的是「父组件整体替换」（`ModelsSettingsSection.handleModelSave` 里
 * `models[idx] = model`），丢掉任何字段都等于把它从配置里抹掉：`enabled` /
 * `temperature` 这类表单不暴露的字段曾在一次「编辑→确认」后被静默改写。
 */
const editingModel = ref<LlmModelConfig | null>(null);

const {
  fields: form,
  isCreating,
  canSave,
  contextConfig: contextConfigForComponent,
  headers,
  load,
  toggleInput,
  applyHeaders,
  applyContextConfig,
  setExtraParams,
  buildModel,
} = useModelFormState({
  initial: () => editingModel.value,
  t: (key, params) => t(key, params ?? {}),
});

const INPUT_OPTIONS = [
  { value: 'text', label: 'Text (T)' },
  { value: 'image', label: 'Image (I)' },
  { value: 'audio', label: 'Audio (A)' },
  { value: 'video', label: 'Video (V)' },
] as const;

const dialogTitle = computed(() => (
  isCreating.value ? t('settings.models.newModelTitle', 'New Model') : (form.value.name || t('settings.models.detailFallback'))
));
const dialogEyebrow = computed(() => (isCreating.value ? 'New Model' : 'Model Detail'));
const advancedOpen = ref(false);

function handleContextConfigSave(config: LlmContextConfig): void {
  applyContextConfig(config);
}

function handleHeadersConfigSave(next: Record<string, string>): void {
  applyHeaders(next);
}

function handleExtraParamsSave(paramsText: string): void {
  setExtraParams(paramsText);
}

function closeDialog(): void {
  visible.value = false;
}

function openCreate(): void {
  editingModel.value = null;
  load(null);
  advancedOpen.value = false;
  visible.value = true;
}

function openEdit(model: LlmModelConfig): void {
  editingModel.value = model;
  load(model);
  advancedOpen.value = false;
  visible.value = true;
}

function handleSave(): void {
  if (!canSave.value) {
    return;
  }

  try {
    emit('save', buildModel());
    closeDialog();
  } catch (error) {
    alert(error instanceof Error ? error.message : 'Invalid parameters');
  }
}

defineExpose({ openCreate, openEdit });
</script>

<template>
  <ModalDialog
    :open="visible"
    :title="dialogTitle"
    :eyebrow="dialogEyebrow"
    :width="600"
    @close="closeDialog"
  >
    <div class="gu-form-grid">
          <FormField :label="t('settings.models.modelNameLabel', 'Model Name')">
            <input
              id="model-editor-name"
              v-model="form.name"
              name="model_name"
              type="text"
              class="gu-input"
              placeholder="e.g. gpt-4o"
            />
          </FormField>

          <FormField :label="t('settings.models.protocolLabel', 'Protocol')">
            <select
              id="model-editor-protocol"
              v-model="form.protocol"
              name="protocol"
              class="gu-input gu-select"
            >
              <option value="openai">OpenAI</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </FormField>
        </div>

        <FormField
          :label="t('settings.models.inputLabel', 'Supported Input Types')"
          :hint="t('settings.models.inputHint', 'Text is always enabled. Models declaring Image can receive image messages.')"
          wide
        >
          <div class="input-types">
            <label
              v-for="opt in INPUT_OPTIONS"
              :key="opt.value"
              class="input-type-chip"
              :class="{ checked: form.input.includes(opt.value), disabled: opt.value === 'text' }"
            >
              <input
                type="checkbox"
                :checked="form.input.includes(opt.value)"
                :disabled="opt.value === 'text'"
                @change="toggleInput(opt.value)"
              />
              <span>{{ t(`settings.models.inputTypes.${opt.value}`, opt.label) }}</span>
            </label>
          </div>
        </FormField>

        <CollapsibleCard
          v-model:open="advancedOpen"
          eyebrow="Advanced"
          :title="t('settings.models.advanced')"
        >
          <div class="advanced-grid">
            <ContextConfigSection
              :config="contextConfigForComponent"
              :defaults="props.contextConfigDefaults"
              @save="handleContextConfigSave"
            />

            <KeyValueMapEditorModal
              :entries="headers"
              :title="t('settings.headersConfig.title')"
              :eyebrow="t('settings.headersConfig.eyebrow')"
              :empty-text="t('settings.headersConfig.empty')"
              :key-label="t('settings.headersConfig.keyLabel')"
              :value-label="t('settings.headersConfig.valueLabel')"
              :key-placeholder="t('settings.headersConfig.keyPlaceholder')"
              :value-placeholder="t('settings.headersConfig.valuePlaceholder')"
              :add-label="t('settings.headersConfig.add')"
              mask-strategy="sensitive-headers"
              @save="handleHeadersConfigSave"
            />

            <ExtraParamsConfigSection
              :model-name="form.name"
              :protocol="form.protocol"
              :params-text="form.extra_params"
              @save="handleExtraParamsSave"
            />
          </div>
        </CollapsibleCard>

        <template #footer-trailing>
      <button type="button" class="secondary-button" @click="closeDialog">{{ t('common.cancel') }}</button>
      <button type="button" class="secondary-button" :disabled="!canSave" @click="handleSave">{{ t('common.confirm') }}</button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.input-types { display: flex; flex-wrap: wrap; gap: 16px; }
.input-type-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 0; color: var(--muted); font-size: 0.88rem; cursor: pointer; user-select: none; transition: color 0.2s; }
.input-type-chip:hover:not(.disabled) { color: var(--text-strong); }
.input-type-chip.checked { color: var(--text-strong); }
.input-type-chip.disabled { opacity: 0.5; cursor: not-allowed; }
.input-type-chip input { accent-color: var(--accent); width: 16px; height: 16px; cursor: pointer; margin: 0; }
.input-type-chip.disabled input { cursor: not-allowed; }
.advanced-grid { padding-top: 12px; border-top: 1px solid var(--panel-border); display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
</style>
