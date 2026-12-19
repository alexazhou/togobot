<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAgentActivities } from '../../realtime/selectors';
import type { Translate } from '../agent/activity/activityViewModel';
import { workingIndicatorActivity } from './workingActivityLabel';

const props = withDefaults(defineProps<{
  agentId: number;
  name: string;
  avatarUrl: string;
  variant?: 'stream' | 'bar';
  dockBottom?: boolean;
  aboveQueue?: boolean;
  hideName?: boolean;
}>(), {
  variant: 'stream',
  dockBottom: false,
  aboveQueue: false,
  hideName: false,
});

const emit = defineEmits<{
  click: [agentId: number];
}>();

const { t } = useI18n();

/**
 * #626：指示条上再加一段「最新一条运行活动的说明」（Operator：「只看到谁在处理中，
 * 看不出它在干什么」，如「执行命令 · 追加值守记录」里的「追加值守记录」）。
 *
 * #628：推理（`llm_infer` / `reasoning`）占了大头，最新一条常常就是它 ⇒ 改为「保留上一条
 * 可读的非推理活动说明 + 追加思考标记」（`小马哥 · 追加值守记录 · 思考中...`）；本轮还没有
 * 可读说明时不拿上一轮的说明凑。
 *
 * #631（Operator 23:35）：「这里显示思考中之后，就不用再显示处理中了」—— 只要带思考标记就
 * **不再出现「处理中」**：本轮无上一条说明时，把思考标记直接放进说明位，走与有说明时相同的
 * `{name} · {activity}` 格式 ⇒ `小马哥 · 思考中...`（原来那版是 `小马哥 处理中 · 思考中...`）。
 *「{name} 处理中」只留给「非推理、也没有可读说明」这一种情况。
 *
 * 数据走已有的按 agentId 的实时活动通道（`useAgentActivities` → runtimeStore 的
 * WS `agent_activity` 写入）——不新增接口、不改 WS 协议，新活动到达即随 computed 更新。
 * 取值口径（哪种活动说什么 / 往回找的边界）全在 `workingActivityLabel.ts`，可单独单测。
 */
const activities = useAgentActivities(() => props.agentId);
const indicatorActivity = computed(() =>
  workingIndicatorActivity(t as unknown as Translate, activities.value),
);
const thinkingMarker = computed(() => t('chat.thinkingMarker'));
/** 带「思考中」标记的文案**一律不含「处理中」**（#631）。 */
const processingText = computed(() => {
  const { label, reasoning } = indicatorActivity.value;
  if (reasoning) {
    // 有上一条说明 ⇒ `{name} · {说明} · 思考中...`；没有 ⇒ 思考标记占说明位 ⇒ `{name} · 思考中...`。
    // 两种情况同一格式、同一 i18n 键，不给兜底另写一套（避免再出现「处理中 · 思考中」）。
    const activity = label ? `${label} · ${thinkingMarker.value}` : thinkingMarker.value;
    return t('chat.processingWithActivity', { name: props.name, activity });
  }
  return label
    ? t('chat.processingWithActivity', { name: props.name, activity: label })
    : t('chat.processing', { name: props.name });
});
const displayText = computed(() => {
  const { label, reasoning } = indicatorActivity.value;
  if (props.hideName) {
    if (reasoning) {
      return label || thinkingMarker.value;
    }
    return label || t('chat.processing', { name: '' }).trim();
  }
  if (reasoning) {
    return label
      ? t('chat.processingWithActivity', { name: props.name, activity: label })
      : props.name;
  }
  return processingText.value;
});
</script>

<template>
  <button
    v-if="variant === 'bar'"
    type="button"
    class="mx-working"
    :aria-label="processingText"
    :title="processingText"
    @click="emit('click', agentId)"
  >
    <img
      class="mx-working__avatar"
      :src="avatarUrl"
      :alt="name"
      width="22"
      height="22"
    />
    <span class="mx-working__text">{{ displayText }}</span>
    <svg
      v-if="indicatorActivity.reasoning"
      class="working-thinking-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-testid="working-thinking-icon"
    >
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M8.5 15.5h7.2a3.3 3.3 0 0 0 .4-6.58A4.6 4.6 0 0 0 7.3 8a3.6 3.6 0 0 0 1.2 7.5Z"
      />
      <circle cx="7.2" cy="18.2" r="1.15" fill="currentColor" />
      <circle cx="4.8" cy="20.4" r="0.8" fill="currentColor" />
    </svg>
    <span class="mx-working__chevron" aria-hidden="true">›</span>
  </button>

  <div
    v-else
    class="working-indicator working-indicator--clickable"
    :class="{
      'working-indicator--dock-bottom': dockBottom,
      'working-indicator--above-queue': aboveQueue,
    }"
    role="button"
    tabindex="0"
    :title="processingText"
    @click="emit('click', agentId)"
    @keydown.enter="emit('click', agentId)"
  >
    <img
      class="working-indicator-avatar"
      :src="avatarUrl"
      :alt="`${name} avatar`"
    />
    <span class="working-indicator-text">{{ displayText }}</span>
    <svg
      v-if="indicatorActivity.reasoning"
      class="working-thinking-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-testid="working-thinking-icon"
    >
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M8.5 15.5h7.2a3.3 3.3 0 0 0 .4-6.58A4.6 4.6 0 0 0 7.3 8a3.6 3.6 0 0 0 1.2 7.5Z"
      />
      <circle cx="7.2" cy="18.2" r="1.15" fill="currentColor" />
      <circle cx="4.8" cy="20.4" r="0.8" fill="currentColor" />
    </svg>
    <span class="working-indicator-icon" aria-hidden="true">›</span>
  </div>
</template>

<style scoped>
html.bp-compact .working-indicator {
  padding: 10px 8px;
  font-size: 0.76rem;
}

.working-indicator {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  color: var(--text-secondary);
  font-size: 0.78rem;
  animation: working-fade-in 0.25s ease-out;
}

.working-indicator--dock-bottom {
  margin-top: auto;
}

.working-indicator--above-queue {
  margin-bottom: -12px;
}

.working-indicator--clickable {
  cursor: pointer;
  border-radius: 8px;
  transition: background 0.15s ease;
}

.working-indicator--clickable:hover {
  background: color-mix(in srgb, var(--border-default) 20%, transparent);
}

.working-indicator-avatar {
  width: 24px;
  height: 24px;
  box-sizing: border-box;
  border-radius: 6px;
  object-fit: contain;
  flex-shrink: 0;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--border-strong) 30%, transparent);
  background: color-mix(in srgb, var(--surface-elevated) 84%, var(--border-default) 16%);
}

/* #626：文字里加进最新活动的说明后会变长 —— 限定单行、超出省略，不许换行 / 把条撑高；
   点与箭头固定不缩，缩的只有中间那段文字（与手机端 `.mx-working__text` 同口径）。 */
.working-indicator-text {
  color: var(--text-primary);
  font-weight: 500;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  background: linear-gradient(
    90deg,
    var(--text-secondary) 0%,
    var(--text-secondary) 30%,
    var(--text-primary) 50%,
    var(--text-secondary) 70%,
    var(--text-secondary) 100%
  );
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: working-text-shimmer 3.2s linear infinite;
}

.working-thinking-icon {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  color: var(--text-secondary);
  animation: working-thinking-pulse 1.8s ease-in-out infinite;
}

@keyframes working-thinking-pulse {
  0%, 100% {
    opacity: 0.72;
  }
  50% {
    opacity: 1;
  }
}

.working-indicator-icon {
  flex: 0 0 auto;
  margin-left: 6px;
  font-size: 1rem;
  line-height: 1;
  color: var(--text-secondary);
  opacity: 0.75;
  transition: opacity 0.15s ease, color 0.15s ease, transform 0.15s ease;
}

.working-indicator--clickable:hover .working-indicator-icon {
  opacity: 1;
  color: var(--text-primary);
  transform: translateX(2px);
}

.mx-working {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 10px 4px;
  padding: 7px 10px;
  border: 0;
  border-radius: 14px;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 0.78rem;
  text-align: left;
  cursor: pointer;
  animation: working-fade-in 0.18s ease-out;
}

.mx-working:active {
  opacity: 0.72;
}

/*
 * #590：亮色下这条「处理中」条会看不出边界（Operator 08:56 报、截图 #140）。
 *
 * 它本来就没有边框，靠 `--surface-panel` 与页面底色的明度差撑出轮廓：
 * - 深色：`#0d1b2a` 压 `--mx-page-bg: #070e18` ⇒ 实测边缘对比 1.12:1，看得出；
 * - 亮色：`--surface-panel` 是 `rgba(255,255,255,.88)`，压在**纯白** `--mx-page-bg: #ffffff` 上
 *   ⇒ 实测边缘与页底同为 rgb(255,255,255)、对比 **1.00:1**，轮廓彻底消失。
 *
 * 只给亮色补一圈 1px 边框（`--border-default`：#e0e0e0，与旁边待读条 / 手机端卡片同一档，
 * 实测边缘 1.32:1）—— **深色一个像素都不动**（深色本来就看得出，不借机改观感）。
 * 用 `:root[data-theme='light']` 前缀按主题分叉，与 `AgentActivityDialogShell` 里
 * 亮色覆盖的写法一致；不新增 token，也不动任何主题 token 的全局值。
 */
:root[data-theme='light'] .mx-working {
  border: 1px solid var(--border-default);
}

.mx-working__avatar {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border-radius: 7px;
  object-fit: cover;
}

.mx-working__text {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-primary);
  font-weight: 500;
  background: linear-gradient(
    90deg,
    var(--text-secondary) 0%,
    var(--text-secondary) 30%,
    var(--text-primary) 50%,
    var(--text-secondary) 70%,
    var(--text-secondary) 100%
  );
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: working-text-shimmer 3.2s linear infinite;
}

.mx-working__chevron {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--text-tertiary);
  font-size: 1rem;
  line-height: 1;
}

@keyframes working-text-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@keyframes working-fade-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (prefers-reduced-motion: reduce) {
  .working-indicator,
  .mx-working,
  .working-thinking-icon {
    animation: none;
  }
  .working-indicator-text,
  .mx-working__text {
    animation: none;
    background: none;
    -webkit-text-fill-color: currentColor;
  }
}
</style>
