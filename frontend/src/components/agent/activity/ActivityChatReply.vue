<template>
  <div
    class="agent-activity-item__chat-reply"
    :class="{
      'agent-activity-item__chat-reply--collapsed': collapsed && collapsible,
      'agent-activity-item__chat-reply--collapsible': collapsible,
    }"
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

/* 正文子项撑满剩余宽度（`min-width: 0` 防止长串/代码块把 flex 子项顶宽）。 */
.agent-activity-item__chat-reply :deep(> .markdown-content) {
  flex: 1 1 auto;
  min-width: 0;
}

/*
 * 展开态用固定 `padding-right: 36px` 给右下角折叠箭头（桌面 28px / 手机 32px + right 2px）
 * 留出右侧让位带：既不会像 `float: right + shape-outside` 那样改变盒高导致溢出，
 * 也不会像 `padding-bottom: 32px` 那样在末行下方多占一整行空白（与 ActivityReasoning / ActivityToolResult 对齐）。
 * 只在「可折叠 + 展开态」生效：折叠态（10em 截断 + 渐隐遮罩 + 箭头叠在末行上）与短消息（无箭头）保持原样。
 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) {
  padding-right: 36px;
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
