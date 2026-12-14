<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  avatarIndexFromRef,
  avatarUrlByIndex,
  getAgentAvatarUrl,
} from '../../../avatar';
import { useAgentPropertiesForm } from '../../../composables/useAgentPropertiesForm';
import { flattenModelSelectProviders } from '../../../utils/modelPickerOptions';
import type { AgentDetail } from '../../../types';
import MobileAvatarPicker from '../settings/MobileAvatarPicker.vue';
import SettingsCheckPicker, { type CheckPickerOption } from '../settings/SettingsCheckPicker.vue';
import SettingsMultiCheckPicker from '../settings/SettingsMultiCheckPicker.vue';
import SettingsSection from '../settings/SettingsSection.vue';
import { agentCardTabLabelKey } from './agentCardView';

type PropsSubview = null | 'model' | 'avatar' | 'toolsMode' | 'tools' | 'skillsMode' | 'skills';

const props = defineProps<{ agent: AgentDetail | null }>();

const emit = defineEmits<{
  saved: [agent: AgentDetail];
  detailChange: [title: string];
}>();

const { t } = useI18n();

const {
  availableTools,
  availableSkills,
  modelProviders,
  selectedModel,
  selectedAvatar,
  configModeTools,
  selectedTools,
  configModeSkills,
  selectedSkills,
  saving,
  saveError,
  saveSuccess,
  hasChanges,
  canSave,
  toggleTool,
  toggleSkill,
  handleRestore,
  handleSave,
} = useAgentPropertiesForm({
  agentId: () => props.agent?.id ?? null,
  agent: () => props.agent,
  t: (key, params) => t(key, params ?? {}),
  onSaved: (updated) => {
    emit('saved', updated);
  },
});

const subview = ref<PropsSubview>(null);

const subviewTitle = computed(() => {
  switch (subview.value) {
    case 'model':
      return t('member.model');
    case 'avatar':
      return t('agent.avatarSectionTitle');
    case 'toolsMode':
    case 'tools':
      return t('agent.allowTools');
    case 'skillsMode':
    case 'skills':
      return t('agent.skills');
    default:
      return '';
  }
});

watch(subviewTitle, (title) => {
  emit('detailChange', title);
});

function handleBack(): boolean {
  if (subview.value !== null) {
    subview.value = null;
    return true;
  }
  return false;
}

defineExpose({ handleBack });

const templateLabel = computed(() => {
  const id = props.agent?.role_template_id;
  if (typeof id === 'number' && id > 0) {
    return t('agent.templateFallback', { id });
  }
  return t('agent.noTemplate');
});

const modelLabel = computed(() => selectedModel.value.trim() || t('common.auto'));

const currentAvatarPreviewUrl = computed(() => {
  const idx = avatarIndexFromRef(selectedAvatar.value);
  if (idx !== null) {
    return avatarUrlByIndex(idx);
  }
  return props.agent?.name ? getAgentAvatarUrl(props.agent.name) : '';
});

const toolsModeLabel = computed(() => t(configModeTools.value === 'auto' ? 'common.auto' : 'common.manual'));
const skillsModeLabel = computed(() => t(configModeSkills.value === 'auto' ? 'common.auto' : 'common.manual'));

const modelPickerOptions = computed<CheckPickerOption[]>(() => flattenModelSelectProviders({
  providers: modelProviders.value,
  currentValue: selectedModel.value,
  t: (key, params) => t(key, params ?? {}),
}));

const modePickerOptions = computed<CheckPickerOption[]>(() => [
  { value: 'auto', label: t('common.auto') },
  { value: 'manual', label: t('common.manual') },
]);
</script>

<template>
  <div class="mx-agent-panel">
    <p v-if="!agent" class="mx-hint">{{ t('agent.loadingInfo') }}</p>

    <!-- 二级子页：模型选择 -->
    <SettingsCheckPicker
      v-else-if="subview === 'model'"
      :title="t('member.model')"
      :options="modelPickerOptions"
      :model-value="selectedModel"
      @select="selectedModel = $event; saveSuccess = ''; subview = null"
      @cancel="subview = null"
    />

    <!-- 二级子页：工具/技能模式 -->
    <SettingsCheckPicker
      v-else-if="subview === 'toolsMode'"
      :title="t('common.configMode')"
      :options="modePickerOptions"
      :model-value="configModeTools"
      @select="configModeTools = $event as 'auto' | 'manual'; saveSuccess = ''; subview = null"
      @cancel="subview = null"
    />

    <SettingsCheckPicker
      v-else-if="subview === 'skillsMode'"
      :title="t('common.configMode')"
      :options="modePickerOptions"
      :model-value="configModeSkills"
      @select="configModeSkills = $event as 'auto' | 'manual'; saveSuccess = ''; subview = null"
      @cancel="subview = null"
    />

    <!-- 二级子页：工具多选 -->
    <SettingsMultiCheckPicker
      v-else-if="subview === 'tools'"
      :title="t('agent.allowTools')"
      :options="availableTools.map((tool) => ({ value: tool.name, label: tool.name, sub: tool.category }))"
      :model-value="selectedTools"
      @toggle="toggleTool"
      @confirm="subview = null"
    />

    <!-- 二级子页：技能多选 -->
    <SettingsMultiCheckPicker
      v-else-if="subview === 'skills'"
      :title="t('agent.skills')"
      :options="availableSkills.map((skill) => ({
        value: skill.name,
        label: skill.name,
        sub: skill.is_builtin ? t('agent.builtinSkill') : t('agent.userSkill'),
      }))"
      :model-value="selectedSkills"
      @toggle="toggleSkill"
      @confirm="subview = null"
    />

    <!-- 二级子页：头像选择 -->
    <MobileAvatarPicker
      v-else-if="subview === 'avatar'"
      :model-value="selectedAvatar"
      @select="selectedAvatar = $event; saveSuccess = ''; subview = null"
      @cancel="subview = null"
    />

    <!-- 主视图 -->
    <template v-else>
      <SettingsSection :title="t(agentCardTabLabelKey('properties'))">
        <div class="mx-kv-row">
          <span class="mx-kv-row__label">{{ t('agent.template.label') }}</span>
          <span class="mx-kv-row__value">{{ templateLabel }}</span>
        </div>
        <button type="button" class="mx-menu-row" data-test="props-avatar-row" @click="subview = 'avatar'">
          <span class="mx-menu-row__main">
            <span class="mx-menu-row__label">{{ t('agent.avatarSectionTitle') }}</span>
          </span>
          <span class="mx-menu-row__right">
            <img
              v-if="currentAvatarPreviewUrl"
              class="mx-props__avatar"
              :src="currentAvatarPreviewUrl"
              :alt="agent.name"
              width="28"
              height="28"
            />
            <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
        <button type="button" class="mx-menu-row" data-test="props-model-row" @click="subview = 'model'">
          <span class="mx-menu-row__main">
            <span class="mx-menu-row__label">{{ t('member.model') }}</span>
          </span>
          <span class="mx-menu-row__right">
            <span class="mx-menu-row__value mx-props__value--mono">{{ modelLabel }}</span>
            <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
      </SettingsSection>

      <SettingsSection :title="t('agent.allowTools')">
        <button type="button" class="mx-menu-row" data-test="props-tools-mode-row" @click="subview = 'toolsMode'">
          <span class="mx-menu-row__main">
            <span class="mx-menu-row__label">{{ t('common.configMode') }}</span>
          </span>
          <span class="mx-menu-row__right">
            <span class="mx-menu-row__value mx-props__mode">{{ toolsModeLabel }}</span>
            <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
        <button
          v-if="configModeTools === 'manual'"
          type="button"
          class="mx-menu-row"
          data-test="props-tools-edit-row"
          @click="subview = 'tools'"
        >
          <span class="mx-menu-row__main">
            <span class="mx-menu-row__label">{{ t('agent.allowTools') }}</span>
          </span>
          <span class="mx-menu-row__right">
            <span class="mx-menu-row__value mx-props__count">{{ selectedTools.length }}</span>
            <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
      </SettingsSection>

      <SettingsSection :title="t('agent.skills')">
        <button type="button" class="mx-menu-row" data-test="props-skills-mode-row" @click="subview = 'skillsMode'">
          <span class="mx-menu-row__main">
            <span class="mx-menu-row__label">{{ t('common.configMode') }}</span>
          </span>
          <span class="mx-menu-row__right">
            <span class="mx-menu-row__value mx-props__mode">{{ skillsModeLabel }}</span>
            <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
        <button
          v-if="configModeSkills === 'manual'"
          type="button"
          class="mx-menu-row"
          data-test="props-skills-edit-row"
          @click="subview = 'skills'"
        >
          <span class="mx-menu-row__main">
            <span class="mx-menu-row__label">{{ t('agent.skills') }}</span>
          </span>
          <span class="mx-menu-row__right">
            <span class="mx-menu-row__value mx-props__count">{{ selectedSkills.length }}</span>
            <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
          </span>
        </button>
      </SettingsSection>

      <SettingsSection>
        <button
          type="button"
          class="mx-cell-action mx-cell-action--primary"
          data-test="props-save-btn"
          :disabled="!canSave"
          @click="handleSave"
        >
          {{ saving ? t('common.saving') : t('common.save') }}
        </button>
        <button
          type="button"
          class="mx-cell-action"
          data-test="props-restore-btn"
          :disabled="!hasChanges || saving"
          @click="handleRestore"
        >
          {{ t('common.restore') }}
        </button>
      </SettingsSection>

      <p v-if="saveError" class="mx-hint mx-hint--error">{{ saveError }}</p>
      <p v-else-if="saveSuccess" class="mx-hint">{{ saveSuccess }}</p>
    </template>
  </div>
</template>

<style scoped>
.mx-props__value--mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.86rem;
}

.mx-props__chip {
  word-break: break-all;
}

.mx-props__avatar {
  border-radius: 8px;
  object-fit: cover;
}
</style>
