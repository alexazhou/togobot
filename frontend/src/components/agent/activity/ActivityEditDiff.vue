<template>
  <div
    class="agent-activity-edit-diff"
    :class="{ 'agent-activity-edit-diff--collapsible': collapsible }"
    data-testid="activity-edit-diff"
  >
    <pre class="agent-activity-edit-diff__body" :aria-label="t('agent.editDiff.label')"><code
      v-for="(line, index) in visibleLines"
      :key="index"
      class="agent-activity-edit-diff__line"
      :data-kind="line.kind"
    ><span class="agent-activity-edit-diff__no">{{ formatLineNo(displayLineNo(line)) }}</span><span class="agent-activity-edit-diff__code">{{ line.text }}</span></code></pre>
    <ActivityCollapseToggle
      v-if="collapsible"
      class="agent-activity-edit-diff__toggle"
      :collapsed="collapsed"
      @toggle="collapsed = !collapsed"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ActivityCollapseToggle from './ActivityCollapseToggle.vue';
import {
  EDIT_DIFF_COLLAPSED_LINES,
  type ActivityEditDiff,
  type ActivityEditDiffLine,
} from './activityEditDiff';

/**
 * edit 成功结果的 unified diff 块。
 * 只接收已经解析好的行；折叠状态由本组件自己管。
 */
const props = defineProps<{
  diff: ActivityEditDiff;
}>();

const { t } = useI18n();
const collapsed = ref(false);
const collapsible = computed(() => props.diff.lines.length > EDIT_DIFF_COLLAPSED_LINES);
const visibleLines = computed(() => (
  collapsible.value && collapsed.value
    ? props.diff.lines.slice(0, EDIT_DIFF_COLLAPSED_LINES)
    : props.diff.lines
));

function displayLineNo(line: ActivityEditDiffLine): number | null {
  if (line.kind === 'del') {
    return line.oldLine;
  }
  if (line.kind === 'add' || line.kind === 'context') {
    return line.newLine;
  }
  return null;
}

function formatLineNo(value: number | null): string {
  return value === null ? '' : String(value);
}
</script>

<style scoped>
.agent-activity-edit-diff {
  position: relative;
  min-width: 0;
  padding-left: 22px;
}

.agent-activity-edit-diff--collapsible {
  padding-right: 36px;
}

.agent-activity-edit-diff__body {
  margin: 0;
  padding: 6px 0;
  overflow-x: auto;
  border-radius: 6px;
  background: #ffffff;
  color: #213244;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.7rem;
  line-height: 1.45;
}

.agent-activity-edit-diff__line {
  display: flex;
  align-items: flex-start;
  padding: 0 8px 0 0;
  white-space: pre;
  color: #213244;
}

.agent-activity-edit-diff__no {
  flex: none;
  width: 2.4em;
  padding: 0 6px 0 0;
  color: #6a7d93;
  font-variant-numeric: tabular-nums;
  text-align: right;
  user-select: none;
}

.agent-activity-edit-diff__code {
  flex: 1 1 auto;
  min-width: 0;
}

.agent-activity-edit-diff__line[data-kind='meta'] {
  color: #51647a;
}

.agent-activity-edit-diff__line[data-kind='add'] {
  background: color-mix(in srgb, var(--state-success) 16%, #ffffff);
  color: #1f7a45;
}

.agent-activity-edit-diff__line[data-kind='del'] {
  background: color-mix(in srgb, var(--state-danger) 16%, #ffffff);
  color: #b42318;
}

.agent-activity-edit-diff__line[data-kind='add'] .agent-activity-edit-diff__no,
.agent-activity-edit-diff__line[data-kind='del'] .agent-activity-edit-diff__no {
  color: inherit;
  opacity: 0.72;
}
</style>
