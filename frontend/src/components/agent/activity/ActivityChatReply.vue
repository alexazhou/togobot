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
 * #719 展开态的右侧避让：不再给整块 `padding-right: 36px`。
 * 那条让位带是常驻的——卡片越高，正文每一行都少用 36px，看上去就是右侧空了一整列
 * （Operator 反馈「按钮占掉一整列」）。
 *
 * 改成「尾部浮块」：在正文末尾放一个 36×32 的浮块（= 箭头视觉宽 32px / 28px + right 2px 再留一点余量）。
 * 浮块只有落在**行内流**里才会排进最后一个行盒 —— 于是只有与右下角箭头同高的那一两行收窄，
 * 上面的行全部吃满整宽。挂载点因此必须是「末块链最深处那个叶子文本块」（`p` / `li` / `td`），
 * 不能挂在容器块（`.markdown-content` / `ul`）上：浮块排到容器块之后既不让位、又多占 32px 高。
 *
 * 与 #646 的差别：那时用 `height: 100%` 的浮块 + `shape-outside`，浮块高度取自正文块高度、
 * 而 shape 又反过来改变换行行数（引擎按未缩进的正文算盒高）⇒ 展开态正文溢出卡片底边框。
 * 这里浮块是固定 36×32，高度与正文无关，不会再出现那条反馈环。
 *
 * 只在「可折叠 + 展开态」生效：折叠态（10em 截断 + 渐隐遮罩 + 箭头叠在末行上）与短消息（无箭头）保持原样。
 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content) {
  /* 包住尾部浮块：否则浮块高度不计入块高，可能越过卡片底边框。 */
  display: flow-root;
}

/* 末块本身是文本块（p / h1–h6）；`:not(:has(块级))` 把「还套着块级子元素」的容器挡在外面。 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > :last-child:not(ul, ol, blockquote, table, div, pre, hr):not(:has(p, ul, ol, li, blockquote, table, div, pre, hr)))::after,
/* 末块是列表：落到最后一个 li（紧列表的 li 里没有块级子元素）。 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > ul:last-child > li:last-child:not(:has(p, ul, ol, blockquote, table, div, pre, hr)))::after,
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > ol:last-child > li:last-child:not(:has(p, ul, ol, blockquote, table, div, pre, hr)))::after,
/* 末块是引用块：落到它最后一个子块。 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > blockquote:last-child > :last-child:not(ul, ol, blockquote, table, div, pre, hr):not(:has(p, ul, ol, li, blockquote, table, div, pre, hr)))::after,
/* 松散列表（markdown-it 把 li 内容包进 <p>）：再下钻一层。 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > ul:last-child > li:last-child > p:last-child)::after,
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > ol:last-child > li:last-child > p:last-child)::after,
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > blockquote:last-child > :last-child > p:last-child)::after,
/* 末块是表格：落到末行末格（`td` 里是行内内容，浮块照样能进最后一个行盒）。 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > table:last-child > tbody:last-child > tr:last-child > td:last-child)::after {
  content: '';
  display: block;
  float: right;
  width: 36px;
  height: 32px;
}

/* 末块是代码块：`pre` 是 `white-space: pre`（不折行），浮块收窄不了行盒 ⇒ 退回让位带，只让这一块让出 36px。 */
.agent-activity-item__chat-reply--collapsible:not(.agent-activity-item__chat-reply--collapsed) :deep(> .markdown-content > :last-child.markdown-code-block) {
  padding-right: 36px;
}

.agent-activity-item__chat-reply--collapsed {
  max-height: 10em;
  overflow: hidden;
}
</style>
