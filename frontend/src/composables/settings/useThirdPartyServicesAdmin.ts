import { computed, ref } from 'vue';
import {
  getThirdPartyServicesConfig,
  saveThirdPartyServicesConfig,
  testDeepSeekSearchService,
  testXiaomiMimoSearchService,
} from '../../api';
import type {
  ThirdPartySearchResult,
  ThirdPartySearchService,
  ThirdPartyServicesConfigPayload,
} from '../../types';

export type ThirdPartyServiceForm = {
  enabled: boolean;
  api_key: string;
};

export const THIRD_PARTY_SERVICE_NAMES: ThirdPartySearchService[] = ['deepseek', 'xiaomi_mimo'];

export function buildDefaultThirdPartyTestQuery(): string {
  const d = new Date();
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `今天 ${dateStr} 天气怎么样`;
}

/**
 * 跨端共享三方服务配置（加载、快照脏检查、重置、整份保存、搜索能力测试）。
 */
export function useThirdPartyServicesAdmin(t: (key: string) => string) {
  const isLoading = ref(false);
  const isSaving = ref(false);
  const errorMessage = ref('');
  const snapshot = ref('');

  const defaultSearchService = ref<ThirdPartySearchService>('deepseek');
  const serviceForms = ref<Record<ThirdPartySearchService, ThirdPartyServiceForm>>({
    deepseek: { enabled: false, api_key: '' },
    xiaomi_mimo: { enabled: false, api_key: '' },
  });

  const isTesting = ref(false);
  const testResult = ref<ThirdPartySearchResult | null>(null);

  function serviceLabel(service: ThirdPartySearchService): string {
    return service === 'deepseek'
      ? t('settings.thirdParty.deepseekTitle')
      : t('settings.thirdParty.mimoTitle');
  }

  function serviceSubtitle(service: ThirdPartySearchService): string {
    return service === 'deepseek'
      ? t('settings.thirdParty.deepseekSubtitle')
      : t('settings.thirdParty.mimoSubtitle');
  }

  function apiKeyPlaceholder(service: ThirdPartySearchService): string {
    return service === 'deepseek'
      ? t('settings.thirdParty.deepseekApiKeyPlaceholder')
      : t('settings.thirdParty.mimoApiKeyPlaceholder');
  }

  function serviceForm(service: ThirdPartySearchService): ThirdPartyServiceForm {
    return serviceForms.value[service];
  }

  function toPayload(): ThirdPartyServicesConfigPayload {
    return {
      third_party_services: {
        default_service: { search: defaultSearchService.value },
        deepseek: { ...serviceForms.value.deepseek },
        xiaomi_mimo: { ...serviceForms.value.xiaomi_mimo },
      },
    };
  }

  const isDirty = computed(() => JSON.stringify(toPayload()) !== snapshot.value);

  async function loadConfig(): Promise<boolean> {
    isLoading.value = true;
    errorMessage.value = '';
    try {
      const config = await getThirdPartyServicesConfig();
      const services = config.third_party_services;
      defaultSearchService.value = services.default_service.search;
      serviceForms.value = {
        deepseek: { enabled: Boolean(services.deepseek.enabled), api_key: services.deepseek.api_key || '' },
        xiaomi_mimo: { enabled: Boolean(services.xiaomi_mimo.enabled), api_key: services.xiaomi_mimo.api_key || '' },
      };
      snapshot.value = JSON.stringify(toPayload());
      return true;
    } catch (error) {
      console.error('[useThirdPartyServicesAdmin] load failed', error);
      errorMessage.value = t('settings.thirdParty.loadFailed');
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  function resetChanges(): void {
    if (!snapshot.value) {
      return;
    }
    const snapshotPayload = JSON.parse(snapshot.value) as ThirdPartyServicesConfigPayload;
    const services = snapshotPayload.third_party_services;
    defaultSearchService.value = services.default_service.search;
    serviceForms.value = {
      deepseek: { ...services.deepseek },
      xiaomi_mimo: { ...services.xiaomi_mimo },
    };
  }

  async function saveConfig(): Promise<{ ok: true } | { ok: false; error: unknown }> {
    if (isSaving.value) {
      return { ok: false, error: new Error('Save already in progress') };
    }
    isSaving.value = true;
    errorMessage.value = '';
    try {
      await saveThirdPartyServicesConfig(toPayload());
      snapshot.value = JSON.stringify(toPayload());
      return { ok: true };
    } catch (error) {
      console.error('[useThirdPartyServicesAdmin] save failed', error);
      return { ok: false, error };
    } finally {
      isSaving.value = false;
    }
  }

  async function testSearchService(service: ThirdPartySearchService, query: string): Promise<void> {
    if (!query.trim() || isTesting.value) {
      return;
    }
    isTesting.value = true;
    testResult.value = null;
    const form = serviceForm(service);
    const payload = {
      enabled: form.enabled,
      api_key: form.api_key,
      query: query.trim(),
    };
    try {
      testResult.value = service === 'deepseek'
        ? await testDeepSeekSearchService(payload)
        : await testXiaomiMimoSearchService(payload);
    } catch (error: unknown) {
      console.error('[useThirdPartyServicesAdmin] test failed', error);
      testResult.value = {
        success: false,
        service,
        error_message: (error instanceof Error && error.message) || t('settings.thirdParty.testFailed'),
      };
    } finally {
      isTesting.value = false;
    }
  }

  return {
    isLoading,
    isSaving,
    errorMessage,
    defaultSearchService,
    serviceForms,
    isDirty,
    isTesting,
    testResult,
    serviceLabel,
    serviceSubtitle,
    apiKeyPlaceholder,
    serviceForm,
    toPayload,
    loadConfig,
    resetChanges,
    saveConfig,
    testSearchService,
  };
}
