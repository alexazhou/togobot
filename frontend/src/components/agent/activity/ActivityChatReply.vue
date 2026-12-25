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
 * Operator 2026-12-26 定（方案 B）：折叠箭头仍贴正文右下角，但**接受压字、一律不再让位** ——
 * 折叠 / 展开两种状态、所有正文形态（纯文本 / markdown / 代码块）都不挂让位带或尾部浮块，
 * 箭头做成半透明（见 ActivityCollapseToggle），压住末行右端也不挡阅读。
 * 早先的三套让位（#620 整列 padding-right、#625/#646 shape-outside 浮块、#719 尾部浮块）全部删除，
 * 不再为「箭头不压字」算行高 / 行盒 —— 那正是「右边空一列 / 下面空一行」反复复发的根源。
 */

.agent-activity-item__chat-reply--collapsed {
  max-height: 10em;
  overflow: hidden;
}
</style>
