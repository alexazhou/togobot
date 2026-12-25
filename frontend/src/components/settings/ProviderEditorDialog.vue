<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmProviderConfig } from '../../types';
import { getProviderPresets } from '../../api';
import { useProviderFormState, type ProviderPresets } from '../../composables/settings/useProviderFormState';
import ToggleSwitch from '../ui/ToggleSwitch.vue';
import CustomSelect from '../ui/CustomSelect.vue';
import ModalDialog from '../ui/ModalDialog.vue';
import FormField from '../ui/FormField.vue';
import PasswordInput from '../ui/PasswordInput.vue';
import BaseUrlSection from './BaseUrlSection.vue';

const providerPresets = ref<ProviderPresets>({});
const URL_PROTOCOL_TYPES = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
];

const emit = defineEmits<{
  save: [provider: LlmProviderConfig];
}>();

const { t } = useI18n();

const visible = ref(false);
/** 编辑态的原对象；`null` = 新建（`useProviderFormState` 据此判定 `isCreating`）。 */
const editingProvider = ref<LlmProviderConfig | null>(null);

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

/**
 * 字段、类型选项、URL 行、必填校验与提交对象组装全部来自跨端
 * `useProviderFormState`（手机 `ProviderForm` 用的是同一个）；本弹窗只剩桌面端外壳。
 */
const {
  fields: form,
  urlsForm,
  isCreating,
  canSave,
  typeOptions: SERVICE_TYPES,
  presetUrls: currentTypePresetUrls,
  load,
  addUrlRow,
  buildProvider,
} = useProviderFormState({
  initial: () => editingProvider.value,
  presets: () => providerPresets.value,
  t: (key, params) => t(key, params ?? {}),
});

function handleTypeChange() {
  // 不自动填充 URL，留空时后端会自动使用预设 URL
}

const dialogTitle = computed(() => (
  isCreating.value ? t('settings.models.newProviderTitle', 'New Provider') : (form.value.name || t('settings.models.detailFallback'))
));
const dialogEyebrow = computed(() => (isCreating.value ? 'New Provider' : 'Provider Detail'));

function closeDialog(): void {
  visible.value = false;
}

function openCreate(): void {
  editingProvider.value = null;
  load(null);
  addUrlRow('openai', '');
  visible.value = true;
  void loadPresets();
}

function openEdit(provider: LlmProviderConfig): void {
  editingProvider.value = provider;
  load(provider);
  visible.value = true;
  void loadPresets();
}

function handleSave(): void {
  if (!canSave.value) {
    return;
  }

  try {
    emit('save', buildProvider());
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
:deep(.select-skin .custom-select__button:hover), :deep(.select-skin.is-open .custom-select__button) { border-color: var(--focus-border); color: var(--state-info); }
:deep(.select-skin .custom-select__option) { min-height: 38px; padding: 0 12px; font-size: 0.88rem; border-radius: 8px; }
</style>
