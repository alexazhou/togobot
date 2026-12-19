<script setup lang="ts">
/**
 * 设置面板 ·「模型服务」→ Provider 编辑表单（#512，对齐 PC `ProviderEditorDialog.vue`）。
 *
 * 字段、类型下拉、URL 行、必填校验与提交对象组装**不再由本文件实现**，而是复用跨端
 * `composables/settings/useProviderFormState.ts`（PC 用的是同一个）：
 * - `canSave = name.trim() && api_key.trim()`；
 * - `urls` 只载入有值行、保存时空 URL 不入库；
 * - `models: []` 交父组件合并（PC 同约定）；
 * - `type` 选项来自后端预设且 `other` 始终可选；预设 URL 只作 placeholder，不自动填充。
 *
 * 形态差异保留在两侧外壳里：PC 是模态对话框（含 `PasswordInput` / `CustomSelect`），
 * 手机端是面板内的下一层视图（`SettingsCheckPicker` / `SettingsToggle`）。
 * 编辑态名字只读的理由同 PC：默认模型槽位里存的是 `模型名@provider名`，改名会让已有引用失配。
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmProviderConfig } from '../../../../../types';
import {
  PROVIDER_URL_PROTOCOLS,
  useProviderFormState,
  type ProviderPresets,
} from '../../../../../composables/settings/useProviderFormState';
import SettingsCheckPicker from '../../SettingsCheckPicker.vue';
import SettingsToggle from '../../SettingsToggle.vue';

const props = defineProps<{
  /** `getProviderPresets()` 的返回；加载失败时为空对象，此时仍可选 `other`。 */
  presets: ProviderPresets;
  /** 编辑态传入被编辑的 provider；新建传 null。 */
  initial: LlmProviderConfig | null;
}>();

const emit = defineEmits<{
  save: [provider: LlmProviderConfig];
  cancel: [];
}>();

const { t } = useI18n();

const {
  fields: form,
  urlsForm,
  isCreating,
  canSave,
  typeOptions,
  presetUrls,
  load,
  addUrlRow,
  removeUrlRow,
  buildProvider,
} = useProviderFormState({
  initial: () => props.initial,
  presets: () => props.presets,
  t: (key, params) => t(key, params ?? {}),
});

/** 协议下拉的候选（与 PC `URL_PROTOCOL_TYPES` 同源）。 */
const URL_PROTOCOLS = PROVIDER_URL_PROTOCOLS;

const apiKeyVisible = ref(false);
type SubView = 'main' | 'type' | { kind: 'urlProto'; index: number };
const subView = ref<SubView>('main');

function snapshotProviderForm(): string {
  return JSON.stringify({ form: form.value, urlsForm: urlsForm.value });
}

const initialSnapshot = ref(snapshotProviderForm());
const isDirty = computed(() => snapshotProviderForm() !== initialSnapshot.value);

// 手机端「进入即编辑」：父组件切换编辑对象时重置表单。
// 必须写在 `subView` 声明之后（`immediate` 会立刻执行，提前引用会撞 TDZ）。
watch(() => props.initial, (initial) => {
  load(initial);
  initialSnapshot.value = snapshotProviderForm();
  subView.value = 'main';
}, { immediate: true });

const selectedTypeLabel = computed(
  () => typeOptions.value.find((o) => o.value === form.value.type)?.label || form.value.type,
);

function handleSave(): void {
  if (!canSave.value) {
    return;
  }
  emit('save', buildProvider());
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
  <!-- 子菜单：服务类型选择 -->
  <SettingsCheckPicker
    v-if="subView === 'type'"
    :options="typeOptions"
    :model-value="form.type"
    @select="form.type = $event; subView = 'main'"
    @cancel="subView = 'main'"
  />

  <!-- 子菜单：Base URL 协议选择 -->
  <SettingsCheckPicker
    v-else-if="typeof subView === 'object' && subView.kind === 'urlProto'"
    :options="URL_PROTOCOLS.map((proto) => ({ value: proto, label: proto }))"
    :model-value="urlsForm[subView.index]?.type"
    @select="urlsForm[subView.index].type = $event; subView = 'main'"
    @cancel="subView = 'main'"
  />

  <!-- 主表单：iOS Key-Value 列表 -->
  <div v-else class="mx-panel-block">
    <div class="mx-kv-row">
      <span class="mx-kv-row__label">{{ t('settings.models.enabled') }}</span>
      <SettingsToggle
        :model-value="form.enable"
        :label="t('settings.models.enabled')"
        @update:model-value="form.enable = $event"
      />
    </div>

    <button type="button" class="mx-kv-row mx-kv-row--link" @click="subView = 'type'">
      <span class="mx-kv-row__label">{{ t('settings.models.typeLabel') }}</span>
      <span class="mx-kv-row__right">
        <span class="mx-kv-row__value">{{ selectedTypeLabel }}</span>
        <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
      </span>
    </button>

    <label class="mx-kv-row">
      <span class="mx-kv-row__label">{{ t('settings.models.nameLabel') }}</span>
      <input
        v-model="form.name"
        class="mx-kv-row__input"
        data-test="provider-name"
        type="text"
        :readonly="!isCreating"
        :placeholder="t('settings.models.namePlaceholder')"
      />
    </label>

    <div class="mx-kv-row">
      <span class="mx-kv-row__label">API Key</span>
      <div class="mx-secret-kv">
        <input
          v-model="form.api_key"
          class="mx-kv-row__input"
          data-test="provider-key"
          :type="apiKeyVisible ? 'text' : 'password'"
          autocomplete="off"
          spellcheck="false"
        />
        <button
          type="button"
          class="mx-eye-btn"
          :aria-label="apiKeyVisible ? t('settings.models.hideKey') : t('settings.models.showKey')"
          @click="apiKeyVisible = !apiKeyVisible"
        >
          <svg v-if="!apiKeyVisible" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
            <line x1="1" y1="1" x2="23" y2="23"/>
          </svg>
          <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
            <circle cx="12" cy="12" r="3"/>
          </svg>
        </button>
      </div>
    </div>

    <div class="mx-url-group">
      <div class="mx-url-group__head">Base URLs</div>
      <div v-for="(row, index) in urlsForm" :key="index" class="mx-url-entry">
        <button type="button" class="mx-kv-row mx-kv-row--link" @click="subView = { kind: 'urlProto', index }">
          <span class="mx-kv-row__label">{{ row.type }}</span>
          <span class="mx-kv-row__right">
            <span class="mx-kv-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
        <div class="mx-kv-row">
          <input
            v-model="row.url"
            class="mx-kv-row__input mx-kv-row__input--left"
            type="text"
            inputmode="url"
            :placeholder="presetUrls[row.type] || 'https://'"
          />
          <button type="button" class="mx-inline-link--danger" @click="removeUrlRow(index)">
            {{ t('common.delete') }}
          </button>
        </div>
      </div>
      <button type="button" class="mx-text-action-row" data-test="add-url" @click="addUrlRow()">
        {{ t('settings.models.addUrl') }}
      </button>
    </div>

    <button type="button" class="mx-cell-action mx-cell-action--primary" data-test="provider-save" :disabled="!canSave || !isDirty" @click="handleSave">
      {{ t('common.save') }}
    </button>
    <button v-if="isDirty" type="button" class="mx-cell-action" data-test="provider-cancel" @click="emit('cancel')">
      {{ t('common.cancel') }}
    </button>
    <p v-if="!canSave" class="mx-panel-note">
      {{ t('settings.models.providerRequireHint') }}
    </p>
  </div>
</template>

<style scoped>
.mx-secret-kv {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.mx-eye-btn {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  padding: 4px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}

.mx-url-group {
  border-top: 1px solid var(--border-subtle);
}

.mx-url-group__head {
  padding: 10px 14px 4px;
  color: var(--text-secondary);
  font-size: 0.78rem;
  font-weight: 600;
}

.mx-url-entry {
  border-top: 1px solid var(--border-subtle);
}
</style>
