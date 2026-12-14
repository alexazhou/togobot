import type { AvailableModelOption, ModelSlotOption } from '../types';
import { MODEL_SLOT_LABELS } from '../types';

export type ModelSelectTranslate = (key: string, params?: Record<string, string>) => string;

/** `ModelSelect` 右栏的一个模型条目。 */
export type ModelSelectModelOption = {
  name: string;
  /** 选中时 emit 的值；缺省 `${name}@${groupName}`。 */
  value?: string;
  /** 模态列表（text / image / audio / video），缺省不显示模态徽标。 */
  input?: string[] | null;
};

/**
 * `ModelSelect` 左栏的一项：
 * - 分组（供应商 / 系统槽位）：`models` 非空，hover 时右栏展开该组模型；
 * - 直接选项（如「自动」）：给了 `value`，没有二级菜单，点击即选中。
 */
export type ModelSelectProviderOption = {
  name: string;
  /** 左栏展示名；缺省 `name`。 */
  label?: string;
  models: ModelSelectModelOption[];
  /** 直接选项的取值（存在即表示该项不是分组，无二级菜单）。 */
  value?: string;
};

/** 移动端列表选择器用的扁平选项（由分组数据展平而来）。 */
export type ModelSelectFlatOption = {
  value: string;
  label: string;
  group?: string;
  /** 当前值已不可用（供应商/模型被删除或禁用），仅用于展示提示。 */
  unavailable?: boolean;
};

/**
 * 把前端配置里的「系统槽位 + 可用模型」转成模型选择器需要的分组数据。
 *
 * 取值格式与后端 `llmService.resolve_model` 一致：
 * - `''` = 跟随系统默认；
 * - `<slot>@system` = 系统槽位；
 * - `<model>@<provider>` = 供应商具体模型（由 `ModelSelect` 缺省生成）。
 */
export function buildModelSelectProviders(args: {
  slots: ModelSlotOption[];
  availableModels: AvailableModelOption[];
  t: ModelSelectTranslate;
}): ModelSelectProviderOption[] {
  const { slots, availableModels, t } = args;
  const providers: ModelSelectProviderOption[] = [
    { name: 'auto', label: t('common.auto'), value: '', models: [] },
  ];
  const seenValues = new Set<string>(['']);

  const systemModels: ModelSelectModelOption[] = [];
  for (const slot of slots ?? []) {
    systemModels.push({
      name: MODEL_SLOT_LABELS[slot.key] ?? slot.key,
      value: `${slot.key}@system`,
    });
    seenValues.add(`${slot.key}@system`);
  }
  if (systemModels.length) {
    providers.push({ name: 'system', label: t('agent.modelGroupSlots'), models: systemModels });
  }

  for (const item of availableModels ?? []) {
    const providerName = (item?.provider ?? '').trim();
    const modelName = (item?.model ?? '').trim();
    if (!providerName || !modelName) continue;
    if (providerName === 'auto' || providerName === 'system') continue;

    const value = `${modelName}@${providerName}`;
    if (seenValues.has(value)) continue;
    seenValues.add(value);

    let provider = providers.find(p => p.name === providerName);
    if (!provider) {
      provider = { name: providerName, models: [] };
      providers.push(provider);
    }
    provider.models.push({
      name: modelName,
      input: item.input && item.input.length ? item.input : null,
    });
  }

  return providers;
}

/**
 * 分组数据展平成移动端列表选项；当前值不在可选项里时原样补一条并标「已不可用」。
 */
export function flattenModelSelectProviders(args: {
  providers: ModelSelectProviderOption[];
  currentValue: string;
  t: ModelSelectTranslate;
}): ModelSelectFlatOption[] {
  const { providers, t } = args;
  const options: ModelSelectFlatOption[] = [];
  const seen = new Set<string>();

  for (const provider of providers) {
    if (provider.value !== undefined) {
      if (seen.has(provider.value)) continue;
      seen.add(provider.value);
      options.push({ value: provider.value, label: provider.label ?? provider.name });
      continue;
    }
    const group = provider.label ?? t('agent.modelGroupProvider', { provider: provider.name });
    for (const model of provider.models) {
      const value = model.value ?? `${model.name}@${provider.name}`;
      if (seen.has(value)) continue;
      seen.add(value);
      options.push({ value, label: model.name, group });
    }
  }

  const current = (args.currentValue ?? '').trim();
  if (current && !seen.has(current)) {
    options.push({
      value: current,
      label: `${current}（${t('agent.modelUnavailable')}）`,
      group: t('agent.modelGroupUnavailable'),
      unavailable: true,
    });
  }

  return options;
}
