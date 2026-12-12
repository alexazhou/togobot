<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { avatarIndexFromRef, buildBuiltinAvatarRef, listAvatarUrls } from '../../../avatar';
import SettingsSection from './SettingsSection.vue';

withDefaults(defineProps<{
  modelValue: string | null;
  title?: string;
}>(), {
  title: undefined,
});

const emit = defineEmits<{
  select: [avatarRef: string | null];
  cancel: [];
}>();

const { t } = useI18n();
const avatarOptions = listAvatarUrls();
</script>

<template>
  <div class="mx-stack">
    <SettingsSection :title="title ?? t('agent.avatarSectionTitle')">
      <button
        type="button"
        class="mx-menu-row mx-pick-row"
        @click="emit('select', null)"
      >
        <span class="mx-menu-row__main">
          <span class="mx-menu-row__label">{{ t('common.auto') }}</span>
        </span>
        <span class="mx-menu-row__right">
          <span v-if="modelValue === null" class="mx-check-mark" aria-hidden="true">✓</span>
        </span>
      </button>
      <div class="mx-avatar-grid">
        <button
          v-for="item in avatarOptions"
          :key="item.index"
          type="button"
          class="mx-avatar-grid__item"
          :class="{ 'mx-avatar-grid__item--active': avatarIndexFromRef(modelValue) === item.index }"
          :aria-label="String(item.index)"
          @click="emit('select', buildBuiltinAvatarRef(item.index))"
        >
          <img :src="item.url" :alt="String(item.index)" width="44" height="44" loading="lazy" />
        </button>
      </div>
      <button type="button" class="mx-cell-action" @click="emit('cancel')">{{ t('common.cancel') }}</button>
    </SettingsSection>
  </div>
</template>

<style scoped>
.mx-avatar-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(52px, 1fr));
  gap: 8px;
  padding: 12px 14px;
  border-top: 1px solid var(--border-subtle);
}

.mx-avatar-grid__item {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 4px;
  border: 2px solid transparent;
  border-radius: 12px;
  background: transparent;
  cursor: pointer;
}

.mx-avatar-grid__item--active {
  border-color: var(--state-info);
}

.mx-avatar-grid__item img {
  border-radius: 8px;
  object-fit: cover;
}
</style>
