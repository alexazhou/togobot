<template>
  <p
    v-for="(msg, idx) in messages"
    :key="idx"
    class="agent-activity-item__received-message"
  ><span class="agent-activity-item__received-sender">{{ msg.sender }}:</span> {{ msg.content }}</p>
</template>

<script setup lang="ts">
/**
 * message_received 的「收到的消息」块。
 */
defineProps<{
  messages: Array<{ sender: string; content: string }>;
}>();
</script>

<style scoped>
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

.agent-activity-item__received-sender {
  font-weight: 600;
  color: var(--activity-danger-fg, var(--text-strong));
  margin-right: 4px;
}
</style>
