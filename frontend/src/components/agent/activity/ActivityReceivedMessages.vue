<template>
  <div
    v-for="(msg, idx) in messages"
    :key="idx"
    class="agent-activity-item__received-message-wrap"
  >
    <p
      :ref="(el) => setMessageRef(idx, el)"
      class="agent-activity-item__received-message"
      :class="{ 'agent-activity-item__received-message--expanded': !isCollapsed(idx) }"
    ><span class="agent-activity-item__received-sender">{{ msg.sender }}:</span><span
      v-if="msg.imageCount && msg.imageCount > 0"
      class="agent-activity-item__received-image-tag"
      data-testid="received-message-image-tag"
    >{{ msg.imageCount > 1 ? `${t('chat.imagePreviewLabel')} ×${msg.imageCount}` : t('chat.imagePreviewLabel') }}</span><template v-if="msg.content"> {{ msg.content }}</template></p>
    <ActivityCollapseToggle
      v-if="overflows[idx]"
      :collapsed="isCollapsed(idx)"
      @toggle="toggle(idx)"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch, type ComponentPublicInstance } from 'vue';
import { useI18n } from 'vue-i18n';
import ActivityCollapseToggle from './ActivityCollapseToggle.vue';

/**
 * message_received 的「收到的消息」块。
 */
const props = defineProps<{
  messages: Array<{ sender: string; content: string; imageCount?: number }>;
}>();

const { t } = useI18n();

const collapsedMap = ref<Record<number, boolean>>({});
const overflows = ref<Record<number, boolean>>({});
const messageRefs = ref<Array<HTMLElement | null>>([]);

function isCollapsed(idx: number): boolean {
  return collapsedMap.value[idx] ?? true;
}

function toggle(idx: number): void {
  collapsedMap.value = {
    ...collapsedMap.value,
    [idx]: !isCollapsed(idx),
  };
}

function measureMessage(idx: number): void {
  const el = messageRefs.value[idx];
  const msg = props.messages[idx];
  if (!el || !msg) {
    overflows.value[idx] = false;
    return;
  }
  if (!isCollapsed(idx)) {
    return;
  }
  if (el.clientHeight === 0) {
    const trimmed = msg.content.trim();
    overflows.value[idx] = trimmed.split('\n').length > 3 || trimmed.length > 120;
    return;
  }
  overflows.value[idx] = el.scrollHeight - el.clientHeight > 1;
}

function measureAll(): void {
  props.messages.forEach((_, idx) => {
    measureMessage(idx);
  });
}

const resizeObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver(() => {
    measureAll();
  })
  : null;

function setMessageRef(idx: number, el: Element | ComponentPublicInstance | null): void {
  const prev = messageRefs.value[idx];
  const next = el instanceof HTMLElement ? el : null;
  if (prev === next) {
    return;
  }
  if (prev && resizeObserver) {
    resizeObserver.unobserve(prev);
  }
  messageRefs.value[idx] = next;
  if (next && resizeObserver) {
    resizeObserver.observe(next);
  }
}

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
});

watch(
  () => props.messages,
  async () => {
    collapsedMap.value = {};
    overflows.value = {};
    messageRefs.value = messageRefs.value.slice(0, props.messages.length);
    await nextTick();
    measureAll();
  },
  { immediate: true, deep: true },
);

watch(
  collapsedMap,
  async () => {
    await nextTick();
    measureAll();
  },
);
</script>

<style scoped>
.agent-activity-item__received-message-wrap {
  position: relative;
  min-width: 0;
}

.agent-activity-item__received-message {
  margin: 0;
  padding-left: 22px;
  color: var(--activity-danger-fg, var(--text));
  font-size: 0.76rem;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}

.agent-activity-item__received-message--expanded {
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
}

.agent-activity-item__received-sender {
  font-weight: 600;
  color: var(--activity-danger-fg, var(--text-strong));
  margin-right: 4px;
}

.agent-activity-item__received-image-tag {
  display: inline-block;
  margin-right: 4px;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.4;
  vertical-align: baseline;
}
</style>
