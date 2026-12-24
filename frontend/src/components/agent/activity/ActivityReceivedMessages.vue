<template>
  <p
    v-for="(msg, idx) in messages"
    :key="idx"
    class="agent-activity-item__received-message"
  ><span class="agent-activity-item__received-sender">{{ msg.sender }}:</span><span
    v-if="msg.imageCount && msg.imageCount > 0"
    class="agent-activity-item__received-image-tag"
    data-testid="received-message-image-tag"
  >{{ msg.imageCount > 1 ? `${t('chat.imagePreviewLabel')} ×${msg.imageCount}` : t('chat.imagePreviewLabel') }}</span><template v-if="msg.content"> {{ msg.content }}</template></p>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';

/**
 * message_received 的「收到的消息」块。
 */
defineProps<{
  messages: Array<{ sender: string; content: string; imageCount?: number }>;
}>();

const { t } = useI18n();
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
