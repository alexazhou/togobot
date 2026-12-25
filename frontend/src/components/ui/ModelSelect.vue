<script setup lang="ts">
/**
 * 通用模型选择器：左栏分组（供应商 / 系统槽位），右栏该组模型，模型条目可带 T/I/A/V 模态徽标。
 *
 * 默认自行从后端读取当前模型配置（`/config/frontend.json`）。
 * 特殊场景（如模型设置页要展示尚未保存的供应商配置）可通过 `providers` 传入。
 * 值的落地格式：条目给了 `value` 用它（如「自动」= ''、槽位 = `<key>@system`），
 * 否则缺省 `${模型名}@${分组名}`（与后端 `llmService.resolve_model` 一致）。
 */
import { computed, onBeforeUnmount, onMounted, ref, type CSSProperties } from 'vue';
import { useI18n } from 'vue-i18n';
import { getFrontendConfig } from '../../api';
import { buildModelSelectProviders, type ModelSelectModelOption, type ModelSelectProviderOption } from '../../utils/modelPickerOptions';
import type { AvailableModelOption, ModelSlotOption } from '../../types';
import HoverTooltip from './HoverTooltip.vue';

const props = withDefaults(defineProps<{
  modelValue: string | null;
  /** 外部传入的模型分组；不传则组件自行从后端获取。 */
  providers?: ModelSelectProviderOption[];
  placeholder?: string;
  disabled?: boolean;
  /** 紧凑尺寸（与 `CustomSelect` 的 compact 一致，用于表单行内小控件）。 */
  compact?: boolean;
}>(), {
  providers: undefined,
  placeholder: undefined,
  disabled: false,
  compact: false,
});

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const { t } = useI18n();

const rootRef = ref<HTMLElement | null>(null);
const buttonRef = ref<HTMLElement | null>(null);
const dropdownRef = ref<HTMLElement | null>(null);
const open = ref(false);
const previewGroupName = ref('');
const fetchedSlots = ref<ModelSlotOption[]>([]);
const fetchedAvailableModels = ref<AvailableModelOption[]>([]);

const effectiveProviders = computed<ModelSelectProviderOption[]>(() => {
  if (props.providers !== undefined) return props.providers;
  return buildModelSelectProviders({
    slots: fetchedSlots.value,
    availableModels: fetchedAvailableModels.value,
    t: (key, params) => t(key, params ?? {}),
  });
});

function modelValueOf(provider: ModelSelectProviderOption, model: ModelSelectModelOption): string {
  return model.value ?? `${model.name}@${provider.name}`;
}

/** 直接选项（无二级菜单，如「自动」）中与当前值匹配的那项。 */
const selectedDirect = computed(() => effectiveProviders.value.find((provider) => (
  provider.value !== undefined && provider.value === props.modelValue
)) ?? null);

/** 当前选中值所在的分组（用于左栏 ✓ 与右栏默认展开的组）。 */
const selectedProvider = computed(() => effectiveProviders.value.find((provider) => (
  provider.value === undefined
  && provider.models.some((model) => modelValueOf(provider, model) === props.modelValue)
)) ?? null);

// 右栏展示的分组：仅在打开时取选中分组，之后跟随真实 hover；hover 直接选项（自动）时为空，右栏收起。
const displayProvider = computed(() => previewGroupName.value);

const dropdownStyle = computed<CSSProperties>(() => {
  if (!buttonRef.value) return {};
  const rect = buttonRef.value.getBoundingClientRect();
  return {
    position: 'fixed',
    top: `${rect.bottom + 4}px`,
    left: `${rect.left}px`,
  };
});

const displayProviderOption = computed(() => (
  effectiveProviders.value.find(p => p.value === undefined && p.name === displayProvider.value) ?? null
));

const modelsForDisplayProvider = computed(() => displayProviderOption.value?.models ?? []);

function isSelectedProvider(provider: ModelSelectProviderOption): boolean {
  if (provider.value !== undefined) {
    return provider.value === props.modelValue;
  }
  return provider.name === selectedProvider.value?.name;
}

function isSelectedModel(model: ModelSelectModelOption): boolean {
  if (!displayProviderOption.value) return false;
  return modelValueOf(displayProviderOption.value, model) === props.modelValue;
}

const MODALITY_MAP: Record<string, string> = {
  text: 'T',
  image: 'I',
  audio: 'A',
  video: 'V',
};

function getModalityLetter(type: string): string {
  return MODALITY_MAP[type] ?? type.charAt(0).toUpperCase();
}

function getModalityFullName(type: string): string {
  const nameMap: Record<string, string> = {
    text: t('settings.models.modalities.text', '文本'),
    image: t('settings.models.modalities.image', '图片'),
    audio: t('settings.models.modalities.audio', '声音'),
    video: t('settings.models.modalities.video', '视频'),
  };
  return nameMap[type] ?? type;
}

/** 当前值对应的展示信息（按钮回显 + 失效判断都用它）。 */
const selectedModel = computed(() => {
  for (const provider of effectiveProviders.value) {
    if (provider.value !== undefined) continue;
    for (const model of provider.models) {
      if (modelValueOf(provider, model) === props.modelValue) {
        return { provider, model, value: modelValueOf(provider, model) };
      }
    }
  }
  return null;
});

const displayLabel = computed(() => {
  if (selectedDirect.value) return selectedDirect.value.label ?? selectedDirect.value.name;
  if (!props.modelValue) return '';
  if (selectedModel.value) return selectedModel.value.model.name;
  const atIndex = props.modelValue.indexOf('@');
  return atIndex === -1 ? props.modelValue : props.modelValue.substring(0, atIndex);
});

const displayProviderName = computed(() => {
  if (selectedDirect.value) return '';
  if (!props.modelValue) return '';
  if (selectedModel.value) {
    return selectedModel.value.provider.name === 'system' ? '' : selectedModel.value.provider.name;
  }
  const atIndex = props.modelValue.indexOf('@');
  if (atIndex === -1) return '';
  const provider = props.modelValue.substring(atIndex + 1);
  // 槽位值（`primary@system`）的 `system` 不是服务商，不挂供应商标签。
  return provider === 'system' ? '' : provider;
});

/** 非空且不在可选项里（供应商/模型被删除、禁用，或槽位已不存在）：原样回显并标「已不可用」。 */
const isUnavailable = computed(() => (
  Boolean(props.modelValue) && !selectedModel.value && !selectedDirect.value
));

function handleProviderHover(provider: ModelSelectProviderOption): void {
  // 直接选项（如「自动」）没有右栏内容，hover 到它时收起右栏，避免残留其它分组的模型。
  previewGroupName.value = provider.value !== undefined ? '' : provider.name;
}

function toggleMenu(): void {
  if (props.disabled) return;
  if (!open.value) {
    previewGroupName.value = selectedProvider.value?.name || '';
  }
  open.value = !open.value;
}

function closeMenu(): void {
  open.value = false;
}

function selectValue(value: string): void {
  emit('update:modelValue', value);
  closeMenu();
}

function clearSelection(): void {
  selectValue('');
}

function selectModel(model: ModelSelectModelOption): void {
  if (!displayProviderOption.value) return;
  selectValue(modelValueOf(displayProviderOption.value, model));
}

function handleDocumentPointerDown(event: PointerEvent): void {
  if (!open.value) return;
  const target = event.target;
  if (!(target instanceof Node)) return;
  const inRoot = rootRef.value?.contains(target);
  const inDropdown = dropdownRef.value?.contains(target);
  if (!inRoot && !inDropdown) {
    closeMenu();
  }
}

function handleEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) {
    closeMenu();
  }
}

onMounted(async () => {
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  document.addEventListener('keydown', handleEscape);
  if (props.providers !== undefined) return;
  try {
    const config = await getFrontendConfig();
    fetchedSlots.value = config?.model_slots ?? [];
    fetchedAvailableModels.value = config?.available_models ?? [];
  } catch (error) {
    console.error('[ModelSelect] load frontend config failed', error);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', handleDocumentPointerDown);
  document.removeEventListener('keydown', handleEscape);
});
</script>

<template>
  <div ref="rootRef" class="model-select" :class="{ 'is-open': open, 'is-disabled': disabled, 'is-compact': compact }">
    <button
      ref="buttonRef"
      type="button"
      class="model-select__button"
      :disabled="disabled"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="toggleMenu"
    >
      <span class="model-select__label">
        <template v-if="modelValue || selectedDirect">
          <span class="model-select__label-text">{{ displayLabel }}</span>
          <HoverTooltip v-if="displayProviderName" :text="t('settings.models.providerLabel', '供应商')" position="bottom">
            <span class="model-select__label-tag">{{ displayProviderName }}</span>
          </HoverTooltip>
          <span v-if="isUnavailable" class="model-select__label-unavailable">
            （{{ t('agent.modelUnavailable') }}）
          </span>
        </template>
        <template v-else>{{ placeholder || t('common.notConfigured', '未配置') }}</template>
      </span>
      <div class="model-select__controls">
        <button
          v-if="modelValue && !disabled"
          type="button"
          class="model-select__clear-btn"
          :title="t('common.clear', '清空')"
          aria-label="Clear selection"
          @click.stop="clearSelection"
        >
          <svg viewBox="0 0 16 16" class="model-select__clear-icon" aria-hidden="true">
            <path d="m4 4 8 8m0-8-8 8" />
          </svg>
        </button>
        <svg class="model-select__icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </div>
    </button>

    <Teleport to="body">
    <div
      v-if="open"
      ref="dropdownRef"
      class="model-select__dropdown"
      :class="{ 'is-left-only': !displayProviderOption }"
      :style="dropdownStyle"
    >
      <!-- 左侧：分组（供应商 / 系统槽位） -->
      <div class="model-select__panel model-select__panel--providers">
        <div class="model-select__panel-header">{{ t('settings.models.groupLabel', '分组') }}</div>
        <button
          v-for="p in effectiveProviders"
          :key="p.name"
          type="button"
          class="model-select__option"
          :class="{
            'is-selected': p.value !== undefined ? p.value === modelValue : p.name === selectedProvider?.name,
            'is-active': p.value === undefined
              && p.name === previewGroupName
              && p.name !== selectedProvider?.name,
          }"
          @mouseenter="handleProviderHover(p)"
          @click="p.value !== undefined ? selectValue(p.value) : (previewGroupName = p.name)"
        >
          <span>{{ p.label || p.name }}</span>
          <span class="model-select__indicators">
            <span v-if="isSelectedProvider(p)" class="model-select__check">✓</span>
            <span v-if="p.value === undefined" class="model-select__arrow">›</span>
          </span>
        </button>
      </div>

      <!-- 右侧：当前 hover 分组的模型；hover 直接选项（自动）时收起。 -->
      <div v-if="displayProviderOption" class="model-select__panel model-select__panel--models">
        <div class="model-select__panel-header">{{ t('settings.models.modelLabel', 'Model') }}</div>
        <template v-if="modelsForDisplayProvider.length">
          <button
            v-for="m in modelsForDisplayProvider"
            :key="m.value ?? m.name"
            type="button"
            class="model-select__option"
            :class="{ 'is-selected': isSelectedModel(m) }"
            @click="selectModel(m)"
          >
            <span class="model-select__option-name-wrap">
              <span>{{ m.name }}</span>
              <span v-if="m.input?.length" class="model-select__badges">
                <HoverTooltip
                  v-for="type in m.input"
                  :key="type"
                  :text="getModalityFullName(type)"
                  position="top"
                >
                  <span
                    class="model-select__badge"
                    :class="`model-select__badge--${type}`"
                  >
                    {{ getModalityLetter(type) }}
                  </span>
                </HoverTooltip>
              </span>
            </span>
            <span v-if="isSelectedModel(m)" class="model-select__check">✓</span>
          </button>
        </template>
        <p v-else class="model-select__empty">{{ t('common.notConfigured', '未配置') }}</p>
      </div>
    </div>
    </Teleport>
  </div>
</template>

<style scoped>
.model-select {
  position: relative;
}

.model-select__button {
  width: 100%;
  height: 38px;
  padding: 0 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  border: 1px solid var(--panel-border);
  border-radius: 12px;
  background: var(--panel-bg);
  color: var(--text-strong);
  cursor: pointer;
  font: inherit;
  text-align: left;
  box-sizing: border-box;
}

.model-select.is-compact .model-select__button {
  height: auto;
  min-height: 28px;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 13px;
}

.model-select__button:hover,
.model-select__button:focus-visible,
.model-select.is-open .model-select__button {
  border-color: var(--focus-border);
  color: var(--state-info);
}

.model-select__button:disabled {
  cursor: not-allowed;
  opacity: 0.7;
}

.model-select__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 4px;
}

.model-select__label-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-select__label-unavailable {
  flex: 0 0 auto;
  color: var(--warn);
  font-size: 0.72rem;
}

.model-select__label-tag {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  color: var(--accent);
  font-size: 0.72rem;
  font-weight: 500;
  white-space: nowrap;
}

.model-select__icon {
  width: 12px;
  height: 12px;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.model-select__dropdown {
  z-index: 9999;
  display: flex;
  min-width: 360px;
  max-width: 480px;
  border: 1px solid var(--panel-border);
  border-radius: 12px;
  background: var(--surface-popup);
  box-shadow: var(--shadow-popup);
  overflow: hidden;
}

/* 收起右栏时：下拉左边缘到右边缘 181px = 展开时的 1px 外边框 + 180px 左栏，
   右 1px 边框正好落在展开时分隔线的位置；左栏仍固定 180px 盒宽（溢出 1px 被裁剪），
   内部选项宽度与展开时保持一致。 */
.model-select__dropdown.is-left-only {
  min-width: 0;
  width: 181px;
}

.model-select__dropdown.is-left-only .model-select__panel--providers {
  border-right-color: transparent;
}

.model-select__panel {
  flex: 1;
  min-width: 0;
  max-height: 240px;
  overflow: auto;
  padding: 4px;
}

.model-select__panel--providers {
  flex: 0 0 180px;
  border-right: 1px solid var(--panel-border);
}

.model-select__panel--models {
  flex: 1;
}

.model-select__panel-header {
  padding: 6px 10px;
  color: var(--muted);
  font-size: 0.68rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.model-select__option {
  width: 100%;
  min-height: 34px;
  padding: 0 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-strong);
  cursor: pointer;
  font: inherit;
  font-size: 0.82rem;
  text-align: left;
  overflow: hidden;
}

.model-select__option > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-select__option:hover,
.model-select__option.is-active {
  background: var(--interactive-hover-neutral);
}

.model-select__option.is-selected,
.model-select__option.is-selected:hover {
  border-color: color-mix(in srgb, var(--focus-border) 42%, transparent);
  background: var(--interactive-selected);
}

.model-select__indicators {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

.model-select__check {
  color: var(--accent);
  font-size: 0.8rem;
}

.model-select__arrow {
  color: var(--muted);
  font-size: 1rem;
}

.model-select__option-name-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-select__badges {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

.model-select__badge {
  font-size: 0.58rem;
  font-weight: 700;
  line-height: 1;
  padding: 1px 3px;
  border-radius: 3px;
  border: 1px solid transparent;
  cursor: default;
}

.model-select__badge--text {
  color: #6366f1;
  background: color-mix(in srgb, #6366f1 14%, var(--panel-bg) 86%);
  border-color: color-mix(in srgb, #6366f1 34%, transparent);
}

.model-select__badge--image {
  color: #0284c7;
  background: color-mix(in srgb, #0284c7 14%, var(--panel-bg) 86%);
  border-color: color-mix(in srgb, #0284c7 34%, transparent);
}

.model-select__badge--audio {
  color: #059669;
  background: color-mix(in srgb, #059669 14%, var(--panel-bg) 86%);
  border-color: color-mix(in srgb, #059669 34%, transparent);
}

.model-select__badge--video {
  color: #e11d48;
  background: color-mix(in srgb, #e11d48 14%, var(--panel-bg) 86%);
  border-color: color-mix(in srgb, #e11d48 34%, transparent);
}

.model-select__controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.model-select__clear-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: color-mix(in srgb, var(--text-strong) 10%, transparent);
  color: var(--muted);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.15s ease;
}

.model-select__clear-btn:hover {
  background: color-mix(in srgb, var(--danger) 18%, transparent);
  color: var(--danger);
  transform: scale(1.08);
}

.model-select__clear-icon {
  width: 10px;
  height: 10px;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  fill: none;
}

.model-select__empty {
  padding: 8px 10px;
  margin: 0;
  color: var(--muted);
  font-size: 0.82rem;
}
</style>
