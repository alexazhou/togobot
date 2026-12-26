// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';

const { getLlmConfigMock, getFrontendConfigMock } = vi.hoisted(() => ({
  getLlmConfigMock: vi.fn(),
  getFrontendConfigMock: vi.fn(),
}));

vi.mock('../../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api')>();
  return {
    ...actual,
    getLlmConfig: getLlmConfigMock,
    getFrontendConfig: getFrontendConfigMock,
    getProviderPresets: vi.fn().mockResolvedValue({}),
  };
});

import ContextConfigSection from '../ContextConfigSection.vue';
import ModelEditorDialog from '../ModelEditorDialog.vue';
import ModelsSettingsSection from '../ModelsSettingsSection.vue';
import CollapsibleCard from '../../ui/CollapsibleCard.vue';

function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh',
    messages: { zh: {} },
    missingWarn: false,
    fallbackWarn: false,
  });
}

describe('ContextConfigSection', () => {
  it('默认回退为 262144 并按二进制 1024 格式化胶囊与弹窗 placeholder', async () => {
    const wrapper = mount(ContextConfigSection, {
      props: {
        config: {
          context_window_tokens: null,
          reserve_output_tokens: null,
          compact_trigger_ratio: null,
          compact_summary_max_tokens: null,
        },
      },
      global: {
        plugins: [createTestI18n()],
        stubs: { Teleport: true },
      },
    });

    const values = wrapper.findAll('.context-tag-value').map((el) => el.text());
    expect(values).toEqual(['自动 (256K)', '自动 (24K)', '自动 (85%)', '自动 (6K)']);

    await wrapper.find('.context-config-header button').trigger('click');
    const placeholders = wrapper.findAll('input.number-input').map((el) => el.attributes('placeholder'));
    expect(placeholders).toEqual(['自动 (256K)', '自动 (24K)', '自动 (0.85)', '自动 (6K)']);
  });

  it('ModelEditorDialog 透传 contextConfigDefaults 到高级设置中的 ContextConfigSection', async () => {
    const wrapper = mount(ModelEditorDialog, {
      props: {
        contextConfigDefaults: {
          context_window_tokens: 524288,
          reserve_output_tokens: 32768,
          compact_trigger_ratio: 0.9,
          compact_summary_max_tokens: 8192,
        },
      },
      global: {
        plugins: [createTestI18n()],
        stubs: { Teleport: true },
      },
    });

    const vm = wrapper.vm as unknown as { openCreate: () => void };
    vm.openCreate();
    await wrapper.vm.$nextTick();

    const card = wrapper.findComponent(CollapsibleCard);
    await card.find('button').trigger('click');

    const section = wrapper.findComponent(ContextConfigSection);
    expect(section.exists()).toBe(true);
    const values = section.findAll('.context-tag-value').map((el) => el.text());
    expect(values).toEqual(['自动 (512K)', '自动 (32K)', '自动 (90%)', '自动 (8K)']);
  });

  it('ModelsSettingsSection 逐字段合并全局 context_config 与系统默认值后传给 ModelEditorDialog', async () => {
    getLlmConfigMock.mockResolvedValue({
      default_models: { primary: '', lite: '', vision: '', advanced: '' },
      llm_providers: [],
      context_config: {
        context_window_tokens: 524288,
        reserve_output_tokens: null,
        compact_trigger_ratio: 0.9,
        compact_summary_max_tokens: null,
      },
      availability_config: {},
    });
    getFrontendConfigMock.mockResolvedValue({
      driver_types: [],
      model_slots: [],
      available_models: [],
      context_config_defaults: {
        context_window_tokens: 262144,
        reserve_output_tokens: 24576,
        compact_trigger_ratio: 0.85,
        compact_summary_max_tokens: 6144,
      },
    });

    const wrapper = mount(ModelsSettingsSection, {
      props: { breadcrumbItems: [] },
      global: {
        plugins: [createTestI18n()],
        stubs: { Teleport: true },
      },
    });
    await flushPromises();

    const dialog = wrapper.findComponent(ModelEditorDialog);
    expect(dialog.props('contextConfigDefaults')).toEqual({
      context_window_tokens: 524288,
      reserve_output_tokens: 24576,
      compact_trigger_ratio: 0.9,
      compact_summary_max_tokens: 6144,
    });
  });
});
