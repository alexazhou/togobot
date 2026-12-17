<template>
  <div
    class="agent-activity-item__chat-reply"
    :class="{ 'agent-activity-item__chat-reply--collapsed': collapsed && collapsible }"
  >
    <MarkdownContent :content="content" />
    <!-- #614 折叠控件放进正文块内；#620 折叠态/展开态都绝对定位贴正文块右下角（都不另起一行） -->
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
 * 发言/回复正文块（#213 从 AgentActivityItem 内联模板拆出）。
 * 两处用法（send_chat_msg 内容、chat_reply 正文）共用同一个折叠状态，
 * 因此折叠与否统一由父组件传入，子组件不持有状态（行为与拆分前一致）。
 * 样式由父组件 `:deep(.agent-activity-item__chat-reply*)` 穿透提供。
 *
 * #614：折叠控件从「正文块外的一整行文字按钮」改成块内右下角的箭头图标
 * （`ActivityCollapseToggle`），折叠态不再额外占一行。
 * #620：展开态那种「块级 + margin-left:auto」排布会单独占一整行，改成与折叠态一样
 * 绝对定位贴正文块右下角（本块的 `position: relative` 由父组件 `:deep` 规则提供）。
 */
defineProps<{
  content: string;
  /** 折叠状态（父组件的 chatReplyCollapsed） */
  collapsed: boolean;
  /** 是否值得给折叠按钮（长内容才给） */
  collapsible: boolean;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>
