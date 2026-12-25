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
 * Operator 2026-12-26 定（方案 B）：折叠箭头仍贴正文右下角，但**接受压字、一律不再让位** ——
 * 折叠 / 展开两种状态、所有正文形态（纯文本 / markdown / 代码块 / 表格）都不挂让位带或尾部浮块，
 * 箭头做成半透明（见 ActivityCollapseToggle），压住末行右端也不挡阅读。
 * 早先的三套让位（#620 整列 padding-right、#719/#725 尾部浮块、markdown 的 flow-root 包浮块）
 * 一并删除 —— 让位要按内容形态与状态逐格算行盒高度，正是「右边空一列 / 下面空一行」反复复发的根源。
 */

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
