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
 * Operator 2026-12-26 定（方案 B）：折叠箭头仍贴正文右下角，但**接受压字、一律不再让位** ——
 * 折叠 / 展开两种状态都不挂浮块 / 让位带（#646 折叠态 ::before、#719 展开态 ::after 一并删除），
 * 箭头做成半透明（见 ActivityCollapseToggle），压住末行右端也不挡阅读。
 */

.agent-activity-item__reasoning-mark {
  margin-right: 3px;
}

/* 不用 display: -webkit-box，避免 Safari 下正文被挤出裁切区而变空白 */
.agent-activity-item__reasoning--collapsed {
  max-height: 6em;
  overflow: hidden;
}
</style>
