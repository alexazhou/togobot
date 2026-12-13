import { describe, expect, it } from 'vitest';
import { ref } from 'vue';
import type { LlmProviderConfig } from '../../types';
import { useProviderFormState, type ProviderPresets } from '../settings/useProviderFormState';

const t = (key: string) => key;

const PRESETS: ProviderPresets = {
  openai: { label: 'OpenAI', openai: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic', anthropic: 'https://api.anthropic.com' },
};

function providerOf(overrides: Partial<LlmProviderConfig> = {}): LlmProviderConfig {
  return {
    name: 'openai',
    enable: true,
    type: 'openai',
    api_key: 'sk-test',
    urls: { openai: 'https://proxy/v1', anthropic: '' },
    models: [{ name: 'deep', protocol: 'openai', context_config: null, extra_headers: null, extra_params: null }],
    ...overrides,
  };
}

function create(initial: LlmProviderConfig | null) {
  const initialRef = ref(initial);
  const state = useProviderFormState({ initial: () => initialRef.value, presets: () => PRESETS, t });
  state.load(initial);
  return { initialRef, state };
}

describe('useProviderFormState（跨端 Provider 表单状态机）', () => {
  it('canSave = name 与 api_key 都非空（其余字段不影响）', () => {
    const { state } = create(null);
    expect(state.canSave.value).toBe(false);
    state.fields.value.name = 'p';
    expect(state.canSave.value).toBe(false);
    state.fields.value.api_key = 'sk';
    expect(state.canSave.value).toBe(true);
    state.fields.value.api_key = '   ';
    expect(state.canSave.value).toBe(false);
  });

  it('编辑态只载入有值的 url 行；保存时空 URL 不入库', () => {
    const { state } = create(providerOf());
    expect(state.urlsForm.value).toEqual([{ type: 'openai', url: 'https://proxy/v1' }]);

    state.addUrlRow('anthropic', '   ');
    expect(state.buildProvider().urls).toEqual({ openai: 'https://proxy/v1' });

    state.urlsForm.value[1].url = ' https://anthropic-proxy ';
    expect(state.buildProvider().urls).toEqual({
      openai: 'https://proxy/v1',
      anthropic: 'https://anthropic-proxy',
    });
  });

  it('models 一律给空数组，由父组件用被编辑对象的 models 覆盖', () => {
    const { state } = create(providerOf());
    expect(state.buildProvider().models).toEqual([]);
    expect(state.buildProvider().name).toBe('openai');
    expect(state.buildProvider().api_key).toBe('sk-test');
  });

  it('类型选项来自预设且 other 始终存在', () => {
    const { state } = create(null);
    expect(state.typeOptions.value.map((o) => o.value)).toEqual(['openai', 'anthropic', 'other']);
  });

  it('不带 other 的预设也会被补上 other', () => {
    const initialRef = ref<LlmProviderConfig | null>(null);
    const state = useProviderFormState({
      initial: () => initialRef.value,
      presets: () => ({ openai: { label: 'OpenAI' } }),
      t,
    });
    state.load(null);
    expect(state.typeOptions.value.map((o) => o.value)).toEqual(['openai', 'other']);
    expect(state.typeOptions.value[1].label).toBe('settings.models.typeOther');
  });

  it('预设 URL 只用于 placeholder（不写进表单）', () => {
    const { state } = create(null);
    state.fields.value.type = 'anthropic';
    expect(state.presetUrls.value).toEqual({ anthropic: 'https://api.anthropic.com' });
    expect(state.urlsForm.value).toEqual([]);
  });

  it('isCreating 跟随 initial；load(null) 给出新建缺省值', () => {
    const { initialRef, state } = create(null);
    expect(state.isCreating.value).toBe(true);
    expect(state.fields.value).toMatchObject({ name: '', enable: true, type: 'other', api_key: '' });

    initialRef.value = providerOf({ enable: false });
    state.load(initialRef.value);
    expect(state.isCreating.value).toBe(false);
    expect(state.fields.value.enable).toBe(false);
  });
});
