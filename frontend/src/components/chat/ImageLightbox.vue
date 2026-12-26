<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

/**
 * 跨端共享全屏图片预览灯箱（合并原 PC `ImageLightbox.vue` 与手机 `MobileImagePreview.vue`）：
 * - 键盘：`Esc` 关闭，`←` / `→` 切图（首尾不循环）；
 * - 桌面指针：左右导航按钮（触屏环境自动隐藏）；
 * - 触屏手势：左右滑动切图（阈值 48px，首尾不循环）、下拉超过 88px 关闭；
 * - 指示器：多图时顶部显示 `i / N` 计数，底部显示圆点指示器（44×44 触控热区，点击直达）；
 * - 遮罩点击关闭（点击图片、工具栏、翻页按钮、圆点不关闭）；
 * - 横竖屏刘海安全区：上下 `env(safe-area-inset-*)`，左右 `var(--mx-safe-left/right, 0px)`。
 */
const props = defineProps<{
  /** 已就绪的图片（`url` 是 `blob:` 地址）。 */
  images: Array<{ url: string; filename: string }>;
  /** 打开时的起始下标。 */
  startIndex?: number;
}>();

const emit = defineEmits<{
  close: [];
}>();

const { t } = useI18n();
const activeIndex = ref(props.startIndex ?? 0);

const activeImage = computed(() => props.images[activeIndex.value] ?? null);
const canPrev = computed(() => activeIndex.value > 0);
const canNext = computed(() => activeIndex.value < props.images.length - 1);

const SWIPE_THRESHOLD = 48;
const PULL_CLOSE_THRESHOLD = 88;

let startX = 0;
let startY = 0;
let tracking = false;

function close(): void {
  emit('close');
}

function goTo(index: number): void {
  if (index >= 0 && index < props.images.length) {
    activeIndex.value = index;
  }
}

function prev(): void {
  if (canPrev.value) {
    activeIndex.value -= 1;
  }
}

function next(): void {
  if (canNext.value) {
    activeIndex.value += 1;
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    close();
    return;
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    prev();
    return;
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    next();
  }
}

function handleOverlayClick(event: MouseEvent): void {
  if (event.target === event.currentTarget) {
    close();
  }
}

function firstTouch(event: TouchEvent): Touch | null {
  return event.touches?.[0] ?? event.changedTouches?.[0] ?? null;
}

function onTouchStart(event: TouchEvent): void {
  const touch = firstTouch(event);
  if (!touch) {
    return;
  }
  startX = touch.clientX;
  startY = touch.clientY;
  tracking = true;
}

function onTouchEnd(event: TouchEvent): void {
  if (!tracking) {
    return;
  }
  tracking = false;
  const touch = firstTouch(event);
  if (!touch) {
    return;
  }
  const deltaX = touch.clientX - startX;
  const deltaY = touch.clientY - startY;

  if (deltaY > PULL_CLOSE_THRESHOLD && Math.abs(deltaY) > Math.abs(deltaX)) {
    close();
    return;
  }
  if (Math.abs(deltaX) <= SWIPE_THRESHOLD || Math.abs(deltaX) <= Math.abs(deltaY)) {
    return;
  }
  if (deltaX < 0) {
    next();
  } else {
    prev();
  }
}

function onTouchCancel(): void {
  tracking = false;
}

function download(): void {
  const image = activeImage.value;
  if (!image) {
    return;
  }
  const anchor = document.createElement('a');
  anchor.href = image.url;
  anchor.download = image.filename || 'image';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

watch(() => props.startIndex, (value) => {
  activeIndex.value = value ?? 0;
});

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="activeImage"
      class="chat-image-lightbox mx-image-preview"
    role="dialog"
    aria-modal="true"
    :aria-label="t('chat.imagePreview')"
    data-testid="chat-image-lightbox"
    @click="handleOverlayClick"
    @touchstart.passive="onTouchStart"
    @touchend.passive="onTouchEnd"
    @touchcancel="onTouchCancel"
  >
    <div class="chat-image-lightbox__toolbar mx-image-preview__toolbar" @click.stop>
      <span class="chat-image-lightbox__counter mx-image-preview__counter">
        {{ activeIndex + 1 }} / {{ props.images.length }}
      </span>
      <button type="button" class="chat-image-lightbox__action mx-image-preview__action" @click.stop="download">
        {{ t('chat.imageDownload') }}
      </button>
      <button
        type="button"
        class="chat-image-lightbox__action chat-image-lightbox__close mx-image-preview__close"
        :aria-label="t('chat.imageClose')"
        @click.stop="close"
      >
        ×
      </button>
    </div>

    <button
      v-if="props.images.length > 1"
      type="button"
      class="chat-image-lightbox__nav is-prev"
      :disabled="!canPrev"
      :aria-label="t('chat.imagePrev')"
      @click.stop="prev"
    >
      ‹
    </button>

    <img
      class="chat-image-lightbox__image mx-image-preview__image"
      :src="activeImage.url"
      :alt="activeImage.filename"
      data-testid="mobile-image-preview-image"
    />

    <button
      v-if="props.images.length > 1"
      type="button"
      class="chat-image-lightbox__nav is-next"
      :disabled="!canNext"
      :aria-label="t('chat.imageNext')"
      @click.stop="next"
    >
      ›
    </button>

    <div v-if="props.images.length > 1" class="chat-image-lightbox__dots mx-image-preview__dots" @click.stop>
      <button
        v-for="(image, index) in props.images"
        :key="`${index}:${image.url}`"
        type="button"
        class="chat-image-lightbox__dot mx-image-preview__dot"
        :class="{ 'is-active': index === activeIndex }"
        :aria-label="`${index + 1} / ${props.images.length}`"
        :data-testid="`mobile-image-dot-${index}`"
        @click.stop="goTo(index)"
      />
    </div>
    </div>
  </Teleport>
</template>

<style scoped>
.chat-image-lightbox {
  --mx-safe-left: 0px;
  --mx-safe-right: 0px;
  position: fixed;
  inset: 0;
  /* 必须低于 App.vue 的 `.titlebar-drag-region`（z-index: 200），否则顶部 28px 拖不动（#319 规则）。 */
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, #000 86%, transparent);
  padding:
    env(safe-area-inset-top, 0px)
    var(--mx-safe-right, 0px)
    env(safe-area-inset-bottom, 0px)
    var(--mx-safe-left, 0px);
}

.chat-image-lightbox__toolbar {
  position: absolute;
  /* 桌面避开顶部 28px 拖动带，移动端叠加刘海安全区 */
  top: max(40px, calc(8px + env(safe-area-inset-top, 0px)));
  right: calc(16px + var(--mx-safe-right, 0px));
  display: flex;
  align-items: center;
  gap: 8px;
  color: #f5f5f5;
}

.chat-image-lightbox__counter {
  font-size: 0.8rem;
  opacity: 0.85;
}

.chat-image-lightbox__action {
  min-width: 44px;
  min-height: 36px;
  border: 1px solid color-mix(in srgb, #fff 32%, transparent);
  border-radius: 8px;
  padding: 6px 12px;
  background: color-mix(in srgb, #000 35%, transparent);
  color: #fff;
  font-size: 0.78rem;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.chat-image-lightbox__close {
  width: 36px;
  padding: 4px 0;
  font-size: 1.15rem;
  line-height: 1;
}

.chat-image-lightbox__image {
  max-width: min(92vw, 1400px);
  max-height: 86vh;
  object-fit: contain;
  border-radius: 6px;
  box-shadow: 0 12px 40px color-mix(in srgb, #000 55%, transparent);
}

.chat-image-lightbox__nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 40px;
  height: 64px;
  border: none;
  border-radius: 8px;
  background: color-mix(in srgb, #000 40%, transparent);
  color: #fff;
  font-size: 1.8rem;
  line-height: 1;
  cursor: pointer;
}

.chat-image-lightbox__nav:disabled {
  opacity: 0.25;
  cursor: not-allowed;
}

.chat-image-lightbox__nav.is-prev {
  left: 20px;
}

.chat-image-lightbox__nav.is-next {
  right: 20px;
}

.chat-image-lightbox__dots {
  position: absolute;
  bottom: calc(16px + env(safe-area-inset-bottom, 0px));
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.chat-image-lightbox__dot {
  position: relative;
  width: 8px;
  height: 8px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: color-mix(in srgb, #fff 42%, transparent);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.chat-image-lightbox__dot::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 44px;
  height: 44px;
  transform: translate(-50%, -50%);
}

.chat-image-lightbox__dot.is-active {
  background: #fff;
}

@media (hover: none) and (pointer: coarse) {
  .chat-image-lightbox__toolbar {
    top: calc(8px + env(safe-area-inset-top, 0px));
    right: calc(12px + var(--mx-safe-right, 0px));
    gap: 10px;
  }

  .chat-image-lightbox__action {
    min-height: 44px;
    border-radius: 10px;
  }

  .chat-image-lightbox__close {
    width: 44px;
  }

  .chat-image-lightbox__image {
    max-width: 100%;
    max-height: 100%;
  }

  .chat-image-lightbox__nav {
    display: none;
  }
}
</style>
