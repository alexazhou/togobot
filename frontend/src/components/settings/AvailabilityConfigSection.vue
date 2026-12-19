<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmAvailabilityConfig } from '../../types';
import InfoTooltip from '../ui/InfoTooltip.vue';
import ModalDialog from '../ui/ModalDialog.vue';
import FormField from '../ui/FormField.vue';

const props = withDefaults(defineProps<{
  config?: LlmAvailabilityConfig;
  defaults?: LlmAvailabilityConfig;
}>(), {
  config: () => ({}),
  defaults: () => ({ retry_count: 7 }),
});

const emit = defineEmits<{
  save: [config: LlmAvailabilityConfig];
}>();

const { t } = useI18n();

const visible = ref(false);
const retryCount = ref<number | null>(null);

const hasChanges = computed(() => {
  const current = props.config?.retry_count ?? null;
  const draft = retryCount.value === undefined || (retryCount.value as unknown) === '' ? null : retryCount.value;
  return draft !== current;
});

function openDialog(): void {
  retryCount.value = props.config?.retry_count ?? null;
  visible.value = true;
}

function handleReset(): void {
  retryCount.value = null;
}

function closeDialog(): void {
  visible.value = false;
}

function handleSave(): void {
  const raw = retryCount.value;
  if (raw == null || Number.isNaN(Number(raw))) {
    emit('save', { retry_count: null });
  } else {
    const clamped = Math.max(0, Math.min(20, Math.trunc(Number(raw))));
    emit('save', { retry_count: clamped });
  }
  closeDialog();
}

function displayRetryCount(): string {
  const val = props.config?.retry_count;
  const def = props.defaults?.retry_count ?? 7;
  if (val == null) {
    return `自动 (${def})`;
  }
  return t('settings.models.retryCountUnit', { count: val });
}
</script>

<template>
  <section class="availability-config-section">
    <div class="availability-config-header">
      <h4>
        {{ t('settings.models.availabilityTitle') }}
        <InfoTooltip position="right" :text="t('settings.models.availabilityDesc')" />
      </h4>
      <button type="button" class="ghost-button" data-test="availability-edit" @click="openDialog">
        {{ t('common.edit') }}
      </button>
    </div>

    <div class="availability-config-tags">
      <span class="availability-tag" data-test="availability-retry-tag">
        <span class="availability-tag-label">{{ t('settings.models.retryCount') }}</span>
        <span class="availability-tag-value">{{ displayRetryCount() }}</span>
      </span>
    </div>

    <ModalDialog
      :open="visible"
      :title="t('settings.models.availabilityTitle')"
      eyebrow="Availability"
      :width="440"
      :z-index="120"
      @close="closeDialog"
    >
      <div class="availability-form">
        <FormField
          :label="t('settings.models.retryCount')"
          :hint="t('settings.models.retryCountDesc')"
        >
          <div class="input-with-clear">
            <input
              v-model.number="retryCount"
              type="number"
              class="gu-input number-input"
              min="0"
              max="20"
              step="1"
              data-test="availability-retry-input"
              :placeholder="`自动 (${defaults?.retry_count ?? 7})`"
            />
            <button
              v-if="retryCount !== null"
              type="button"
              class="clear-btn"
              @click="handleReset"
            >
              ⟳
            </button>
          </div>
        </FormField>
      </div>

      <template #footer-trailing>
        <button type="button" class="secondary-button" @click="closeDialog">
          {{ t('common.cancel') }}
        </button>
        <button type="button" class="secondary-button" data-test="availability-save" :disabled="!hasChanges" @click="handleSave">
          {{ t('common.confirm') }}
        </button>
      </template>
    </ModalDialog>
  </section>
</template>

<style scoped>
.availability-config-section {
  margin-bottom: 24px;
}

.availability-config-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

.availability-config-header h4 {
  margin: 0;
  color: var(--text-strong);
  font-size: 0.95rem;
}

.availability-config-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.availability-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  background: var(--panel-bg);
  border: 1px solid var(--panel-border);
  font-size: 0.84rem;
}

.availability-tag-label {
  color: var(--muted);
}

.availability-tag-value {
  color: var(--text-strong);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.availability-form {
  display: grid;
  gap: 12px;
}

.number-input {
  height: auto;
  padding: 8px 12px;
}

.input-with-clear {
  position: relative;
}

.input-with-clear .number-input {
  padding-right: 32px;
}

.clear-btn {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  border: none;
  background: none;
  color: var(--muted);
  cursor: pointer;
  padding: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: color 0.15s ease;
}

.clear-btn:hover {
  color: var(--text-strong);
}

.number-input[type="number"] {
  -moz-appearance: textfield;
}

.number-input[type="number"]::-webkit-outer-spin-button,
.number-input[type="number"]::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
</style>
