<script setup lang="ts">
/**
 * 设置页「行式入口」（#507 对齐参考图）。
 *
 * 一行 = 图标 + 名称 +（当前值）+（右箭头）。三种形态都在这一个组件里：
 * - `interactive`（默认）= 可点，渲染成 `<button>`，右侧带箭头，点开页内二级选择层；
 * - 非交互（如「版本」）= 渲染成 `<div>`，右侧只有值、**不画箭头**——画了箭头就暗示能点进去，
 *   那是树形控件里的谎言。
 * - 给了 `href`（如设备切换 `/?view=pc`）= 渲染成 `<a>`，走**浏览器整页导航**：这类跳转要
 *   经过后端分流、且必须在 PWA standalone（无地址栏）里也能用，不能拦成 JS 调用。
 *
 * 组件不发请求、不改状态，只把点击抛给页面，便于单测。
 */
import SettingsIcon from './SettingsIcon.vue';
import type { SettingsIconName, SettingsIconTone } from './types';

withDefaults(defineProps<{
  /** 图标语义名（见 SettingsIcon）。 */
  icon: SettingsIconName;
  /** 图标色调。 */
  tone?: SettingsIconTone;
  /** 行名称。 */
  label: string;
  /** 右侧当前值（如「深色」「English」），省略则不显示。 */
  value?: string;
  /** 值是否用弱化色（默认弱化；失败态由调用方传 tone 类，不走这里）。 */
  valueTone?: 'normal' | 'muted' | 'danger';
  /** 是否可点（渲染 button + 箭头）。 */
  interactive?: boolean;
  /**
   * 整页导航目标（#543）：给了就渲染成 `<a href>`，不拦截点击。
   * 设备切换必须是真链接——它要经过后端 `?view=` 分流，且在 PWA standalone 里也得能用。
   */
  href?: string;
  /** 禁用（可点行但当前不可操作，如切换中）。 */
  disabled?: boolean;
}>(), {
  tone: 'blue',
  value: '',
  valueTone: 'muted',
  interactive: true,
  href: '',
  disabled: false,
});

const emit = defineEmits<{
  select: [];
}>();

function onClick(): void {
  emit('select');
}
</script>

<template>
  <component
    :is="href ? 'a' : interactive ? 'button' : 'div'"
    class="mx-set-row"
    :class="{ 'mx-set-row--static': !href && !interactive, 'is-disabled': !href && disabled }"
    :href="href || undefined"
    :type="!href && interactive ? 'button' : undefined"
    :disabled="!href && interactive ? disabled : undefined"
    :data-test="href ? 'settings-row-link' : undefined"
    @click="!href && interactive && onClick()"
  >
    <SettingsIcon :name="icon" :tone="tone" />
    <span class="mx-set-row__label">{{ label }}</span>
    <span v-if="value" class="mx-set-row__value" :class="`is-${valueTone}`">{{ value }}</span>
    <svg
      v-if="interactive"
      class="mx-set-row__chevron"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M9 5l7 7-7 7" />
    </svg>
  </component>
</template>

<style scoped>
.mx-set-row {
  position: relative;
  display: flex;
  /* 显式 border-box：`button` 默认就是 border-box，`div`（不可点行）却是 content-box，
     不写这一行会让静态行比卡片宽出 padding 的 28px，值被裁在卡片外面。 */
  box-sizing: border-box;
  width: 100%;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  padding: 0 14px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 1.0625rem;
  text-align: left;
  text-decoration: none;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.mx-set-row + .mx-set-row::before,
.mx-set-row + .mx-set-row--static::before {
  content: '';
  position: absolute;
  top: 0;
  left: 56px;
  right: 14px;
  height: 1px;
  background: var(--border-subtle);
}

.mx-set-row--static {
  cursor: default;
}

.mx-set-row:active:not(.is-disabled):not(.mx-set-row--static) {
  background: var(--mx-row-selected-bg);
}

.mx-set-row.is-disabled {
  opacity: 0.55;
  cursor: default;
}

.mx-set-row__label {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--text-strong);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mx-set-row__value {
  flex: none;
  max-width: 46%;
  overflow: hidden;
  font-size: 1rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mx-set-row__value.is-muted {
  color: var(--text-tertiary);
}

.mx-set-row__value.is-normal {
  color: var(--text-secondary);
}

.mx-set-row__value.is-danger {
  color: var(--text-danger-strong);
}

.mx-set-row__chevron {
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--text-tertiary);
  opacity: 0.8;
}
</style>
