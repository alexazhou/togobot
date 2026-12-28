<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { getProviderPresets, testLlmProvider, quickInit } from '../../api';
import CustomSelect from '../ui/CustomSelect.vue';
import CollapsibleCard from '../ui/CollapsibleCard.vue';
import ModalDialog from '../ui/ModalDialog.vue';
import PasswordInput from '../ui/PasswordInput.vue';
import ExtraParamsConfigSection from '../settings/ExtraParamsConfigSection.vue';
import type { LlmTestResult, LlmProviderConfig, LlmServiceType } from '../../types';

interface ProviderPreset {
  id: string;
  label: string;
  urls: Record<string, string>;
  protocols: LlmServiceType[];
}

const ALL_PROTOCOLS: { value: LlmServiceType; label: string }[] = [
  { value: 'openai', label: 'OpenAI (Compatible)' },
  { value: 'anthropic', label: 'Anthropic' },
];

const PROTOCOL_KEYS = ['openai', 'anthropic'] as const;

function buildProvidersFromPresets(presets: Record<string, { label: string; [key: string]: string }>): ProviderPreset[] {
  const list: ProviderPreset[] = [];
  for (const [id, preset] of Object.entries(presets)) {
    if (id === 'other' || !preset.label) continue;
    const protocols: LlmServiceType[] = [];
    const urls: Record<string, string> = {};
    for (const key of PROTOCOL_KEYS) {
      if (typeof preset[key] === 'string' && preset[key]) {
        protocols.push(key);
        urls[key] = preset[key];
      }
    }
    if (!protocols.length) continue;
    list.push({ id, label: preset.label, urls, protocols });
  }
  list.sort((a, b) => a.label.localeCompare(b.label));
  list.push({ id: 'other', label: '其他（自定义）', urls: {}, protocols: ['openai', 'anthropic'] });
  return list;
}

const PROVIDER_PARAMS_PLACEHOLDER = '{\n  "reasoning_effort": "high"\n}';

/**
 * 模型支持的输入类型（与模型编辑器 `ModelEditorDialog` 同一套取值与顺序，文案复用
 * `settings.models.inputTypes.*`）。`text` 是基线能力：常开、不可取消。
 */
const INPUT_OPTIONS = [
  { value: 'text', label: 'Text (T)' },
  { value: 'image', label: 'Image (I)' },
  { value: 'audio', label: 'Audio (A)' },
  { value: 'video', label: 'Video (V)' },
] as const;

/** 打开页面时的默认勾选：`text`（基线）+ `image`（Operator 2026-12-28 口径：默认勾选 image）。 */
const DEFAULT_INPUT_TYPES = ['text', 'image'];

const emit = defineEmits<{
  skip: [];
  done: [];
}>();

const { t } = useI18n();

const providers = ref<ProviderPreset[]>([]);
const selectedProviderId = ref('other');
const baseUrl = ref('');
const apiKey = ref('');
const model = ref('');
const extraParamsText = ref('');
const serviceType = ref<LlmServiceType>('openai');
const inputTypes = ref<string[]>([...DEFAULT_INPUT_TYPES]);
const advancedOpen = ref(false);
const isTesting = ref(false);
const isSaving = ref(false);
const testResult = ref<{ status: string; message: string; detail?: string } | null>(null);
const saveError = ref('');

onMounted(async () => {
  try {
    const presets = await getProviderPresets();
    providers.value = buildProvidersFromPresets(presets);
  } catch {
    // 获取失败时使用空列表，用户仍可通过"其他"自定义
    providers.value = [{ id: 'other', label: '其他（自定义）', urls: {}, protocols: ['openai', 'anthropic'] }];
  }
});

const selectedProvider = computed(() =>
  providers.value.find((p) => p.id === selectedProviderId.value) || providers.value[providers.value.length - 1] || { id: 'other', label: '其他', urls: {}, protocols: ['openai'] as LlmServiceType[] },
);

const isBuiltin = computed(() => selectedProvider.value.id !== 'other');

const resolvedUrl = computed(() => isBuiltin.value ? (selectedProvider.value.urls[resolvedType.value] || '') : baseUrl.value.trim());

const availableProtocols = computed(() => selectedProvider.value.protocols);

const resolvedType = computed(() => {
  if (!isBuiltin.value) return serviceType.value;
  // 内置厂商：如果当前选中的协议不在可用列表中，取第一个
  if (availableProtocols.value.includes(serviceType.value)) return serviceType.value;
  return availableProtocols.value[0];
});

const availableServiceTypes = computed(() =>
  ALL_PROTOCOLS.filter((st) => availableProtocols.value.includes(st.value)),
);

const providerOptions = computed(() =>
  providers.value.map((p) => ({ value: p.id, label: p.label })),
);

const serviceTypeOptions = computed(() =>
  availableServiceTypes.value.map((st) => ({ value: st.value, label: st.label })),
);

const canTest = computed(() => {
  return resolvedUrl.value !== ''
    && apiKey.value.trim() !== ''
    && model.value.trim() !== ''
    && !isTesting.value
    && !isSaving.value;
});

const canSave = computed(() => {
  return canTest.value && !isSaving.value;
});

function onProviderChange() {
  testResult.value = null;
  // 自动选中第一个可用协议
  serviceType.value = availableProtocols.value[0];
}

/**
 * 勾选/取消一个输入类型 —— 口径与模型编辑器 `useModelFormState.toggleInput` 一致：
 * `text` 是基线能力、点了也不动（且控件置灰）；其余类型按点击切换。
 */
function toggleInput(type: string): void {
  if (type === 'text') {
    return;
  }
  const index = inputTypes.value.indexOf(type);
  if (index >= 0) {
    inputTypes.value.splice(index, 1);
    return;
  }
  inputTypes.value.push(type);
}

/** 提交给后端的 `input`：去重并强制补 `text`（只留 `text` 时后端落盘口径同为「纯文本不写 input」）。 */
function normalizedInputTypes(): string[] {
  return Array.from(new Set([...inputTypes.value, 'text']));
}

function parseExtraParams(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(t('settings.models.extraParamsInvalid'));
  }

  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(t('settings.models.extraParamsObjectOnly'));
  }

  return parsed as Record<string, unknown>;
}

async function handleTest(): Promise<void> {
  isTesting.value = true;
  testResult.value = null;
  saveError.value = '';
  try {
    const parsedExtraParams = parseExtraParams(extraParamsText.value);
    const provider: LlmProviderConfig = {
      name: 'quick_init_temp',
      enable: true,
      type: (isBuiltin.value ? selectedProvider.value.id : 'other') as any,
      api_key: apiKey.value.trim(),
      urls: resolvedUrl.value ? { [resolvedType.value]: resolvedUrl.value } : {},
      models: []
    };
    const result: LlmTestResult = await testLlmProvider({
      provider,
      model: { 
        name: model.value.trim(), 
        protocol: resolvedType.value,
        context_config: null,
        extra_headers: null,
        extra_params: null
      },
    });
    const detailParts: string[] = [];
    if (result.detail?.duration_ms !== undefined) detailParts.push(`${result.detail.duration_ms}ms`);
    if (result.status !== 'ok' && result.detail?.raw_error) detailParts.push(result.detail.raw_error.slice(0, 120));
    testResult.value = {
      status: result.status,
      message: result.message,
      detail: detailParts.join(' · ') || undefined,
    };
  } catch (error) {
    testResult.value = {
      status: 'error',
      message: error instanceof Error ? error.message : t('quickInit.testError'),
    };
  } finally {
    isTesting.value = false;
  }
}

async function handleSave(): Promise<void> {
  isSaving.value = true;
  saveError.value = '';
  try {
    const providerType = isBuiltin.value ? selectedProvider.value.id : 'other';
    const parsedExtraParams = extraParamsText.value.trim() ? JSON.parse(extraParamsText.value) : undefined;
    const data = await quickInit({
      base_url: resolvedUrl.value,
      api_key: apiKey.value.trim(),
      model: model.value.trim(),
      type: providerType,
      protocol: resolvedType.value,
      extra_params: parsedExtraParams,
      input: normalizedInputTypes(),
    });
    if (data.status !== 'ok') {
      saveError.value = data.message || t('quickInit.saveFailed');
      return;
    }
    emit('done');
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : t('quickInit.saveFailedRetry');
  } finally {
    isSaving.value = false;
  }
}
</script>

<template>
  <!-- 遮罩由 ui/ModalDialog 提供。迁移前遮罩无点击关闭语义 ⇒ 不绑定 @close。
       窄屏内边距见样式区 `.quick-init-overlay`（inline padding 需要 !important 才能被媒体查询覆盖）。 -->
  <ModalDialog
    :open="true"
    bare
    overlay-class="quick-init-overlay"
    :z-index="70"
    overlay-padding="28px"
    overlay-background="rgba(6, 10, 16, 0.62)"
    overlay-blur="blur(10px)"
  >
    <section class="quick-init-dialog panel">
      <div class="quick-init-head">
        <p class="quick-init-eyebrow">{{ t('quickInit.eyebrow') }}</p>
        <h3>{{ t('quickInit.title') }}</h3>
        <p class="quick-init-desc">
          {{ t('quickInit.description') }}
        </p>
      </div>

      <div class="quick-init-form">
        <label class="form-label">
          <span class="label-text">{{ t('quickInit.provider', '厂商') }}</span>
          <CustomSelect
            v-model="selectedProviderId"
            :options="providerOptions"
            :disabled="isSaving"
            compact
            @update:model-value="onProviderChange"
          />
        </label>

        <label class="form-label">
          <span class="label-text">{{ t('quickInit.apiKey') }}</span>
          <PasswordInput
            v-model="apiKey"
            input-class="form-input"
            placeholder="sk-..."
            :disabled="isSaving"
            :show-title="t('quickInit.apiKeyShow')"
            :hide-title="t('quickInit.apiKeyHide')"
          />
        </label>

        <label class="form-label">
          <span class="label-text">{{ t('quickInit.serviceType') }}</span>
          <CustomSelect
            v-model="serviceType"
            :options="serviceTypeOptions"
            :disabled="isSaving"
            compact
          />
        </label>

        <label class="form-label">
          <span class="label-text">{{ t('quickInit.apiUrl') }}</span>
          <input
            :value="resolvedUrl"
            type="text"
            class="form-input"
            :class="{ 'form-input--readonly': isBuiltin }"
            :placeholder="isBuiltin ? '' : 'https://api.openai.com/v1'"
            :readonly="isBuiltin"
            :disabled="isSaving"
            @input="baseUrl = ($event.target as HTMLInputElement).value"
          />
          <span class="form-hint">{{ t('quickInit.apiUrlHint') }}</span>
        </label>

        <label class="form-label">
          <span class="label-text">{{ t('quickInit.modelName') }}</span>
          <input
            v-model="model"
            type="text"
            class="form-input"
            :placeholder="t('quickInit.modelPlaceholder')"
            :disabled="isSaving"
          />
        </label>

        <!-- 模型支持的输入类型：口径与模型编辑器同一套（`text` 为基线、不可取消）。 -->
        <div class="form-label">
          <span class="label-text">{{ t('settings.models.inputLabel') }}</span>
          <div class="input-types">
            <label
              v-for="opt in INPUT_OPTIONS"
              :key="opt.value"
              class="input-type-chip"
              :class="{ checked: inputTypes.includes(opt.value), disabled: opt.value === 'text' }"
              :data-input-type="opt.value"
            >
              <input
                type="checkbox"
                :checked="inputTypes.includes(opt.value)"
                :disabled="isSaving || opt.value === 'text'"
                :data-input-checkbox="opt.value"
                @change="toggleInput(opt.value)"
              />
              <span>{{ t(`settings.models.inputTypes.${opt.value}`, opt.label) }}</span>
            </label>
          </div>
          <span class="form-hint">{{ t('settings.models.inputHint') }}</span>
        </div>
      </div>

      <CollapsibleCard v-model:open="advancedOpen" :title="t('settings.models.advanced')">
        <ExtraParamsConfigSection
          :model-name="model"
          :protocol="resolvedType"
          :params-text="extraParamsText"
          @save="extraParamsText = $event"
        />
      </CollapsibleCard>

      <!-- test connection -->
      <div class="quick-init-test">
        <button
          type="button"
          class="secondary-button test-button"
          :disabled="!canTest"
          @click="handleTest"
        >
          {{ isTesting ? t('quickInit.testing') : t('quickInit.testButton') }}
        </button>

        <div
          v-if="testResult"
          class="test-result"
          :class="testResult.status === 'ok' ? 'test-result--ok' : 'test-result--error'"
        >
          <strong>{{ testResult.message }}</strong>
          <p v-if="testResult.detail">{{ testResult.detail }}</p>
        </div>
      </div>

      <!-- save error -->
      <div v-if="saveError" class="save-error">{{ saveError }}</div>

      <!-- actions -->
      <div class="quick-init-actions">
        <button type="button" class="ghost-button" :disabled="isSaving" @click="emit('skip')">
          {{ t('quickInit.skip') }}
        </button>
        <button
          type="button"
          class="secondary-button save-button"
          :disabled="!canSave"
          @click="handleSave"
        >
          {{ isSaving ? t('quickInit.completing') : t('quickInit.complete') }}
        </button>
      </div>
    </section>
  </ModalDialog>
</template>

<style scoped>
/* 遮罩参数由 ui/ModalDialog 的 overlay-* 逐项传入（28px / rgba(6,10,16,0.62) / blur(10px) /
   z-index 70）。inline style 优先级高于媒体查询，故窄屏以下是唯一需要 !important 的覆盖。 */

.quick-init-dialog {
  width: min(560px, 100%);
  max-height: calc(100vh - 56px);
  padding: 24px;
  display: grid;
  gap: 18px;
  overflow-y: auto;
  border-radius: 18px;
  border: 1px solid color-mix(in srgb, var(--interactive-focus-border) 32%, var(--border-default) 68%);
  background:
    linear-gradient(
      180deg,
      color-mix(in srgb, var(--surface-panel) 95%, transparent) 0%,
      color-mix(in srgb, var(--surface-panel-muted) 92%, transparent) 100%
    );
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.40);
}

.quick-init-head {
  display: grid;
  gap: 6px;
}

.quick-init-eyebrow {
  margin: 0;
  color: var(--text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.14em;
  font-size: 0.68rem;
}

.quick-init-head h3 {
  margin: 0;
  color: var(--text-primary);
  font-size: 1.18rem;
}

.quick-init-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: 0.86rem;
  line-height: 1.55;
}

.quick-init-form {
  display: grid;
  gap: 14px;
}

.form-label {
  display: grid;
  gap: 4px;
}

.label-text {
  font-size: 0.78rem;
  color: var(--text-primary);
  font-weight: 500;
}

.form-input {
  width: 100%;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  background: var(--surface-panel-muted);
  color: var(--text-primary);
  font-size: 0.88rem;
  outline: none;
  transition: border-color 0.18s ease;
  box-sizing: border-box;
}

.form-input:focus {
  border-color: var(--interactive-focus-border);
  box-shadow: 0 0 0 2px var(--interactive-focus-ring);
}

.form-input:disabled {
  opacity: 0.56;
}

.form-input--readonly {
  border-style: dashed;
  border-color: var(--muted, #7f91a4);
  border-width: 1.5px;
  background: var(--surface-page, #0b0f19);
  color: var(--muted, #7f91a4);
  cursor: not-allowed;
  opacity: 0.7;
}

.form-textarea {
  min-height: 120px;
  height: auto;
  padding: 10px 12px;
  resize: vertical;
}

.form-textarea--code {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  line-height: 1.5;
}

.form-hint {
  font-size: 0.72rem;
  color: var(--text-tertiary);
}

.input-types {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
}

.input-type-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
  color: var(--text-secondary);
  font-size: 0.86rem;
  cursor: pointer;
  user-select: none;
  transition: color 0.2s;
}

.input-type-chip:hover:not(.disabled) {
  color: var(--text-primary);
}

.input-type-chip.checked {
  color: var(--text-primary);
}

.input-type-chip.disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.input-type-chip input {
  accent-color: var(--interactive-focus-border);
  width: 15px;
  height: 15px;
  cursor: pointer;
  margin: 0;
}

.input-type-chip.disabled input {
  cursor: not-allowed;
}

.quick-init-test {
  display: grid;
  gap: 8px;
}

.test-button {
  width: 100%;
  height: 36px;
  font-size: 0.88rem;
}

.test-result {
  padding: 10px 14px;
  border-radius: 8px;
  font-size: 0.82rem;
  line-height: 1.5;
}

.test-result strong {
  display: block;
}

.test-result p {
  margin: 4px 0 0;
  opacity: 0.8;
  word-break: break-word;
}

.test-result--ok {
  border: 1px solid color-mix(in srgb, var(--state-success) 38%, var(--border-default) 62%);
  background: color-mix(in srgb, var(--state-success) 10%, var(--surface-panel) 90%);
  color: var(--state-success);
}

.test-result--error {
  border: 1px solid color-mix(in srgb, var(--state-danger) 34%, var(--border-default) 66%);
  background: color-mix(in srgb, var(--state-danger) 10%, var(--surface-panel) 90%);
  color: var(--state-danger);
}

.save-error {
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--state-danger) 34%, var(--border-default) 66%);
  background: color-mix(in srgb, var(--state-danger) 10%, var(--surface-panel) 90%);
  color: var(--state-danger);
  font-size: 0.82rem;
}

.quick-init-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.quick-init-actions > .ghost-button,
.quick-init-actions > .save-button {
  height: 36px;
  min-width: 88px;
  padding: 0 20px;
  font-size: 0.84rem;
}

.save-button {
  border-color: color-mix(in srgb, var(--state-success) 38%, var(--border-default) 62%);
  background: color-mix(in srgb, var(--state-success) 14%, var(--surface-panel) 86%);
}

.save-button:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--state-success) 58%, var(--interactive-focus-border) 42%);
  background: color-mix(in srgb, var(--state-success) 24%, var(--surface-panel) 76%);
  color: var(--state-success);
}

@media (max-width: 640px) {
  :global(.quick-init-overlay) {
    padding: 12px !important;
  }

  .quick-init-dialog {
    width: min(100%, calc(100vw - 24px));
    max-height: calc(100vh - 24px);
    padding: 16px;
  }
}
</style>
