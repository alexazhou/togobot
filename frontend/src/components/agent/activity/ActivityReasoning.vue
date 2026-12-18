<template>
  <div class="agent-activity-item__reasoning-wrap">
    <div
      ref="bodyRef"
      class="agent-activity-item__reasoning"
      :class="{ 'agent-activity-item__reasoning--collapsed': collapsed }"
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

.agent-activity-item__reasoning::before {
  content: '';
  float: right;
  width: 36px;
  height: 100%;
  shape-outside: inset(calc(100% - 32px) 0 0 0);
}

.agent-activity-item__reasoning-mark {
  margin-right: 3px;
}

/* 不用 display: -webkit-box，避免 Safari 下 ::before 浮块被当成 box 子项把正文挤出裁切区而变空白 */
.agent-activity-item__reasoning--collapsed {
  max-height: 6em;
  overflow: hidden;
}
</style>
