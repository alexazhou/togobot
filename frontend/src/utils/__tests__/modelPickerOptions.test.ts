import { describe, expect, it } from 'vitest';
import { buildModelSelectProviders, flattenModelSelectProviders } from '../modelPickerOptions';
import type { ModelSlotOption } from '../../types';

const t = (key: string, params?: Record<string, string>): string => {
  const table: Record<string, string> = {
    'common.auto': '自动',
    'agent.modelGroupSlots': '系统槽位',
    'agent.modelGroupProvider': '供应商 · {provider}',
    'agent.modelGroupUnavailable': '当前配置（已不可用）',
    'agent.modelUnavailable': '已不可用',
  };
  const template = table[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? `{${name}}`);
};

const slots: ModelSlotOption[] = [
  { key: 'primary', value: 'gpt-4o@openai' },
  { key: 'lite', value: '' },
  { key: 'advanced', value: '' },
  { key: 'vision', value: '' },
];

const availableModels = [
  { provider: 'openai', model: 'gpt-4o', input: ['text', 'image'] },
  { provider: 'openai', model: 'gpt-4o-mini', input: ['text'] },
  { provider: 'deepseek', model: 'deepseek-chat' },
];

function providers(overrides: Partial<{ slots: ModelSlotOption[]; availableModels: typeof availableModels }> = {}) {
  return buildModelSelectProviders({
    slots: overrides.slots ?? slots,
    availableModels: overrides.availableModels ?? availableModels,
    t,
  });
}

function flatten(currentValue = '') {
  return flattenModelSelectProviders({ providers: providers(), currentValue, t });
}

describe('buildModelSelectProviders：自动 / 系统槽位 / 供应商分组', () => {
  it('「自动」是独立分组，系统槽位组只有 4 个槽位', () => {
    const list = providers();

    expect(list[0]).toEqual({ name: 'auto', label: '自动', value: '', models: [] });
    expect(list[1].name).toBe('system');
    expect(list[1].label).toBe('系统槽位');
    expect(list[1].models).toEqual([
      { name: '主模型', value: 'primary@system' },
      { name: '轻量模型', value: 'lite@system' },
      { name: '高级模型', value: 'advanced@system' },
      { name: '视觉模型', value: 'vision@system' },
    ]);
  });

  it('供应商按配置分组，保留模态 input', () => {
    const list = providers();

    expect(list.map(p => p.name)).toEqual(['auto', 'system', 'openai', 'deepseek']);
    expect(list[2].models).toEqual([
      { name: 'gpt-4o', input: ['text', 'image'] },
      { name: 'gpt-4o-mini', input: ['text'] },
    ]);
    expect(list[3].models).toEqual([{ name: 'deepseek-chat', input: null }]);
  });

  it('供应商清单里与槽位同值的条目不重复插入', () => {
    const list = providers({
      availableModels: [...availableModels, { provider: 'system', model: 'primary' }],
    });

    const flattened = flattenModelSelectProviders({ providers: list, currentValue: '', t });
    expect(flattened.filter(option => option.value === 'primary@system')).toHaveLength(1);
    expect(list.find(p => p.name === 'system')?.models).toHaveLength(4);
  });

  it('没有槽位时不出现空的系统槽位组，仍有「自动」', () => {
    const list = buildModelSelectProviders({ slots: [], availableModels: [], t });

    expect(list).toEqual([
      { name: 'auto', label: '自动', value: '', models: [] },
    ]);
  });
});

describe('flattenModelSelectProviders：移动端列表选项', () => {
  it('「自动」是独立选项（无分组），其余按系统槽位 / 供应商分组', () => {
    const options = flatten();

    expect(options[0]).toEqual({ value: '', label: '自动' });
    expect(options[1]).toEqual({ value: 'primary@system', label: '主模型', group: '系统槽位' });
    expect(options[5]).toEqual({ value: 'gpt-4o@openai', label: 'gpt-4o', group: '供应商 · openai' });
    expect(options[7]).toEqual({ value: 'deepseek-chat@deepseek', label: 'deepseek-chat', group: '供应商 · deepseek' });
  });

  it('取值不重复', () => {
    const values = flatten().map(option => option.value);
    expect(new Set(values).size).toBe(values.length);
  });

  it('失效值原样保留并标「已不可用」，不静默变空', () => {
    const options = flatten('gpt-5@removed-provider');
    const fallback = options[options.length - 1];

    expect(fallback).toEqual({
      value: 'gpt-5@removed-provider',
      label: 'gpt-5@removed-provider（已不可用）',
      group: '当前配置（已不可用）',
      unavailable: true,
    });
  });
});
