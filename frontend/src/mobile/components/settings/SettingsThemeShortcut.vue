<script setup lang="ts">
/**
 * 标题行右侧的主题快捷按钮（#507 对齐参考图右上角那个圆形按钮）。
 *
 * #766：字形与其它手机端页面（会话页顶栏 / 任务页头部 `MobileThemeButton`）**对齐**，
 * 两处共用 `MobileThemeGlyph` 这一份字形，语义统一为「点一下会切到哪」：
 * 按**实际生效**的外观出字形 —— 实际是暗 → 太阳（点一下切亮），实际是亮 → 月亮。
 * 之前按 `mode` 三态各画一个字形，`dark` 给的是月亮，跟别处「暗色给太阳」正好相反。
 *
 * 「跟随系统」这个信息仍然看得出，用两处表达：
 * - 圆形按钮的虚线边（「不是我自己定的」，沿用 #507 语汇）；
 * - 右下角的小点（`__resolved`，`data-resolved` 带出实际生效的那一档）。
 * 模式与实际生效仍由 `mode` / `resolved` 两个 prop 分开驱动。
 *
 * 组件只发 `toggle` 事件，切换语义（循环顺序、持久化、失败提示）由页面决定。
 */
import { computed } from 'vue';
import MobileThemeGlyph from '../MobileThemeGlyph.vue';

const props = defineProps<{
  /** 用户选择的模式。 */
  mode: 'light' | 'dark' | 'system';
  /** 当前实际生效的外观（system 模式下由 OS 决定）——字形看它，不看 `mode`。 */
  resolved: 'light' | 'dark';
  /** 无障碍标签（由页面按当前语言给出，含「当前：xx」信息）。 */
  label: string;
}>();

const emit = defineEmits<{
  toggle: [];
}>();

const isSystem = computed(() => props.mode === 'system');
</script>

<template>
  <button
    type="button"
    class="mx-theme-shortcut"
    :class="{ 'is-system': isSystem }"
    :aria-label="label"
    :title="label"
    @click="emit('toggle')"
  >
    <MobileThemeGlyph :dark="resolved === 'dark'" />
    <!-- system 模式下用一个小点标出「实际生效」的那一侧，避免用户以为按钮失灵 -->
    <span v-if="isSystem" class="mx-theme-shortcut__resolved" :data-resolved="resolved" aria-hidden="true" />
  </button>
</template>

<style scoped>
.mx-theme-shortcut {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border: 1px solid var(--border-subtle);
  border-radius: 50%;
  background: var(--surface-chip);
  color: var(--text-secondary);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-theme-shortcut:active {
  background: var(--mx-row-selected-bg);
}

/* 跟随系统：虚线边表示「不是我定的」 */
.mx-theme-shortcut.is-system {
  border-style: dashed;
}

.mx-theme-shortcut svg {
  width: 19px;
  height: 19px;
}

.mx-theme-shortcut__resolved {
  position: absolute;
  width: 6px;
  height: 6px;
  margin: 22px 0 0 22px;
  border-radius: 50%;
  background: var(--text-tertiary);
}

.mx-theme-shortcut__resolved[data-resolved='light'] {
  background: var(--state-warning, #e5a13a);
}

.mx-theme-shortcut__resolved[data-resolved='dark'] {
  background: var(--accent, #4a9eff);
}
</style>
