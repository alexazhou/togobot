<template>
  <div class="agent-activity-item__reasoning-wrap">
    <div
      ref="bodyRef"
      class="agent-activity-item__reasoning"
      :class="{
        'agent-activity-item__reasoning--collapsed': collapsed,
        'agent-activity-item__reasoning--collapsible': overflows,
      }"
    ><span class="agent-activity-item__reasoning-mark" aria-hidden="true">💭</span>{{ content }}</div>
    <ActivityCollapseToggle
      v-if="overflows"
      class="agent-activity-item__reasoning-toggle"
      :collapsed="collapsed"
      @toggle="collapsed = !collapsed"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { useResizeObserver } from '../../../composables/useResizeObserver';
import ActivityCollapseToggle from './ActivityCollapseToggle.vue';

const props = defineProps<{
  content: string;
}>();

const collapsed = ref(true);
const bodyRef = ref<HTMLElement | null>(null);
const overflows = ref(false);

/**
 * 判断思考内容是否确实被四行裁掉了（决定要不要给「展开」按钮）。
 *
 * 有布局时按真实溢出判断；无布局环境（jsdom / 首帧）`clientHeight` 为 0，
 * 退回行数与字数启发式，避免出现「被裁掉却没有展开入口」的情况。
 */
function measureOverflow(): void {
  const el = bodyRef.value;
  if (!el) {
    overflows.value = false;
    return;
  }
  if (!collapsed.value) {
    return;
  }
  if (el.clientHeight === 0) {
    const trimmed = props.content.trim();
    overflows.value = trimmed.split('\n').length > 3 || trimmed.length > 120;
    return;
  }
  overflows.value = el.scrollHeight - el.clientHeight > 1;
}

useResizeObserver(bodyRef, () => measureOverflow());

watch(
  [() => props.content, bodyRef, collapsed],
  async () => {
    await nextTick();
    measureOverflow();
  },
  { immediate: true },
);
</script>

<style scoped>
.agent-activity-item__reasoning-wrap {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: row;
}

.agent-activity-item__reasoning {
  flex: 1 1 auto;
  padding-left: 0;
  font-size: 0.78rem;
  line-height: 1.5;
  min-width: 0;
  color: var(--text-description);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/*
 * #646（根因同 #640 对 ActivityChatReply 的结论）：**展开态不再**用 #625 的「`::before` 浮块
 * `height: 100%` + `shape-outside` 只让末 1~2 行缩进 36px」避让折叠箭头。
 * 那个浮块的高度取自正文块高度，而它的 shape 又反过来改变正文的换行行数（末行被挤到下一行）——
 * 引擎按「未缩进」的正文算盒子高度，多出来的那一行不参与盒高 ⇒ 展开态正文溢出块/卡片底边框
 * （Chrome 378–412px 约 16px）、WebKit 下折叠箭头压住末行。
 * 展开态的让位改由固定 `padding-bottom` 让位带承担（盖住手机端 32px / 桌面 28px 的箭头视觉）：
 * 盒子高度与正文内容脱钩，永远自洽。只在「可折叠 + 展开态」生效：短思考（无箭头）不加。
 *
 * 折叠态（6em 截断 + `overflow: hidden`）**保留**浮块：那时块高被 `max-height` 钉死，浮块给
 * 底部 32px 里的末行让位、被挤出的行本来就被裁掉（不产生可见溢出）；保留它，折叠态的可见
 * 行数 / 截断点、以及 `scrollHeight - clientHeight` 的「要不要给展开按钮」判定才与改前一致。
 */
.agent-activity-item__reasoning--collapsed::before {
  content: '';
  float: right;
  width: 36px;
  height: 100%;
  shape-outside: inset(calc(100% - 32px) 0 0 0);
}

.agent-activity-item__reasoning--collapsible:not(.agent-activity-item__reasoning--collapsed) {
  padding-bottom: 32px;
}

.agent-activity-item__reasoning-mark {
  margin-right: 3px;
}

/* 不用 display: -webkit-box，避免 Safari 下正文被挤出裁切区而变空白 */
.agent-activity-item__reasoning--collapsed {
  max-height: 6em;
  overflow: hidden;
}
</style>
