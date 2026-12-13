/**
 * Provider（LLM 服务商）编辑表单的跨端无头状态机
 * （PC `ProviderEditorDialog.vue` ↔ 手机 `ProviderForm.vue` 共用）。
 *
 * 两端逐字一致的语义：
 * 1. `canSave = name.trim() && api_key.trim()`（只有这两项是必填）。
 * 2. `urls` 是「协议 → URL」多行：编辑态**只载入有值的行**，保存时**空 URL 不入库**。
 * 3. `models` 本表单不碰：提交时给空数组，由父组件用被编辑对象的 `models` 覆盖
 *    （PC 注释原文 `models: [] // to be merged by parent`）。
 * 4. `type` 选项来自后端 `getProviderPresets()`，`other` 必须始终可选（预设缺失时兜底）。
 * 5. 当前类型的预设 URL 只用作输入框 placeholder，**不自动填充**。
 *
 * 不含视图：PC 是模态框 + `PasswordInput` / `CustomSelect`，手机是面板内下一层视图 +
 * `SettingsCheckPicker` / `SettingsToggle`；预设的拉取时机也各自决定（PC 在 open 时拉）。
 */

import { computed, ref } from 'vue';
import type { LlmProviderConfig, LlmServiceType } from '../../types';

export interface ProviderUrlRow {
  type: string;
  url: string;
}

export interface ProviderPreset {
  label: string;
  [key: string]: string;
}

export type ProviderPresets = Record<string, ProviderPreset>;

/** 协议下拉的固定候选（与两端原有 `URL_PROTOCOL_TYPES` / `URL_PROTOCOLS` 对齐）。 */
export const PROVIDER_URL_PROTOCOLS = ['openai', 'anthropic'] as const;

/** 缺省服务类型。 */
export const DEFAULT_PROVIDER_TYPE = 'other';

export interface UseProviderFormStateOptions {
  /** 编辑态取被编辑的 provider；新建返回 `null`。 */
  initial: () => LlmProviderConfig | null;
  /** 后端预设（`getProviderPresets()` 的结果；加载失败时空对象）。 */
  presets: () => ProviderPresets;
  /** 翻译函数（`t(key, params)`）。 */
  t: (key: string, params?: Record<string, unknown>) => string;
}

export function useProviderFormState(options: UseProviderFormStateOptions) {
  const fields = ref({
    name: '',
    enable: true,
    type: DEFAULT_PROVIDER_TYPE as string,
    api_key: '',
  });
  const urlsForm = ref<ProviderUrlRow[]>([]);

  const isCreating = computed(() => options.initial() === null);
  const canSave = computed(
    () => fields.value.name.trim().length > 0 && fields.value.api_key.trim().length > 0,
  );

  /** 类型下拉选项；`other` 始终存在（后端预设缺失时也不至于无值可选）。 */
  const typeOptions = computed<Array<{ value: string; label: string }>>(() => {
    const presets = options.presets();
    const list = Object.entries(presets).map(([value, preset]) => ({
      value,
      label: preset?.label || value,
    }));
    if (!list.some((item) => item.value === DEFAULT_PROVIDER_TYPE)) {
      list.push({ value: DEFAULT_PROVIDER_TYPE, label: options.t('settings.models.typeOther') });
    }
    return list;
  });

  /** 当前类型的预设 URL（只用于 placeholder 提示，不自动填充）。 */
  const presetUrls = computed<Record<string, string>>(() => {
    const preset = options.presets()[fields.value.type];
    if (!preset) {
      return {};
    }
    return Object.fromEntries(Object.entries(preset).filter(([key]) => key !== 'label'));
  });

  /** 载入一份 provider（`null` = 新建）。 */
  function load(initial: LlmProviderConfig | null): void {
    fields.value = initial
      ? {
        name: initial.name ?? '',
        enable: initial.enable ?? true,
        type: initial.type || DEFAULT_PROVIDER_TYPE,
        api_key: initial.api_key || '',
      }
      : { name: '', enable: true, type: DEFAULT_PROVIDER_TYPE, api_key: '' };

    // 编辑态只取有值的 url 行（PC `if (v) push` 同语义）。
    urlsForm.value = Object.entries(initial?.urls ?? {})
      .filter(([, url]) => Boolean(url))
      .map(([type, url]) => ({ type, url }));
  }

  function addUrlRow(type: string = PROVIDER_URL_PROTOCOLS[0], url = ''): void {
    urlsForm.value.push({ type, url });
  }

  function removeUrlRow(index: number): void {
    urlsForm.value.splice(index, 1);
  }

  /**
   * 组装要提交的 provider。
   * `models: []` 是占位：父组件负责用被编辑对象的 `models` 覆盖（两端原有约定）。
   */
  function buildProvider(): LlmProviderConfig {
    const urls: Record<string, string> = {};
    for (const item of urlsForm.value) {
      const url = item.url.trim();
      if (url) {
        urls[item.type] = url;
      }
    }

    return {
      name: fields.value.name.trim(),
      enable: fields.value.enable,
      type: fields.value.type as LlmServiceType,
      api_key: fields.value.api_key.trim(),
      urls,
      models: [],
    };
  }

  return {
    fields,
    urlsForm,
    isCreating,
    canSave,
    typeOptions,
    presetUrls,
    load,
    addUrlRow,
    removeUrlRow,
    buildProvider,
  };
}
