<template>
  <div
    class="agent-activity-item__chat-reply"
    :class="{ 'agent-activity-item__chat-reply--collapsed': collapsed && collapsible }"
  >
    <MarkdownContent :content="content" />
    <ActivityCollapseToggle
      v-if="collapsible"
      :collapsed="collapsed"
      @toggle="emit('toggle')"
    />
  </div>
</template>

<script setup lang="ts">
import MarkdownContent from '../../ui/MarkdownContent.vue';
import ActivityCollapseToggle from './ActivityCollapseToggle.vue';

/**
 * 发言/回复正文块（send_chat_msg / chat_reply 共用）。
 */
defineProps<{
  content: string;
  collapsed: boolean;
  collapsible: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>

<style scoped>
.agent-activity-item__chat-reply {
  padding-left: 22px;
  display: flex;
  font-size: 0.8rem;
  line-height: 1.55;
  min-width: 0;
  color: var(--text);
  position: relative;
}

.agent-activity-item__chat-reply :deep(> .markdown-content) {
  flex: 1 1 auto;
  min-width: 0;
}

.agent-activity-item__chat-reply :deep(> .markdown-content)::before {
  content: '';
  float: right;
  width: 36px;
  height: 100%;
  shape-outside: inset(calc(100% - 32px) 0 0 0);
}

.agent-activity-item__chat-reply--collapsed {
  max-height: 10em;
  overflow: hidden;
}

.agent-activity-item__chat-reply--collapsed::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 2.5em;
  background: linear-gradient(transparent, color-mix(in srgb, var(--panel-bg) 94%, var(--surface-soft) 6%));
  pointer-events: none;
}
</style>
