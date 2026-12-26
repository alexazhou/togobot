<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMobileTheme } from '../composables/useMobileTheme';
import MobileThemeGlyph from './MobileThemeGlyph.vue';

/**
 * 手机端日/夜主题切换按钮。
 *
 * 会话页顶栏与任务页的合并头部共用这一个组件：两处各写一遍图标与文案，
 * 迟早会漂成「一个能切、一个文案不对」两套实现。
 *
 * 字形（太阳 / 月亮）抽在 `MobileThemeGlyph` 里，系统设置页右上角的
 * `SettingsThemeShortcut` 共用同一份（#766：两处口径必须一致）。
 */
const { t } = useI18n();
const { isDark, toggle } = useMobileTheme();

const label = computed(() => (isDark.value ? t('topbar.switchToLight') : t('topbar.switchToDark')));
</script>

<template>
  <button type="button" class="mx-theme-btn" :aria-label="label" :title="label" @click="toggle">
    <!-- 当前是暗色 → 按钮给出「切换到亮色」的太阳；反之给月亮（与设置页同一份字形） -->
    <MobileThemeGlyph :dark="isDark" class="mx-theme-btn__icon" />
  </button>
</template>

<style scoped>
.mx-theme-btn {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  -webkit-tap-highlight-color: transparent;
}

.mx-theme-btn:active {
  background: var(--surface-panel-muted);
  color: var(--text-primary);
}

.mx-theme-btn__icon {
  width: 20px;
  height: 20px;
}
</style>
