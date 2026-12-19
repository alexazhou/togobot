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
 * #640：展开态的折叠箭头（绝对定位贴右下角，视觉 32px / 桌面 28px）下面留一条让位带，
 * 正文不再被箭头压住、也不会溢出卡片底边框。
 *
 * 这里**不再**用 #625 的「`::before` 浮块 `height: 100%` + `shape-outside` 只让末 1~2 行缩进 36px」：
 * 那个浮块的高度取自正文块高度，而它的 shape 又反过来改变正文的换行行数（末行被挤到下一行）——
 * 引擎按「未缩进」的正文算盒子高度，多出来的那一行不参与盒子高度，正文直接溢出卡片底边框
 * （Operator 手机端截图 393：末行「别顺手改）。」压到边框之外；宽度不同复现与否取决于是否多折一行）。
 * 固定 `padding-bottom` 与正文内容脱钩，盒子高度永远自洽。
 * 只在「可折叠 + 展开态」生效：折叠态（10em 截断 + 渐隐遮罩 + 箭头叠在末行上）与短消息（无箭头）保持原样。
 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) {
  padding-bottom: 32px;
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
