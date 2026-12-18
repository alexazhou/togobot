<template>
  <p
    v-if="command"
    class="agent-activity-item__tool-result agent-activity-item__tool-result--code"
  >{{ command }}</p>
  <p
    v-if="stdout"
    class="agent-activity-item__tool-result agent-activity-item__tool-result--stdout"
  >{{ stdout }}</p>
  <p
    v-if="stderr"
    class="agent-activity-item__tool-result agent-activity-item__tool-result--stderr"
  >{{ stderr }}</p>
</template>

<script setup lang="ts">
/**
 * execute_bash 的结果块。
 * 纯展示：只接收三个已格式化好的字符串，样式完全自托管。
 */
defineProps<{
  command: string;
  stdout: string;
  stderr: string;
}>();
</script>

<style scoped>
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

.agent-activity-item__tool-result--code {
  display: block;
  -webkit-line-clamp: unset;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.72rem;
  color: var(--activity-bash-fg, var(--muted));
}

.agent-activity-item__tool-result--stdout {
  color: var(--activity-bash-fg, var(--text));
}

.agent-activity-item__tool-result--stderr {
  color: var(--danger);
}
</style>
