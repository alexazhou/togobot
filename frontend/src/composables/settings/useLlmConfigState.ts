import { computed, ref } from 'vue';
import { getFrontendConfig, getLlmConfig, getProviderPresets, saveLlmConfig } from '../../api';
import type { FrontendConfig, LlmConfigPayload, LlmModelConfig, LlmProviderConfig } from '../../types';

/**
 * 跨端共享大模型配置状态机（加载、快照脏检查、整份保存、放弃改动、Provider/Model 增删改）。
 * PC `ModelsSettingsSection` 与手机 `ModelsPanel` 共用。
 */
export function useLlmConfigState(options?: {
  includePresets?: boolean;
}) {
  const config = ref<LlmConfigPayload | null>(null);
  const frontendConfig = ref<FrontendConfig | null>(null);
  const presets = ref<Record<string, { label: string; [key: string]: string }>>({});
  const snapshot = ref('');
  const isLoading = ref(false);
  const isSaving = ref(false);
  const errorMessage = ref('');

  const providers = computed<LlmProviderConfig[]>(() => config.value?.llm_providers ?? []);
  const selectableProviders = computed(() =>
    providers.value.filter((provider) => provider.enable && provider.models.length > 0),
  );
  const isDirty = computed(() => {
    if (!config.value) {
      return false;
    }
    return JSON.stringify(config.value) !== snapshot.value;
  });

  async function loadData(onErrorMessage?: (error: unknown) => string): Promise<boolean> {
    isLoading.value = true;
    errorMessage.value = '';
    try {
      const [llmConfig, fc, providerPresets] = await Promise.all([
        getLlmConfig(),
        getFrontendConfig(),
        options?.includePresets ? getProviderPresets() : Promise.resolve(null),
      ]);
      if (providerPresets) {
        presets.value = providerPresets;
      }
      frontendConfig.value = fc;
      const next: LlmConfigPayload = { ...llmConfig };
      if (!next.context_config) {
        next.context_config = { ...(fc?.context_config_defaults ?? {}) };
      }
      if (!next.availability_config) {
        next.availability_config = { ...(fc?.availability_config_defaults ?? {}) };
      }
      config.value = next;
      snapshot.value = JSON.stringify(next);
      return true;
    } catch (error) {
      console.error('[useLlmConfigState] load failed', error);
      errorMessage.value = onErrorMessage
        ? onErrorMessage(error)
        : (error instanceof Error && error.message ? error.message : String(error));
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  function resetChanges(): void {
    if (!snapshot.value) {
      return;
    }
    config.value = JSON.parse(snapshot.value) as LlmConfigPayload;
  }

  async function saveConfig(): Promise<{ ok: true } | { ok: false; error: unknown }> {
    if (!config.value || isSaving.value) {
      return { ok: false, error: new Error('No config to save') };
    }
    isSaving.value = true;
    errorMessage.value = '';
    try {
      await saveLlmConfig(config.value);
      snapshot.value = JSON.stringify(config.value);
      return { ok: true };
    } catch (error) {
      console.error('[useLlmConfigState] save failed', error);
      return { ok: false, error };
    } finally {
      isSaving.value = false;
    }
  }

  function upsertProvider(index: number | null, provider: LlmProviderConfig): boolean {
    if (!config.value) {
      return false;
    }
    if (index !== null) {
      const target = config.value.llm_providers[index];
      if (!target) {
        return false;
      }
      config.value.llm_providers[index] = { ...provider, models: target.models };
      return true;
    }
    config.value.llm_providers.push(provider);
    return true;
  }

  function deleteProvider(index: number): boolean {
    if (!config.value || index < 0 || index >= config.value.llm_providers.length) {
      return false;
    }
    config.value.llm_providers.splice(index, 1);
    return true;
  }

  function upsertModel(providerIndex: number, modelIndex: number | null, model: LlmModelConfig): boolean {
    if (!config.value) {
      return false;
    }
    const provider = config.value.llm_providers[providerIndex];
    if (!provider) {
      return false;
    }
    if (modelIndex !== null) {
      provider.models[modelIndex] = model;
    } else {
      provider.models.push(model);
    }
    return true;
  }

  function deleteModel(providerIndex: number, modelIndex: number): boolean {
    if (!config.value) {
      return false;
    }
    const provider = config.value.llm_providers[providerIndex];
    if (!provider || modelIndex < 0 || modelIndex >= provider.models.length) {
      return false;
    }
    provider.models.splice(modelIndex, 1);
    return true;
  }

  return {
    config,
    frontendConfig,
    presets,
    isLoading,
    isSaving,
    errorMessage,
    isDirty,
    providers,
    selectableProviders,
    loadData,
    resetChanges,
    saveConfig,
    upsertProvider,
    deleteProvider,
    upsertModel,
    deleteModel,
  };
}
