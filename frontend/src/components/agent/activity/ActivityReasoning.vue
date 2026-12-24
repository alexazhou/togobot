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
 * #646：折叠态（6em 截断 + `overflow: hidden`）保留 `::before` 浮块：那时块高被 `max-height` 钉死，
 * 浮块给底部 32px 里的末行让位、被挤出的行本来就被裁掉（不产生可见溢出）；保留它，折叠态的可见
 * 行数 / 截断点、以及 `scrollHeight - clientHeight` 的「要不要给展开按钮」判定才与改前一致。
 */
.agent-activity-item__reasoning--collapsed::before {
  content: '';
  float: right;
  width: 36px;
  height: 100%;
  shape-outside: inset(calc(100% - 32px) 0 0 0);
}

/*
 * #719 展开态不再整块留 `padding-right: 36px`（每条思考的每一行都少用 36px，很高时就是右侧
 * 空了一整列）。改成在正文块自身的 `::after` 上放一个 36×32 的尾部浮块：思考正文是
 * `white-space: pre-wrap` 的行内文本（没有子块），浮块会排进最后一个行盒 —— 只有与右下角
 * 折叠箭头同高的那一两行收窄，上面的行都吃满整宽。
 * 与折叠态 `::before` 不同：这里高度是固定的 36×32（不取自正文块高度），不会出现 #646 那条
 * 「盒高按未缩进正文算 ⇒ 正文溢出卡片底边框」的反馈环。
 * 只在「可折叠 + 展开态」生效：短思考（无箭头）与折叠态保持原样。
 */
.agent-activity-item__reasoning--collapsible:not(.agent-activity-item__reasoning--collapsed)::after {
  content: '';
  display: block;
  float: right;
  width: 36px;
  height: 32px;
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
