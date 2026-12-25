<template>
  <button
    type="button"
    class="agent-activity-item__chat-reply-toggle"
    :class="{ 'agent-activity-item__chat-reply-toggle--expanded': !collapsed }"
    :aria-expanded="collapsed ? 'false' : 'true'"
    :aria-label="label"
    :title="label"
    @click="emit('toggle')"
  >
    <svg
      class="agent-activity-item__collapse-icon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 6.25 8 10.75l4.5-4.5" />
    </svg>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

/**
 * 活动卡片的折叠/展开控件（#614；#620 起两个状态都贴正文块右下角、不占行）。
 *
 * 原来是「展开 / 收起」两个字的文字按钮，独占一行（手机端还有 32px 最小高度），
 * 卡片下方一整行只放得下这两个字，很占地方。现在改成菱形箭头图标：
 * - 折叠态 → 朝下（点击=向下展开）；展开态 → 旋转 180° 朝上（点击=收起）；
 * - 图标按钮本身不含文字，语义（展开/收起）走 `aria-label` + `title`，展开状态走 `aria-expanded`；
 * - 尺寸/定位/命中区由父组件 `:deep(.agent-activity-item__chat-reply-toggle*)` 提供
 *   （与拆分前同一套选择器，见 activityStyleHitSet 判据）。
 *
 * 四处折叠共用：`ActivityChatReply`、`ActivityReasoning`、`ActivityToolResult`、`ActivityEditDiff`。
 * 2026-12-26（方案 B）：半透明（`opacity: 0.6`）+ 正文一律不让位。
 */
const props = defineProps<{
  /** 折叠状态：true = 内容被折叠（按钮应显示「展开」） */
  collapsed: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();

const { t } = useI18n();

const label = computed(() => (props.collapsed ? t('common.expand') : t('common.collapse')));
</script>

<style scoped>
/* #620 折叠控件：右下角悬浮圆底图标按钮，折叠态与展开态都不另起一行。 */
/*
 * Operator 2026-12-26 定（方案 B）：箭头保留在正文右下角，但**不再让正文让位**（接受压字），
 * 改成半透明 —— 压住末行右端时底下的字仍透得出来；悬停 / 聚焦时恢复不透明，方便看清点击目标。
 */
.agent-activity-item__chat-reply-toggle {
  position: absolute;
  right: 2px;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: var(--surface-activity-item);
  color: var(--accent);
  opacity: 0.6;
  cursor: pointer;
  line-height: 0;
  z-index: 1;
}

.agent-activity-item__chat-reply-toggle:hover,
.agent-activity-item__chat-reply-toggle:focus-visible {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  opacity: 1;
}

.agent-activity-item__collapse-icon {
  display: block;
  transition: transform 0.15s ease;
}

.agent-activity-item__chat-reply-toggle--expanded .agent-activity-item__collapse-icon {
  transform: rotate(180deg);
}
</style>
