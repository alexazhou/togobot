import { describe, expect, it } from 'vitest';
import { ref } from 'vue';
import type { LlmModelConfig } from '../../types';
import { useModelFormState } from '../settings/useModelFormState';

const t = (key: string) => key;

function modelOf(overrides: Partial<LlmModelConfig> = {}): LlmModelConfig {
  return {
    name: 'deep',
    protocol: 'openai',
    input: ['text'],
    enabled: false,
    temperature: 0.3,
    thinking_default: true,
    context_config: { context_window_tokens: 1000 },
    extra_headers: { 'X-A': '1' },
    extra_params: { a: 1 },
    ...overrides,
  };
}

describe('useModelFormState（跨端模型表单状态机）', () => {
  it('保存时原样带回未暴露字段（enabled / temperature / thinking_default）', () => {
    const initial = ref<LlmModelConfig | null>(modelOf());
    const state = useModelFormState({ initial: () => initial.value, t });
    state.load(initial.value);

    const built = state.buildModel();

    expect(built.enabled).toBe(false);
    expect(built.temperature).toBe(0.3);
    expect(built.thinking_default).toBe(true);
    expect(built.name).toBe('deep');
  });

  it('input 提交前 Set 去重并强制补 text', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });
    state.load(null);
    state.toggleInput('image');
    state.toggleInput('image'); // 再点一次取消
    state.toggleInput('audio');
    state.toggleInput('text'); // text 不可取消

    // 直接构造「缺 text + 有重复」的脏输入：这两件事必须由 buildModel 兜住，
    // 不能依赖 UI 上的 toggle（toggle 自己就会挡住 text 的取消）。
    state.fields.value.input = ['image', 'image', 'audio'];
    const built = state.buildModel();

    // 顺序不锁（Set 保序 = 先出现者优先，text 若最后才补就排在末尾），锁三件事：
    // 一定含 text、去重后每项唯一、脏输入被归一成 {image, audio, text}。
    const input = built.input ?? [];
    expect(input).toContain('text');
    expect(new Set(input).size).toBe(input.length);
    expect([...input].sort()).toEqual(['audio', 'image', 'text']);
  });

  it('extra_params 非法 JSON / 非对象一律拦住（不静默存空对象）', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });
    state.load(null);

    state.setExtraParams('{ not json');
    expect(() => state.buildModel()).toThrow('settings.models.extraParamsInvalid');

    state.setExtraParams('[1,2]');
    expect(() => state.buildModel()).toThrow('settings.models.extraParamsInvalid');

    state.setExtraParams('');
    expect(state.buildModel().extra_params).toEqual({});
  });

  it('上下文配置清空 = null（不是 0）；填了值按数字提交', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });
    state.load(null);

    state.fields.value.context_window_tokens = '2048'; // 输入框给的是字符串
    state.fields.value.reserve_output_tokens = '';
    state.fields.value.compact_trigger_ratio = null;
    state.fields.value.compact_summary_max_tokens = 'abc';

    expect(state.buildModel().context_config).toEqual({
      context_window_tokens: 2048,
      reserve_output_tokens: null,
      compact_trigger_ratio: null,
      compact_summary_max_tokens: null,
    });
  });

  it('load(initial) 把 extra_params 序列化成文本、extra_headers 变成行，空对象给空串', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });

    state.load(modelOf());
    expect(state.fields.value.extra_params).toBe(JSON.stringify({ a: 1 }, null, 2));
    expect(state.headerRows.value).toEqual([{ key: 'X-A', value: '1' }]);

    state.load(modelOf({ extra_params: {} }));
    expect(state.fields.value.extra_params).toBe('');
  });

  it('headers 由行派生，空 key 的行不入库', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });
    state.load(null);

    state.addHeaderRow('A', '1');
    state.addHeaderRow('   ', 'dropped');
    state.applyHeaders({ B: '2' });

    expect(state.headers.value).toEqual({ B: '2' });
    expect(state.buildModel().extra_headers).toEqual({ B: '2' });
  });

  it('canSave 要求名称与协议都非空；validateExtraParams 只校验不改表单', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });
    state.load(null);

    expect(state.canSave.value).toBe(false);
    state.fields.value.name = 'gpt';
    expect(state.canSave.value).toBe(true);
    state.fields.value.protocol = '  ';
    expect(state.canSave.value).toBe(false);

    state.setExtraParams('{ bad');
    expect(state.validateExtraParams()).toBe(false);
    expect(state.errorMessage.value).toBe('settings.models.extraParamsInvalid');
    state.setExtraParams('{"ok":true}');
    expect(state.validateExtraParams()).toBe(true);
    expect(state.errorMessage.value).toBe('');
  });

  it('isCreating 跟随 initial 是否为 null', () => {
    const initial = ref<LlmModelConfig | null>(null);
    const state = useModelFormState({ initial: () => initial.value, t });
    expect(state.isCreating.value).toBe(true);
    initial.value = modelOf();
    expect(state.isCreating.value).toBe(false);
  });
});
