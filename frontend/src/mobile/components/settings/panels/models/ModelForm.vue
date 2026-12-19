<script setup lang="ts">
/**
 * 设置面板 ·「模型服务」→ 模型编辑表单（#512，对齐 PC `ModelEditorDialog.vue`）。
 *
 * 表单状态与三条关键语义**不再由本文件实现**，而是复用跨端
 * `composables/settings/useModelFormState.ts`（PC 用的是同一个）：
 * 1. **未暴露字段原样带回**：`enabled` / `temperature` / `thinking_default` 编辑器不暴露，
 *    但保存时必须先铺开被编辑对象再覆盖表单字段；
 * 2. `input` 提交前 `Set` 去重并**强制补 `text`**；
 * 3. `extra_params` 非法 JSON 要**拦住并提示**，不能静默存空。
 *
 * 形态差异保留在两侧外壳里：PC 把 context / headers / extraParams 各做成一个内嵌子块
 * （各自带模态），手机端全部内联进同一个表单，`context` 与 `extra` 收进「高级」折叠区
 * ——393px 上三层嵌套浮层不可用，字段集合保持一致。
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmModelConfig } from '../../../../../types';
import { useModelFormState } from '../../../../../composables/settings/useModelFormState';
import SettingsSection from '../../SettingsSection.vue';

const props = defineProps<{
  /** 编辑态传入被编辑的模型；新建传 null。 */
  initial: LlmModelConfig | null;
}>();

const emit = defineEmits<{
  save: [model: LlmModelConfig];
  cancel: [];
}>();

const { t } = useI18n();

const PROTOCOL_OPTIONS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
] as const;

const {
  fields: form,
  headerRows,
  errorMessage: formError,
  isCreating,
  isDirty,
  canSave,
  load,
  toggleInput,
  addHeaderRow,
  removeHeaderRow,
  validateExtraParams,
  buildModel,
} = useModelFormState({
  initial: () => props.initial,
  t: (key, params) => t(key, params ?? {}),
});

function getModalityLetter(type: string): string {
  if (type === 'text') return 'T';
  if (type === 'image') return 'I';
  if (type === 'audio') return 'A';
  if (type === 'video') return 'V';
  return type.slice(0, 1).toUpperCase();
}

const protocolChoices = computed<{ value: string; label: string }[]>(() => {
  const current = form.value.protocol.trim();
  const base: { value: string; label: string }[] = PROTOCOL_OPTIONS.map((item) => ({ ...item }));
  if (current && !base.some((item) => item.value === current)) {
    base.push({ value: current, label: current });
  }
  return base;
});

const INPUT_TYPES = [
  { value: 'text', label: t('settings.models.modalities.text') },
  { value: 'image', label: t('settings.models.modalities.image') },
  { value: 'audio', label: t('settings.models.modalities.audio') },
  { value: 'video', label: t('settings.models.modalities.video') },
];

type FormSubView = 'main' | 'protocol' | 'advanced';
const subView = ref<FormSubView>('main');

// 手机端是「进入即编辑」：`initial` 变化（父组件切换编辑对象）时重置表单。
// 注意必须写在 `subView` 声明之后——watch 带 `immediate` 会立刻执行，提前引用会撞 TDZ。
watch(() => props.initial, (initial) => {
  load(initial);
  subView.value = 'main';
}, { immediate: true });

const currentProtocolLabel = computed(() => {
  const found = protocolChoices.value.find((item) => item.value === form.value.protocol);
  return found ? found.label : form.value.protocol || 'OpenAI';
});

/** 「高级」页返回主表前先校验 `extra_params`，非法就留在原页并给提示。 */
function finishAdvanced(): void {
  if (!validateExtraParams()) {
    return;
  }
  subView.value = 'main';
}

function handleSave(): void {
  if (!canSave.value) {
    return;
  }
  try {
    emit('save', buildModel());
  } catch (error) {
    formError.value = error instanceof Error && error.message
      ? error.message
      : t('settings.models.extraParamsInvalid');
  }
}

function handleBack(): boolean {
  if (subView.value !== 'main') {
    subView.value = 'main';
    return true;
  }
  return false;
}

defineExpose({ handleBack });
</script>

<template>
  <div class="mx-stack">
    <!-- 协议单选子视图 -->
    <template v-if="subView === 'protocol'">
      <SettingsSection :title="t('settings.models.protocolLabel')">
        <div class="mx-panel-block" role="radiogroup" :aria-label="t('settings.models.protocolLabel')">
          <button
            v-for="opt in protocolChoices"
            :key="opt.value"
            type="button"
            class="mx-check-option"
            :class="{ 'is-selected': form.protocol === opt.value }"
            role="radio"
            :aria-checked="form.protocol === opt.value"
            :data-test="`protocol-option-${opt.value}`"
            @click="form.protocol = opt.value; subView = 'main'"
          >
            <span class="mx-check-option__label mx-input-opt-label">
              <span
                class="modality-mini-badge"
                :class="`modality-mini-badge--${opt.value}`"
              >{{ getModalityLetter(opt.value) }}</span>
              <span>{{ opt.label }}</span>
            </span>
            <span
              v-if="form.protocol === opt.value"
              class="mx-check-option__mark"
              aria-hidden="true"
            >✓</span>
          </button>
        </div>
      </SettingsSection>
    </template>

    <!-- 高级选项独立子菜单 -->
    <template v-else-if="subView === 'advanced'">
      <SettingsSection :title="t('settings.models.contextConfigTitle')" :hint="t('settings.models.leaveBlankForGlobal')">
        <div class="mx-panel-block">
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.models.contextWindowTokens') }}</span>
            <input v-model.number="form.context_window_tokens" class="mx-kv-row__input" type="number" inputmode="numeric" :placeholder="t('settings.models.emptyPlaceholder')" />
          </label>
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.models.reserveOutputTokens') }}</span>
            <input v-model.number="form.reserve_output_tokens" class="mx-kv-row__input" type="number" inputmode="numeric" :placeholder="t('settings.models.emptyPlaceholder')" />
          </label>
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.models.compactTriggerRatio') }}</span>
            <input v-model.number="form.compact_trigger_ratio" class="mx-kv-row__input" type="number" step="0.01" inputmode="decimal" :placeholder="t('settings.models.emptyPlaceholder')" />
          </label>
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.models.compactSummaryMaxTokens') }}</span>
            <input v-model.number="form.compact_summary_max_tokens" class="mx-kv-row__input" type="number" inputmode="numeric" :placeholder="t('settings.models.emptyPlaceholder')" />
          </label>
        </div>
      </SettingsSection>

      <SettingsSection title="Extra Headers">
        <div class="mx-panel-block">
          <div v-for="(row, index) in headerRows" :key="index" class="mx-kv-row">
            <input v-model="row.key" class="mx-kv-row__input mx-kv-row__input--left" type="text" placeholder="Header" />
            <input v-model="row.value" class="mx-kv-row__input" type="text" placeholder="Value" />
            <button type="button" class="mx-inline-link--danger" @click="removeHeaderRow(index)">
              {{ t('common.delete') }}
            </button>
          </div>
          <button type="button" class="mx-cell-action mx-cell-action--primary" @click="addHeaderRow()">
            {{ t('settings.models.addHeader') }}
          </button>
        </div>
      </SettingsSection>

      <SettingsSection :title="t('settings.models.extraParams')">
        <div class="mx-panel-block">
          <div class="mx-kv-textarea-wrap">
            <textarea
              v-model="form.extra_params"
              class="mx-kv-textarea"
              rows="5"
              spellcheck="false"
              placeholder="{ }"
            />
          </div>
        </div>
      </SettingsSection>

      <p v-if="formError" class="mx-inline-error">{{ formError }}</p>

      <SettingsSection>
        <div class="mx-panel-block">
          <button type="button" class="mx-cell-action mx-cell-action--primary" data-test="advanced-done" @click="finishAdvanced">
            {{ t('common.confirm') }}
          </button>
        </div>
      </SettingsSection>
    </template>

    <template v-else>
      <SettingsSection>
        <div class="mx-panel-block">
          <label class="mx-kv-row">
            <span class="mx-kv-row__label">{{ t('settings.models.modelNameLabel') }}</span>
            <input
              v-model="form.name"
              class="mx-kv-row__input"
              data-test="model-name"
              type="text"
              placeholder="gpt-4o-mini"
            />
          </label>

          <button
            type="button"
            class="mx-kv-row mx-kv-row--link"
            data-test="model-protocol-row"
            @click="subView = 'protocol'"
          >
            <span class="mx-kv-row__label">{{ t('settings.models.protocolLabel') }}</span>
            <span class="mx-kv-row__right">
              <span class="mx-kv-row__value">{{ currentProtocolLabel }}</span>
              <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
            </span>
          </button>
        </div>
      </SettingsSection>

      <SettingsSection :title="t('settings.models.inputLabel')">
        <div class="mx-panel-block">
          <button
            v-for="opt in INPUT_TYPES"
            :key="opt.value"
            type="button"
            class="mx-check-option"
            :class="{ 'is-selected': form.input.includes(opt.value), 'is-locked': opt.value === 'text' }"
            :aria-pressed="form.input.includes(opt.value)"
            :disabled="opt.value === 'text'"
            @click="toggleInput(opt.value)"
          >
            <span class="mx-check-option__label mx-input-opt-label">
              <span
                class="modality-mini-badge"
                :class="`modality-mini-badge--${opt.value}`"
              >{{ getModalityLetter(opt.value) }}</span>
              <span>{{ opt.label }}</span>
            </span>
            <span
              v-if="form.input.includes(opt.value)"
              class="mx-check-option__mark"
              aria-hidden="true"
            >✓</span>
          </button>
        </div>
      </SettingsSection>

      <SettingsSection>
        <div class="mx-panel-block">
          <button
            type="button"
            class="mx-kv-row mx-kv-row--link"
            data-test="open-advanced"
            @click="subView = 'advanced'"
          >
            <span class="mx-kv-row__label">{{ t('settings.models.advancedFields') }}</span>
            <span class="mx-kv-row__right">
              <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
            </span>
          </button>
        </div>
      </SettingsSection>

      <p v-if="formError" class="mx-inline-error">{{ formError }}</p>

      <!-- 独立操作段落（iOS Table View 无框动作行） -->
      <SettingsSection :hint="!isCreating ? t('settings.models.unexposedKeptHint') : undefined">
        <div class="mx-panel-block">
          <button type="button" class="mx-cell-action mx-cell-action--primary" data-test="model-save" :disabled="!canSave || !isDirty" @click="handleSave">
            {{ t('common.save') }}
          </button>
          <button v-if="isDirty" type="button" class="mx-cell-action" data-test="model-cancel" @click="emit('cancel')">
            {{ t('common.cancel') }}
          </button>
        </div>
      </SettingsSection>
    </template>
  </div>
</template>

<style scoped>

.mx-check-option {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 46px;
  padding: 11px 14px;
  border: 0;
  border-top: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 0.94rem;
  text-align: left;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-check-option:first-child {
  border-top: 0;
}

.mx-check-option:active:not(:disabled) {
  background: var(--surface-panel-muted);
}

.mx-check-option.is-locked {
  cursor: default;
}

.mx-check-option__mark {
  color: var(--state-info);
  font-size: 1rem;
  font-weight: 700;
}

.mx-check-option.is-locked .mx-check-option__mark {
  opacity: 0.7;
}

.mx-menu-expand {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  padding: 12px 14px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 0.9rem;
  font-weight: 500;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-menu-expand:active {
  background: var(--surface-panel-muted);
}

.mx-menu-expand__arrow {
  font-size: 1rem;
  color: var(--text-tertiary);
}

.mx-input-opt-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.modality-mini-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 0.7rem;
  font-weight: 700;
  line-height: 1;
  border: 1px solid transparent;
}

.modality-mini-badge--text {
  color: #6366f1;
  background: color-mix(in srgb, #6366f1 14%, var(--surface-panel) 86%);
  border-color: color-mix(in srgb, #6366f1 34%, transparent);
}

.modality-mini-badge--image {
  color: #0284c7;
  background: color-mix(in srgb, #0284c7 14%, var(--surface-panel) 86%);
  border-color: color-mix(in srgb, #0284c7 34%, transparent);
}

.modality-mini-badge--audio {
  color: #059669;
  background: color-mix(in srgb, #059669 14%, var(--surface-panel) 86%);
  border-color: color-mix(in srgb, #059669 34%, transparent);
}

.modality-mini-badge--video {
  color: #e11d48;
  background: color-mix(in srgb, #e11d48 14%, var(--surface-panel) 86%);
  border-color: color-mix(in srgb, #e11d48 34%, transparent);
}

</style>
