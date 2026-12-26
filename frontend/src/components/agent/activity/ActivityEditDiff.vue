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
 * Operator 2026-12-26 定（方案 B）：折叠箭头仍贴正文右下角，但**接受压字、一律不再让位** ——
 * diff 面板折叠 / 展开两种状态都不再留让位带（#725 展开态的底部 32px 一并删除），
 * 箭头做成半透明（见 ActivityCollapseToggle），压在末行右端也不挡阅读。
 * 配色（#718 的 `--edit-diff-*` token）一律未动。
 */

.agent-activity-edit-diff__body {
  margin: 0;
  padding: 6px 0;
  /*
   * #756：横向滚动后行底色只铺到「容器视口宽」就断掉。
   * 原因：`pre` 是滚动容器，`overflow-x: auto` 只让**内容**溢出，块级子元素（每条
   * `code.…__line`）的盒子宽度仍然只等于容器**内容盒宽**（实测 323px），远小于滚动内容宽
   * （实测 950px）。往右滚时行盒随内容一起左移，它的右边界走不到内容右侧 ⇒ add / del 行的
   * `background` 到 323px 处就没了，剩下的文字落在卡片底色上（Operator 2026-12-27 截图 482）。
   *
   * 修法：把这个块改成**单列网格** `grid-template-columns: minmax(max-content, 100%)` ——
   * 所有行都是唯一那一列的 grid item（默认 stretch），列宽 = 「最宽那行的内容宽」与「容器宽」
   * 取大者，于是行盒宽度恒等于滚动内容宽：
   *   - 内容溢出：列宽 = max-content（最宽行，实测 957.9 = scrollWidth）⇒ 每一行（含短行）
   *     的底色都铺到滚动内容右端，滚动后不再断；
   *   - 内容不溢出：列宽 = 100%（容器宽，实测 323 = clientWidth）⇒ 行底色仍铺满整行，
   *     观感与改动前一致。
   * 两个「不这么写」的坑：
   *   - `minmax(100%, max-content)`（参数写反）看着等价，其实不行：base size 被 100% 钉在
   *     323，剩余空间 = 0，track 不会再往 max-content 长 ⇒ 实测行宽还是 323，无效；
   *   - 给行加 `width: max-content` 也不行：每行只按自己的文字宽撑开，短行的底色参差不齐。
   * 也不给模板加包裹层：`pre` 里塞块级元素不合 HTML 内容模型，还会动到 DOM 结构断言。
   */
  display: grid;
  grid-template-columns: minmax(max-content, 100%);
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
