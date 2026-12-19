<script setup lang="ts">
import { nextTick, ref, type CSSProperties } from 'vue';

const props = defineProps<{
  text: string;
  position?: 'top' | 'bottom';
}>();

const triggerRef = ref<HTMLElement | null>(null);
const tooltipRef = ref<HTMLElement | null>(null);
const show = ref(false);
const tooltipStyle = ref<CSSProperties>({});

function updatePosition(): void {
  if (!triggerRef.value) return;
  const rect = triggerRef.value.getBoundingClientRect();
  const pos = props.position ?? 'top';
  const margin = 8;
  const gap = 6;
  const tipRect = tooltipRef.value?.getBoundingClientRect();

  if (!tipRect || tipRect.width === 0 || tipRect.height === 0) {
    tooltipStyle.value = {
      position: 'fixed',
      ...(pos === 'top'
        ? { bottom: `${window.innerHeight - rect.top + gap}px` }
        : { top: `${rect.bottom + gap}px` }),
      left: `${rect.left + rect.width / 2}px`,
      transform: 'translateX(-50%)',
    };
    return;
  }

  let top = pos === 'top' ? rect.top - tipRect.height - gap : rect.bottom + gap;
  if (pos === 'bottom' && top + tipRect.height > window.innerHeight - margin) {
    const flippedTop = rect.top - tipRect.height - gap;
    if (flippedTop >= margin) {
      top = flippedTop;
    }
  } else if (pos === 'top' && top < margin) {
    const flippedBottom = rect.bottom + gap;
    if (flippedBottom + tipRect.height <= window.innerHeight - margin) {
      top = flippedBottom;
    }
  }
  const maxTop = Math.max(margin, window.innerHeight - tipRect.height - margin);
  top = Math.min(Math.max(margin, top), maxTop);

  const desiredLeft = rect.left + rect.width / 2 - tipRect.width / 2;
  const maxLeft = Math.max(margin, window.innerWidth - tipRect.width - margin);
  const left = Math.min(Math.max(margin, desiredLeft), maxLeft);

  tooltipStyle.value = {
    position: 'fixed',
    top: `${top}px`,
    left: `${left}px`,
  };
}

function onEnter(): void {
  updatePosition();
  show.value = true;
  nextTick(() => {
    if (show.value) {
      updatePosition();
    }
  });
}

function onLeave(): void {
  show.value = false;
}
</script>

<template>
  <span
    ref="triggerRef"
    class="hover-tooltip-trigger"
    @mouseenter="onEnter"
    @mouseleave="onLeave"
  >
    <slot />
    <Teleport to="body">
      <span v-if="show" ref="tooltipRef" class="hover-tooltip" :style="tooltipStyle">{{ text }}</span>
    </Teleport>
  </span>
</template>

<style scoped>
.hover-tooltip-trigger {
  display: inline-flex;
  align-items: center;
}
</style>

<style>
.hover-tooltip {
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--text-strong);
  color: var(--panel-bg);
  font-size: 0.72rem;
  font-weight: 400;
  white-space: nowrap;
  pointer-events: none;
  z-index: 99999;
}
</style>
