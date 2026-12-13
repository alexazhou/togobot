<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMobileSheet } from '../composables/useMobileSheet';

/**
 * 手机端通用底部弹层（iOS sheet 范式，#523）。
 *
 * 统一封装蒙版点击关闭、顶部拖拽条、下滑关闭手势、Escape、焦点陷阱/归还
 * 以及横竖屏安全区与滚动链隔离。
 */
defineProps<{
  title: string;
}>();

const emit = defineEmits<{
  (event: 'close'): void;
}>();

const { t } = useI18n();
const panelRef = ref<HTMLElement | null>(null);
const { dragOffset, dragging } = useMobileSheet(panelRef, { onClose: () => emit('close') });
</script>

<template>
  <div class="mx-sheet" role="dialog" aria-modal="true" :aria-label="title">
    <button type="button" class="mx-sheet__scrim" :aria-label="t('common.close')" @click="emit('close')"></button>

    <div
      ref="panelRef"
      class="mx-sheet__panel"
      tabindex="-1"
      :class="{ 'mx-sheet__panel--dragging': dragging }"
      :style="dragOffset ? { transform: `translateY(${dragOffset}px)` } : undefined"
    >
      <div class="mx-sheet__grabber" aria-hidden="true"></div>
      <header class="mx-sheet__head">
        <h2 class="mx-sheet__title">{{ title }}</h2>
        <button type="button" class="mx-sheet__close" :aria-label="t('common.close')" @click="emit('close')">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </button>
      </header>

      <slot />
    </div>
  </div>
</template>

<style scoped>
.mx-sheet {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}

.mx-sheet__scrim {
  position: absolute;
  inset: 0;
  border: 0;
  background: rgba(4, 10, 18, 0.52);
  -webkit-tap-highlight-color: transparent;
}

.mx-sheet__panel {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-height: 82vh;
  padding: 16px 16px calc(16px + var(--mx-safe-bottom));
  /* 横屏左右安全区：加在**面板**上而不是 .mx-sheet 容器上——scrim 是 inset:0 的独立子元素，
     给容器加 padding 会让那层暗色蒙版也一起内缩，刘海侧就会露出页面底色。
     无刘海设备上两个变量为 0px，等于原来的 16px。 */
  padding-left: calc(16px + var(--mx-safe-left));
  padding-right: calc(16px + var(--mx-safe-right));
  border-radius: 20px 20px 0 0;
  background: var(--surface-elevated);
  box-shadow: var(--shadow-panel);
  overflow-y: auto;
  /* #523：滚到底后不要把滚动链传给背后的页面（弹层打开时底层不得跟着滚）。 */
  overscroll-behavior: contain;
}

/* 跟手时不能有过渡，松手才回弹——否则面板会在手指下「粘住」。 */
.mx-sheet__panel--dragging {
  transition: none;
}

/* iOS sheet 的拖拽条：纯视觉提示（aria-hidden），告诉用户「这块可以往下拉」。 */
.mx-sheet__grabber {
  flex: 0 0 auto;
  align-self: center;
  width: 36px;
  height: 5px;
  margin: -8px 0 6px;
  border-radius: 999px;
  background: var(--border-default);
}

.mx-sheet__head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mx-sheet__title {
  flex: 1 1 auto;
  margin: 0;
  color: var(--text-primary);
  font-size: 1.06rem;
  font-weight: 700;
}

.mx-sheet__close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  -webkit-tap-highlight-color: transparent;
}
</style>
