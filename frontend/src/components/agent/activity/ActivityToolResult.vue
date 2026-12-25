<template>
  <div
    class="agent-activity-item__tool-result-wrap"
    :class="{ 'agent-activity-item__tool-result-wrap--collapsible': collapsible }"
  >
    <ActivityImageResult v-if="image" :image="image" />
    <div
      v-else-if="markdown"
      ref="contentRef"
      class="agent-activity-item__tool-result agent-activity-item__tool-result--markdown"
      :class="{
        'agent-activity-item__tool-result--expanded': !collapsed,
        'agent-activity-item__tool-result--dedicated': isDedicated,
        'agent-activity-item__tool-result--collapsed': collapsed && collapsible,
      }"
    >
      <MarkdownContent :content="content" />
    </div>
    <p
      v-else
      ref="contentRef"
      class="agent-activity-item__tool-result"
      :class="{
        'agent-activity-item__tool-result--expanded': !collapsed,
        'agent-activity-item__tool-result--dedicated': isDedicated,
      }"
    >{{ content }}</p>
    <ActivityCollapseToggle
      v-if="collapsible"
      class="agent-activity-item__tool-result-toggle"
      :collapsed="collapsed"
      @toggle="collapsed = !collapsed"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import MarkdownContent from '../../ui/MarkdownContent.vue';
import ActivityCollapseToggle from './ActivityCollapseToggle.vue';
import ActivityImageResult from './ActivityImageResult.vue';
import { isToolResultCollapsible, type ActivityImage } from './activityViewModel';

const props = withDefaults(defineProps<{
  content: string;
  image?: ActivityImage | null;
  dedicated?: boolean;
  markdown?: boolean;
}>(), {
  image: null,
  dedicated: false,
  markdown: false,
});

const collapsed = ref(true);
const contentRef = ref<HTMLElement | null>(null);
const measuredOverflow = ref<boolean | null>(null);

function measureOverflow(): void {
  const el = contentRef.value;
  if (!el || props.image || !collapsed.value) {
    return;
  }
  // 真实浏览器有布局高度时以实际溢出为准，避免桌面宽屏 2 行文字因字数 > 120 误显展开按钮；
  // jsdom 单测下 clientHeight === 0，保留 null 回落到文本启发式。
  if (el.clientHeight > 0) {
    measuredOverflow.value = el.scrollHeight > el.clientHeight + 2;
  }
}

onMounted(() => {
  void nextTick(measureOverflow);
});

watch(
  () => [props.content, props.markdown, props.image] as const,
  () => {
    measuredOverflow.value = null;
    void nextTick(measureOverflow);
  },
);

const collapsible = computed(() => {
  if (props.image) {
    return false;
  }
  if (measuredOverflow.value !== null) {
    return measuredOverflow.value;
  }
  return isToolResultCollapsible(props.content);
});
const isDedicated = computed(() => props.dedicated && !collapsible.value);
</script>

<style scoped>
.agent-activity-item__tool-result-wrap {
  position: relative;
}

.agent-activity-item__tool-result {
  margin: 0;
  padding-left: 22px;
  color: var(--text);
  font-size: 0.76rem;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 5;
  overflow: hidden;
  white-space: pre-wrap;
  word-break: break-all;
}

/*
 * #725 展开态的右侧避让：不再给整块挂 `padding-right: 36px`（与 #719 在 ActivityChatReply /
 * ActivityReasoning 修的是同一处缺陷），改成「尾部浮块」：在正文末尾放一个 36×32 的浮块
 * （= 箭头视觉宽 32px + right 2px 再留一点余量），浮块只有落在行内流里才会排进最后一个行盒 ——
 * 于是只有与右下角箭头同高的末一两行收窄，上面的行全部吃满整宽。
 *
 * #731：折叠态那条 `padding-right: 36px` 也让位带删掉（Operator 12-25 21:18 定：「应该把折叠态
 * 这 36px 也去掉」）。折叠态（5 行裁切 / markdown 的 10em 截断）正文与展开态一样用满卡片宽度；
 * 「不得压字」不再作为要求（Operator 21:20 口径），故折叠态不再加浮块 / 底部让位。
 * 短结果（无箭头，`--dedicated` / 未裁切）本来就不参与。
 */

/*
 * 非 markdown 形态：`<p>` 是 `white-space: pre-wrap` 的行内文本（自动折行），浮块挂在自身 `::after`。
 *
 * 浮块 32px 高、而正文一行只有 `line-height: 1.45`（≈17.6px）：`.agent-activity-item__tool-result-wrap`
 * 是 grid item（BFC 根），会把浮块超出的那 ~14px 一并包进高度 ⇒ 展开后正文末尾和卡片底边之间
 * 凭空多出一行空白（末行短时尤其明显）。负下边距把浮块的 margin box 收回一行高：仍给最后一行
 * 让出 36px，但不再把卡片撑高（浮块本身是空块，溢出部分不可见）。
 */
.agent-activity-item__tool-result--expanded:not(.agent-activity-item__tool-result--markdown)::after {
  content: '';
  display: block;
  float: right;
  width: 36px;
  height: 32px;
  margin-bottom: calc(1.45em - 32px);
}

/*
 * markdown 形态：正文是块级子元素，浮块必须挂在**末块链最深的叶子块**上
 * （挂容器块 `.markdown-content` / `ul` 上时浮块排到该块之后 —— 既不让位又白占 32px 高），
 * 选择器与 #719 的 `ActivityChatReply` 同构。`flow-root` 把浮块高度包进块里，避免越过卡片底边框。
 */
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown :deep(> .markdown-content) {
  display: flow-root;
}

.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > :last-child:not(ul, ol, blockquote, table, div, pre, hr):not(:has(p, ul, ol, li, blockquote, table, div, pre, hr)))::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > ul:last-child > li:last-child:not(:has(p, ul, ol, blockquote, table, div, pre, hr)))::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > ol:last-child > li:last-child:not(:has(p, ul, ol, blockquote, table, div, pre, hr)))::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > blockquote:last-child > :last-child:not(ul, ol, blockquote, table, div, pre, hr):not(:has(p, ul, ol, li, blockquote, table, div, pre, hr)))::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > ul:last-child > li:last-child > p:last-child)::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > ol:last-child > li:last-child > p:last-child)::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > blockquote:last-child > :last-child > p:last-child)::after,
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > table:last-child > tbody:last-child > tr:last-child > td:last-child)::after {
  content: '';
  display: block;
  float: right;
  width: 36px;
  height: 32px;
}

/*
 * 末块是代码块：`pre` 不折行（还有自己的换行开关），浮块收窄不了行盒 ⇒ 退回该块内的让位带，
 * 只让这一块让出 36px（同 #719 的处理）。
 */
.agent-activity-item__tool-result--expanded.agent-activity-item__tool-result--markdown
  :deep(> .markdown-content > :last-child.markdown-code-block) {
  padding-right: 36px;
}

.agent-activity-item__tool-result--expanded,
.agent-activity-item__tool-result--dedicated {
  display: block;
  -webkit-line-clamp: unset;
}

.agent-activity-item__tool-result--markdown {
  display: block;
  -webkit-line-clamp: unset;
  white-space: normal;
  word-break: break-word;
}

.agent-activity-item__tool-result--markdown.agent-activity-item__tool-result--collapsed {
  max-height: 10em;
  overflow: hidden;
  position: relative;
}
</style>
