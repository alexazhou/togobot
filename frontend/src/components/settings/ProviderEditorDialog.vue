<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmProviderConfig } from '../../types';
import { getProviderPresets } from '../../api';
import ToggleSwitch from '../ui/ToggleSwitch.vue';
import CustomSelect from '../ui/CustomSelect.vue';
import ModalDialog from '../ui/ModalDialog.vue';
import FormField from '../ui/FormField.vue';
import PasswordInput from '../ui/PasswordInput.vue';
import BaseUrlSection from './BaseUrlSection.vue';

type EditorMode = 'create' | 'edit';

const providerPresets = ref<Record<string, { label: string; [key: string]: string }>>({});
const SERVICE_TYPES = computed(() =>
  Object.entries(providerPresets.value).map(([value, v]) => ({ value, label: v.label }))
);
const URL_PROTOCOL_TYPES = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
];

const emit = defineEmits<{
  save: [provider: LlmProviderConfig];
}>();

const { t } = useI18n();

const visible = ref(false);
const mode = ref<EditorMode>('create');

const urlsForm = ref<{ type: string; url: string }[]>([]);

onMounted(async () => {
  await loadPresets();
});

async function loadPresets() {
  try {
    providerPresets.value = await getProviderPresets();
  } catch (e) {
    console.error('Failed to load provider presets:', e);
  }
}

const form = ref({
  name: '',
  enable: true,
  type: 'other',
  api_key: '',
});

function handleTypeChange() {
  // 不自动填充 URL，留空时后端会自动使用预设 URL
}

const isCreating = computed(() => mode.value === 'create');
const dialogTitle = computed(() => (
  isCreating.value ? t('settings.models.newProviderTitle', 'New Provider') : (form.value.name || t('settings.models.detailFallback'))
));
const dialogEyebrow = computed(() => (isCreating.value ? 'New Provider' : 'Provider Detail'));

const canSave = computed(() => {
  return form.value.name.trim().length > 0 && form.value.api_key.trim().length > 0;
});

const currentTypePresetUrls = computed(() => {
  const preset = providerPresets.value[form.value.type];
  if (!preset) return {};
  return Object.fromEntries(
    Object.entries(preset).filter(([k]) => k !== 'label')
  );
});

function closeDialog(): void {
  visible.value = false;
}

function openCreate(): void {
  mode.value = 'create';
  urlsForm.value = [{ type: 'openai', url: '' }];
  form.value = {
    name: '',
    enable: true,
    type: 'other',
    api_key: '',
  };
  visible.value = true;
  void loadPresets();
}

function openEdit(provider: LlmProviderConfig): void {
  mode.value = 'edit';

  urlsForm.value = [];
  if (provider.urls) {
    for (const [k, v] of Object.entries(provider.urls)) {
      if (v) urlsForm.value.push({ type: k, url: v });
    }
  }

  form.value = {
    name: provider.name,
    enable: provider.enable ?? true,
    type: provider.type || 'other',
    api_key: provider.api_key || '',
  };
  visible.value = true;
  void loadPresets();
}

function handleSave(): void {
  if (!canSave.value) return;

  try {
    const urlsToSave: Record<string, string> = {};
    urlsForm.value.forEach(item => {
      if (item.url.trim()) urlsToSave[item.type] = item.url.trim();
    });

    const provider: LlmProviderConfig = {
      name: form.value.name.trim(),
      enable: form.value.enable,
      type: form.value.type as any,
      api_key: form.value.api_key.trim(),
      urls: urlsToSave,
      models: [], // to be merged by parent
    };
    emit('save', provider);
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
    :width="760"
    @close="closeDialog"
  >
    <template #head-extra>
      <div style="margin-top: 14px;">
        <ToggleSwitch variant="inline" :checked="form.enable" :label="form.enable ? t('settings.models.enabled') : t('settings.models.disabled')" @toggle="form.enable = $event" />
      </div>
    </template>

        <div class="gu-form-grid">
          <FormField :label="t('settings.models.typeLabel')">
            <CustomSelect
              v-model="form.type"
              :options="SERVICE_TYPES"
              class="select-skin"
              @update:model-value="handleTypeChange"
            />
          </FormField>

          <FormField :label="t('settings.models.nameLabel')">
            <input v-model="form.name" type="text" class="gu-input" :readonly="!isCreating" placeholder="e.g. OpenAI" />
          </FormField>

          <FormField label="Base URLs" wide>
            <BaseUrlSection
              :urls="urlsForm"
              :protocol-types="URL_PROTOCOL_TYPES"
              :preset-urls="currentTypePresetUrls"
              @save="urlsForm = $event"
            />
          </FormField>

          <FormField label="API Key" wide>
            <PasswordInput
              v-model="form.api_key"
              input-class="gu-input gu-input--flex"
              placeholder="sk-..."
            />
          </FormField>
        </div>

        <template #footer-trailing>
      <button type="button" class="secondary-button" @click="closeDialog">{{ t('common.cancel') }}</button>
      <button type="button" class="secondary-button" :disabled="!canSave" @click="handleSave">{{ t('common.confirm') }}</button>
    </template>
  </ModalDialog>
</template>

<style scoped>
/* Inherit from existing styles */
:deep(.select-skin .custom-select__button) { min-height: 40px; height: 40px; padding: 0 12px; border-radius: 12px; font-size: 0.88rem; border-color: var(--panel-border); background: var(--panel-bg); }
:deep(.select-skin .custom-select__button:hover), :deep(.select-skin.is-open .custom-select__button) { border-color: var(--focus-border); }
:deep(.select-skin .custom-select__option) { min-height: 38px; padding: 0 12px; font-size: 0.88rem; border-radius: 8px; }
</style>
