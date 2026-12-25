<template>
  <div
    class="agent-activity-edit-diff"
    :class="{
      'agent-activity-edit-diff--collapsible': collapsible,
      'agent-activity-edit-diff--collapsed': collapsible && collapsed,
    }"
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

/*
 * #725 右侧让位：与 #719（ActivityChatReply / ActivityReasoning）修的是同一处缺陷 ——
 * 展开态整块 `padding-right: 36px` 让 diff 面板右侧常驻一整列空白。
 *
 * 但 diff 不能照搬「尾部浮块」：`__body` 是 `pre`（行内不折行，靠 `overflow-x: auto` 横滚），
 * 每一行都是 `display: flex` 的 `__line`。浮块进不了 flex 子项的行盒，给末行加 padding 也收窄不了
 * 不折行的行盒（文字只会溢出到 padding 上，照样压在箭头下面）。所以展开态改为**在底部让出箭头
 * 那一行的高度**（32px，箭头高 32px 且贴底），把「一整列的常驻空白」换成「底部一条一次性空白」：
 * 面板重新用满整宽，箭头落在卡片表面的空带里，不压任何 diff 文本、也不裁字。
 * 配色（#718 的 `--edit-diff-*` token）一律未动。
 *
 * #731：折叠态那条 `padding-right: 36px` 也让位带删掉（Operator 12-25 21:18 定：「应该把折叠态
 * 这 36px 也去掉」）。折叠态 8 行截断时 diff 面板同样用满卡片宽度；「箭头不得压字」不再作为要求
 * （Operator 21:20 口径），故折叠态不加底部让位。
 */
.agent-activity-edit-diff--collapsible:not(.agent-activity-edit-diff--collapsed) {
  padding-bottom: 32px;
}

.agent-activity-edit-diff__body {
  margin: 0;
  padding: 6px 0;
  overflow-x: auto;
  border-radius: 6px;
  /* #718：配色全部走主题 token（`theme/tokens.css` 里按主题各给一份取值）。
     这里一字不写死色值——写死的那一版（`9500b80f`）在暗色主题下就是一整块白底。 */
  background: var(--edit-diff-bg);
  color: var(--edit-diff-text);
  /* 暗色下用 1px 内描边把卡片从活动条目面上托出来；浅色是 transparent ⇒ 观感与改动前一致。
     用 inset shadow 而不是 border，是为了浅色主题零布局位移（不占 1px）。 */
  box-shadow: inset 0 0 0 1px var(--edit-diff-border);
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.7rem;
  line-height: 1.45;
}

.agent-activity-edit-diff__line {
  display: flex;
  align-items: flex-start;
  padding: 0 8px 0 0;
  white-space: pre;
  color: var(--edit-diff-text);
}

.agent-activity-edit-diff__no {
  flex: none;
  width: 2.4em;
  padding: 0 6px 0 0;
  color: var(--edit-diff-line-no);
  font-variant-numeric: tabular-nums;
  text-align: right;
  user-select: none;
}

.agent-activity-edit-diff__code {
  flex: 1 1 auto;
  min-width: 0;
}

.agent-activity-edit-diff__line[data-kind='meta'] {
  color: var(--edit-diff-meta);
}

.agent-activity-edit-diff__line[data-kind='add'] {
  background: var(--edit-diff-add-bg);
  color: var(--edit-diff-add-text);
}

.agent-activity-edit-diff__line[data-kind='del'] {
  background: var(--edit-diff-del-bg);
  color: var(--edit-diff-del-text);
}

.agent-activity-edit-diff__line[data-kind='add'] .agent-activity-edit-diff__no,
.agent-activity-edit-diff__line[data-kind='del'] .agent-activity-edit-diff__no {
  color: inherit;
  opacity: 0.72;
}
</style>
