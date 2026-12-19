/**
 * 模型编辑表单的跨端无头状态机（PC `ModelEditorDialog.vue` ↔ 手机 `ModelForm.vue` 共用）。
 *
 * 收拢的是两端各写一份、且**必须逐字一致**的那几条语义（任一条走偏都会静默改坏用户配置）：
 * 1. **未暴露字段原样带回**：`enabled` / `temperature` / `thinking_default` 编辑器不暴露，
 *    但保存时先铺开被编辑对象再覆盖表单字段——丢了就等于把字段从配置里抹掉
 *    （PC 侧曾因此被静默改写，见 `ModelEditorDialog.preserveUntouchedFields` 用例）。
 * 2. `input` 提交前 `Set` 去重并**强制补 `text`**（`text` 是基线能力，不允许取消）。
 * 3. `extra_params` 是 JSON 文本：非法 JSON / 非对象必须**拦住并提示**，不能静默存空。
 * 4. `context_config` 四项清空即 `null`（= 用服务商/全局默认），不是 0。
 *
 * 不含视图：PC 把 context / headers / extraParams 做成三个内嵌子块（各带模态），
 * 手机端内联进同一张表单并把 context / extra 收进「高级」折叠区——外壳各自保留。
 */

import { computed, ref } from 'vue';
import type { LlmContextConfig, LlmModelConfig } from '../../types';

/** 数字字段用 `number | string | null`：`<input type=number>` 清空时 v-model 会给空串。 */
export type ModelNumberInput = number | string | null;

export interface ModelFormFields {
  name: string;
  protocol: string;
  input: string[];
  context_window_tokens: ModelNumberInput;
  reserve_output_tokens: ModelNumberInput;
  compact_trigger_ratio: ModelNumberInput;
  compact_summary_max_tokens: ModelNumberInput;
  extra_params: string;
}

export interface HeaderRow {
  key: string;
  value: string;
}

export type ModelFormContextField =
  | 'context_window_tokens'
  | 'reserve_output_tokens'
  | 'compact_trigger_ratio'
  | 'compact_summary_max_tokens';

const CONTEXT_FIELDS: ModelFormContextField[] = [
  'context_window_tokens',
  'reserve_output_tokens',
  'compact_trigger_ratio',
  'compact_summary_max_tokens',
];

/** 默认协议（后端与两端表单的既有缺省）。 */
export const DEFAULT_MODEL_PROTOCOL = 'openai';

export interface UseModelFormStateOptions {
  /** 编辑态取被编辑的模型；新建返回 `null`。 */
  initial: () => LlmModelConfig | null;
  /** 翻译函数（`t(key, params)`）。 */
  t: (key: string, params?: Record<string, unknown>) => string;
}

export function useModelFormState(options: UseModelFormStateOptions) {
  const fields = ref<ModelFormFields>(emptyFields());
  const headerRows = ref<HeaderRow[]>([]);
  const errorMessage = ref('');

  function snapshotForm(): string {
    return JSON.stringify({
      fields: fields.value,
      headerRows: headerRows.value,
    });
  }

  const initialSnapshot = ref(snapshotForm());
  const isDirty = computed(() => snapshotForm() !== initialSnapshot.value);

  const isCreating = computed(() => options.initial() === null);

  /** 必填：名称与协议都非空（两端原有的 `canSave`）。 */
  const canSave = computed(
    () => fields.value.name.trim().length > 0 && fields.value.protocol.trim().length > 0,
  );

  /** 上下文配置的数值视图（空串 / 非法 → `null`，与「清空 = 自动」语义一致）。 */
  const contextConfig = computed<LlmContextConfig>(() => ({
    context_window_tokens: toNullableNumber(fields.value.context_window_tokens),
    reserve_output_tokens: toNullableNumber(fields.value.reserve_output_tokens),
    compact_trigger_ratio: toNullableNumber(fields.value.compact_trigger_ratio),
    compact_summary_max_tokens: toNullableNumber(fields.value.compact_summary_max_tokens),
  }));

  /** 头部键值的 map 视图（空 key 的行丢弃；保存时也按这个口径提交）。 */
  const headers = computed<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const row of headerRows.value) {
      const key = row.key.trim();
      if (key) {
        map[key] = row.value;
      }
    }
    return map;
  });

  function emptyFields(): ModelFormFields {
    return {
      name: '',
      protocol: DEFAULT_MODEL_PROTOCOL,
      input: ['text'],
      context_window_tokens: null,
      reserve_output_tokens: null,
      compact_trigger_ratio: null,
      compact_summary_max_tokens: null,
      extra_params: '',
    };
  }

  /** 空串 / 非数字 → `null`（「清空 = 自动」）；数字原样保留。 */
  function toNullableNumber(raw: ModelNumberInput): number | null {
    const text = String(raw ?? '').trim();
    if (!text) {
      return null;
    }
    const value = Number(text);
    return Number.isFinite(value) ? value : null;
  }

  /**
   * `extra_params` 对象 → 文本。空对象给空串（不是 `{}`），否则两端都会显示一坨无用括号。
   */
  function serializeExtraParams(params: Record<string, unknown> | null | undefined): string {
    if (!params || Object.keys(params).length === 0) {
      return '';
    }
    return JSON.stringify(params, null, 2);
  }

  /** `extra_params` 文本 → 对象；非法 JSON 或非对象（数组 / 标量 / null）一律抛错。 */
  function parseExtraParams(text: string): Record<string, unknown> {
    const trimmed = (text ?? '').trim();
    if (!trimmed) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(options.t('settings.models.extraParamsInvalid'));
    }
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
      throw new Error(options.t('settings.models.extraParamsInvalid'));
    }
    return parsed as Record<string, unknown>;
  }

  /** 载入一份模型（`null` = 新建）。两端各自在「打开弹窗 / 进入编辑」时调用。 */
  function load(initial: LlmModelConfig | null): void {
    errorMessage.value = '';
    headerRows.value = Object.entries(initial?.extra_headers ?? {}).map(([key, value]) => ({
      key,
      value: String(value),
    }));
    fields.value = initial
      ? {
        name: initial.name ?? '',
        protocol: initial.protocol || DEFAULT_MODEL_PROTOCOL,
        input: initial.input && initial.input.length > 0 ? [...initial.input] : ['text'],
        context_window_tokens: initial.context_config?.context_window_tokens ?? null,
        reserve_output_tokens: initial.context_config?.reserve_output_tokens ?? null,
        compact_trigger_ratio: initial.context_config?.compact_trigger_ratio ?? null,
        compact_summary_max_tokens: initial.context_config?.compact_summary_max_tokens ?? null,
        extra_params: serializeExtraParams(initial.extra_params),
      }
      : emptyFields();
    initialSnapshot.value = snapshotForm();
  }

  /** `text` 是基线能力，不允许取消（两端同）。 */
  function toggleInput(type: string): void {
    if (type === 'text') {
      return;
    }
    const index = fields.value.input.indexOf(type);
    if (index >= 0) {
      fields.value.input.splice(index, 1);
      return;
    }
    fields.value.input.push(type);
  }

  function addHeaderRow(key = '', value = ''): void {
    headerRows.value.push({ key, value });
  }

  function removeHeaderRow(index: number): void {
    headerRows.value.splice(index, 1);
  }

  /** 供 PC 的 `KeyValueMapEditorModal` 回写（整体替换行）。 */
  function applyHeaders(map: Record<string, string> | null | undefined): void {
    headerRows.value = Object.entries(map ?? {}).map(([key, value]) => ({ key, value: String(value) }));
  }

  /** 供 PC 的 `ContextConfigSection` 回写。 */
  function applyContextConfig(config: LlmContextConfig | null | undefined): void {
    for (const field of CONTEXT_FIELDS) {
      fields.value[field] = config?.[field] ?? null;
    }
  }

  function setExtraParams(text: string): void {
    fields.value.extra_params = text;
  }

  /** 校验但不提交（手机端「高级」页退出前校验用）。非法时把提示写进 `errorMessage`。 */
  function validateExtraParams(): boolean {
    errorMessage.value = '';
    try {
      parseExtraParams(fields.value.extra_params);
      return true;
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  /**
   * 组装要提交的模型对象；`extra_params` 非法时抛错（调用方负责展示）。
   * **先铺开 `initial` 再覆盖表单字段**——这是「未暴露字段原样带回」的唯一实现点。
   */
  function buildModel(): LlmModelConfig {
    const initial = options.initial();
    return {
      ...(initial ?? {}),
      name: fields.value.name.trim(),
      protocol: fields.value.protocol.trim(),
      input: Array.from(new Set([...fields.value.input, 'text'])),
      context_config: { ...contextConfig.value },
      extra_headers: { ...headers.value },
      extra_params: parseExtraParams(fields.value.extra_params),
    };
  }

  return {
    fields,
    headerRows,
    errorMessage,
    isCreating,
    isDirty,
    canSave,
    contextConfig,
    headers,
    load,
    toggleInput,
    addHeaderRow,
    removeHeaderRow,
    applyHeaders,
    applyContextConfig,
    setExtraParams,
    parseExtraParams,
    validateExtraParams,
    buildModel,
    toNullableNumber,
  };
}
