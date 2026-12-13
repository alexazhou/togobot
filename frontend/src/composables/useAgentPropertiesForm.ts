import { computed, onMounted, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';
import {
  getAvailableSkills,
  getAvailableTools,
  getFrontendConfig,
  updateAgentProperties,
  type SkillConfig,
  type ToolConfig,
} from '../api';
import { normalizeAvatarRef } from '../avatar';
import type { AgentDetail, AvailableModelOption, ModelSlotOption } from '../types';
import { buildModelPickerOptions, type ModelPickerOption } from '../utils/modelPickerOptions';

/**
 * 跨端共享 Agent 属性编辑表单状态与保存逻辑（PC `AgentPropertiesPanel` 与手机 `MobileAgentPropertiesPanel` 共用）。
 */
export function useAgentPropertiesForm(options: {
  agentId: MaybeRefOrGetter<number | null>;
  agent: MaybeRefOrGetter<AgentDetail | null>;
  t: (key: string, params?: Record<string, unknown>) => string;
  onSaved?: (agent: AgentDetail) => void;
}) {
  const loadingConfig = ref(false);
  const saving = ref(false);
  const saveError = ref('');
  const saveSuccess = ref('');

  const availableTools = ref<ToolConfig[]>([]);
  const availableSkills = ref<SkillConfig[]>([]);
  const modelSlots = ref<ModelSlotOption[]>([]);
  const availableModels = ref<AvailableModelOption[]>([]);

  const selectedModel = ref('');
  const selectedAvatar = ref<string | null>(null);
  const configModeTools = ref<'auto' | 'manual'>('auto');
  const selectedTools = ref<string[]>([]);
  const configModeSkills = ref<'auto' | 'manual'>('auto');
  const selectedSkills = ref<string[]>([]);

  const modelOptions = computed<ModelPickerOption[]>(() =>
    buildModelPickerOptions({
      slots: modelSlots.value,
      availableModels: availableModels.value,
      currentValue: selectedModel.value,
      t: (key, params) => options.t(key, params ?? {}),
    }),
  );

  function syncFromAgent(agent: AgentDetail | null): void {
    saveError.value = '';
    saveSuccess.value = '';
    if (!agent) {
      selectedModel.value = '';
      selectedAvatar.value = null;
      configModeTools.value = 'auto';
      selectedTools.value = [];
      configModeSkills.value = 'auto';
      selectedSkills.value = [];
      return;
    }
    selectedModel.value = agent.model || '';
    selectedAvatar.value = normalizeAvatarRef(agent.avatar);
    if (agent.allow_tools === null || agent.allow_tools === undefined) {
      configModeTools.value = 'auto';
      selectedTools.value = [];
    } else {
      configModeTools.value = 'manual';
      selectedTools.value = [...agent.allow_tools];
    }
    if (agent.allow_skills === null || agent.allow_skills === undefined) {
      configModeSkills.value = 'auto';
      selectedSkills.value = [];
    } else {
      configModeSkills.value = 'manual';
      selectedSkills.value = [...agent.allow_skills];
    }
  }

  watch(() => toValue(options.agent), syncFromAgent, { immediate: true });

  async function loadConfig(): Promise<void> {
    loadingConfig.value = true;
    try {
      const [tools, skills, frontendConfig] = await Promise.all([
        getAvailableTools(),
        getAvailableSkills(),
        getFrontendConfig(),
      ]);
      availableTools.value = tools;
      availableSkills.value = skills;
      modelSlots.value = frontendConfig.model_slots;
      availableModels.value = frontendConfig.available_models ?? [];
    } catch (error) {
      console.error('[useAgentPropertiesForm] load config failed', error);
    } finally {
      loadingConfig.value = false;
    }
  }

  onMounted(() => {
    void loadConfig();
  });

  const hasChanges = computed(() => {
    const agent = toValue(options.agent);
    if (!agent) {
      return false;
    }
    if ((agent.model || '') !== selectedModel.value) {
      return true;
    }
    if (normalizeAvatarRef(agent.avatar) !== selectedAvatar.value) {
      return true;
    }
    const initialAutoTools = agent.allow_tools === null || agent.allow_tools === undefined;
    const isCurrentlyAutoTools = configModeTools.value === 'auto';
    if (initialAutoTools !== isCurrentlyAutoTools) {
      return true;
    }
    if (!isCurrentlyAutoTools) {
      const initialTools = [...(agent.allow_tools || [])].sort().join(',');
      const currentTools = [...selectedTools.value].sort().join(',');
      if (initialTools !== currentTools) {
        return true;
      }
    }
    const initialAutoSkills = agent.allow_skills === null || agent.allow_skills === undefined;
    const isCurrentlyAutoSkills = configModeSkills.value === 'auto';
    if (initialAutoSkills !== isCurrentlyAutoSkills) {
      return true;
    }
    if (!isCurrentlyAutoSkills) {
      const initialSkills = [...(agent.allow_skills || [])].sort().join(',');
      const currentSkills = [...selectedSkills.value].sort().join(',');
      if (initialSkills !== currentSkills) {
        return true;
      }
    }
    return false;
  });

  const canSave = computed(() => {
    const id = toValue(options.agentId);
    return typeof id === 'number' && id > 0 && !saving.value && hasChanges.value;
  });

  function toggleTool(name: string): void {
    saveSuccess.value = '';
    saveError.value = '';
    selectedTools.value = selectedTools.value.includes(name)
      ? selectedTools.value.filter((item) => item !== name)
      : [...selectedTools.value, name];
  }

  function toggleSkill(name: string): void {
    saveSuccess.value = '';
    saveError.value = '';
    selectedSkills.value = selectedSkills.value.includes(name)
      ? selectedSkills.value.filter((item) => item !== name)
      : [...selectedSkills.value, name];
  }

  function handleRestore(): void {
    syncFromAgent(toValue(options.agent));
  }

  async function handleSave(): Promise<AgentDetail | null> {
    const id = toValue(options.agentId);
    if (!id || !canSave.value) {
      return null;
    }
    saving.value = true;
    saveError.value = '';
    saveSuccess.value = '';
    try {
      const updated = await updateAgentProperties(id, {
        model: selectedModel.value,
        allow_tools: configModeTools.value === 'auto' ? null : selectedTools.value,
        allow_skills: configModeSkills.value === 'auto' ? null : selectedSkills.value,
        // `null` = 清除设置（回到按名字哈希），不是「第 0 张」。
        avatar: selectedAvatar.value,
      });
      saveSuccess.value = options.t('agent.propertiesSaved');
      options.onSaved?.(updated);
      return updated;
    } catch (error) {
      saveError.value = error instanceof Error ? error.message : options.t('common.saveFailed');
      console.error('[useAgentPropertiesForm] save failed', error);
      return null;
    } finally {
      saving.value = false;
    }
  }

  return {
    loadingConfig,
    saving,
    saveError,
    saveSuccess,
    availableTools,
    availableSkills,
    modelSlots,
    availableModels,
    modelOptions,
    selectedModel,
    selectedAvatar,
    configModeTools,
    selectedTools,
    configModeSkills,
    selectedSkills,
    hasChanges,
    canSave,
    syncFromAgent,
    loadConfig,
    toggleTool,
    toggleSkill,
    handleRestore,
    handleSave,
  };
}
