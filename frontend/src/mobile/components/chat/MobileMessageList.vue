<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import ChatMessageItem from './ChatMessageItem.vue';
import ImageLightbox from '../../../components/chat/ImageLightbox.vue';
import { buildMessageRows, messageKey } from './messageRows';
import { resolveSenderAvatarName } from './senderAvatarName';
import { createResizeObserver, useResizeObserver } from '../../../composables/useResizeObserver';
import type { MessageInfo } from '../../../types';

/**
 * 手机端消息流（#501）。
 *
 * 三件事都在这里定，页面只管接线：
 * 1. **滚动**：首次进入 / 收到新消息时贴底；贴底之后内容异步长高（图片附件载入，见 #641）
 *    或**列表自身可视高度变化**（输入条长高、键盘/地址栏/旋屏，见 #774）都要重新贴回底部；上翻到顶自动向页面要更早的一页，
 *    并且**在插入更早消息后把可视位置钉住**（否则列表会“跳”到历史中间）。
 * 2. **空态**：只有「加载完成 + 无错误 + 0 条消息 + 没有被摘走的待读消息」才显示空态，
 *    加载中/加载失败都不显示（有消息的房间绝不会出现空态）。
 * 3. **分组**：连续同一个人发言只在首条显示名字头像（见 `messageRows.ts`）。
 */
const props = withDefaults(defineProps<{
  messages: MessageInfo[];
  hasMoreHistory?: boolean;
  loadingHistory?: boolean;
  loadingInitial?: boolean;
  loadError?: string;
  /**
   * #587：消息流之外还有被摘掉的待读消息（它们在待读浮层里显示）。
   *
   * 页面与 PC `MessageStream.streamMessages` 对齐后，待读消息不再进消息流 —— 于是
   * 「一屋子只有待读消息」时本组件收到的 `messages` 就是空数组。那只代表**流里没内容**，
   * 不代表房间是空的；为真时不显示「暂无消息」空态，否则浮层上方会同时出现空态。
   */
  hasHiddenPending?: boolean;
  /** #528：图片附件按 `(teamId, resourceId)` 拉内容；`null` 时只显示占位。 */
  teamId?: number | null;
  /**
   * #535：房间成员的「id → **内部名**（`agent.name`）」表。
   *
   * 头像按名字哈希取图（`avatar.ts`），PC 传内部名；手机端原先拿 `sender_display_name`
   * （展示名）取图 ⇒ 同一个人在两端头像不同。这里由页面把内部名传下来，列表层再交给气泡，
   * 保证「房间列表 / 消息流 / 成员卡」用的是同一套名字。
   */
  memberNames?: ReadonlyArray<{ id: number; name: string }>;
}>(), {
  hasMoreHistory: false,
  loadingHistory: false,
  loadingInitial: false,
  loadError: '',
  hasHiddenPending: false,
  teamId: null,
  memberNames: () => [],
});

const emit = defineEmits<{
  loadOlder: [];
  retryLoad: [];
  /** 点某条消息的发送者（头像/名字）→ 交给页面去开该 Agent 的活动卡片（#514）。 */
  openAgent: [agentId: number];
}>();

/**
 * #535：`sender_id → 内部名`。头像按名字哈希取图，只有内部名与 PC 一致：
 * PC 用 `agent.name`，手机端原先用 `sender_display_name`（展示名）⇒ 两端不同图。
 */
const memberNameById = computed(() => {
  const map = new Map<number, string>();
  for (const member of props.memberNames) {
    if (typeof member?.id === 'number' && member.name) {
      map.set(member.id, member.name);
    }
  }
  return map;
});

/** 与 PC `MessageStream.resolveSenderStableName` 同口径（含 `-1`/`-2` 与查不到时的兜底）。 */
function avatarNameFor(senderId: number): string {
  return resolveSenderAvatarName(senderId, memberNameById.value.get(senderId));
}

/**
 * #528：全屏预览层放在列表这一层持有 —— 每个气泡各持一份状态会让「滑动切换」
 * 变成只能在单条消息内部翻页；在这里持有，点任意一张图进入的都是同一层覆盖物。
 */
const previewImages = ref<Array<{ url: string; filename: string }>>([]);
const previewIndex = ref(0);
const previewOpen = computed(() => previewImages.value.length > 0);

function openImagePreview(index: number, images: Array<{ url: string; filename: string }>): void {
  previewImages.value = images;
  previewIndex.value = index;
}

function closeImagePreview(): void {
  previewImages.value = [];
  previewIndex.value = 0;
}

const { t } = useI18n();

const viewportRef = ref<HTMLElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);

const rows = computed(() => buildMessageRows(props.messages));
/**
 * #587：`hasHiddenPending` 也必须一起判 —— 待读消息被摘出消息流后，`messages` 为 0
 * 只说明「流里没内容」，房间里其实还有消息（在待读浮层里）。判据漏了这一条，
 * 只有待读消息的房间就会在浮层上方同时出现「暂无消息」。（真·空房间两者都为 0，空态照旧。）
 */
const isEmpty = computed(
  () => !props.loadingInitial
    && !props.loadError
    && props.messages.length === 0
    && !props.hasHiddenPending,
);

/**
 * 距底部多少像素内算「贴底」。
 * #610 起**不再**用来门控新消息的贴底（来新消息一律贴底）；现在给页面判断
 * 「处理中标记出现/消失时要不要跟着贴底」用（#539，见 `MobileChatPage` 的 watch）。
 */
const NEAR_BOTTOM_PX = 96;
/** 距顶部多少像素内触发「加载更早」。 */
const NEAR_TOP_PX = 64;

function viewport(): HTMLElement | null {
  return viewportRef.value;
}

function distanceToBottom(): number {
  const element = viewport();
  if (!element) {
    return 0;
  }
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

function isNearBottom(): boolean {
  return distanceToBottom() <= NEAR_BOTTOM_PX;
}

async function scrollToBottom(smooth = false): Promise<void> {
  await nextTick();
  const element = viewport();
  if (!element) {
    return;
  }
  element.scrollTo({ top: element.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function onScroll(): void {
  const element = viewport();
  if (!element) {
    return;
  }
  if (element.scrollTop > NEAR_TOP_PX) {
    return;
  }
  if (!props.hasMoreHistory || props.loadingHistory) {
    return;
  }
  emit('loadOlder');
}

let previousFirstKey: string | null = null;
let previousCount = 0;
/**
 * 上一次观察到的 `scrollHeight`（内容观察器的「长高」基线，见文件末尾 #641 的观察器）。
 * 除了观察器自己每次更新，**prepend 保位之后也必须同步**（见下面 watch 的 prepend 分支、#759）。
 */
let lastScrollHeight: number | null = null;

/**
 * 数据变化时决定「要不要跟着滚」：
 * - 首条变了且条数变多 ⇒ 上面插入了历史，**保住当前可视位置**（scrollHeight 差补进 scrollTop）；
 * - 否则条数变多 ⇒ 末尾来了新消息，**一律贴底**（#610：用户正在翻历史也一样，与 PC `MessageStream` 同口径）。
 * 用 `flush: 'pre'`：回调跑在 DOM 更新之前，`scrollHeight` 还是旧值，才能算出插入了多少高度。
 */
watch(
  () => props.messages,
  async (next) => {
    const element = viewport();
    const nextFirstKey = next.length > 0 ? messageKey(next[0]) : null;
    const grew = next.length > previousCount;
    const prepended = grew && previousFirstKey !== null && nextFirstKey !== previousFirstKey;
    const beforeHeight = element?.scrollHeight ?? 0;
    const beforeTop = element?.scrollTop ?? 0;

    previousFirstKey = nextFirstKey;
    previousCount = next.length;

    if (!element || !grew) {
      return;
    }
    if (prepended) {
      await nextTick();
      element.scrollTop = element.scrollHeight - beforeHeight + beforeTop;
      // #759：同步内容观察器的基线 —— 这次长高是「头部插入历史」，不是「底部内容长高」。
      // 不同步的话，观察器会拿 grew=整页高度去减「保位之后的距底」（读者已在历史里，距底很大），
      // 相减为负 ⇒ 被误判成「贴底的人遇到长高」而 scrollToBottom，直接把读者甩到底部。
      lastScrollHeight = element.scrollHeight;
      return;
    }
    await scrollToBottom();
  },
  { flush: 'pre' },
);

/**
 * #774：列表**自身可视高度**变了（输入条多行自动长高、图片预览条出现、处理中/待读/失败条出现、
 * 软键盘/地址栏/旋屏改可视区）时，**原本贴底**的读者要继续贴底。
 *
 * 为什么缺这一步：滚动容器变矮时 `scrollTop` 不动 —— 原本距底 0 的人，可视高度少 82px
 * （真页面实测：393×852 输入 6 行文字，输入条 48 → 130、列表 739 → 653）就变成距底 82px，
 * 最后一条被裁掉；容器再变高时也不会回落。PC 侧同一件事由 `useResizeObserver(streamRef)`
 * 覆盖（`2777ffb1`），手机端此前只在软键盘回调里滚过一次，其余高度变化都没人管。
 *
 * 判据与 #641 同一条（「变化**之前**是否贴底」），只是把高度差换成**视口**高度差：
 * 容器变高变矮那一刻 `scrollTop` 没动，所以「变化前距底」
 * = 现在距底 −（上次可视高度 − 现在可视高度）= `scrollHeight − scrollTop − previous`。
 * 正在翻历史的人（变化前距底 > `NEAR_BOTTOM_PX`）一律不动 —— 不抢阅读位置（与 #539/#641 同取舍）。
 *
 * 观察器启动后的第一次通知只记基线（浏览器报的是当前尺寸，不是变化量）。
 */
let lastClientHeight: number | null = null;
// 命令式工厂 + `onMounted` 观察（与 PC `MessageStream.pendingDockObserver` 同一写法）：
// 滚动容器是模板根节点、生命周期内不变，不需要 `useResizeObserver` 的 ref 跟随。
const viewportResizeObserver = createResizeObserver(() => {
  const element = viewport();
  if (!element) {
    return;
  }
  const clientHeight = element.clientHeight;
  const previous = lastClientHeight;
  lastClientHeight = clientHeight;
  if (previous === null || clientHeight === previous) {
    return;
  }
  if (element.scrollHeight - element.scrollTop - previous > NEAR_BOTTOM_PX) {
    return;
  }
  void scrollToBottom();
});

onMounted(() => {
  previousFirstKey = props.messages.length > 0 ? messageKey(props.messages[0]) : null;
  previousCount = props.messages.length;
  viewportResizeObserver.observe(viewportRef.value);
  void scrollToBottom();
});

onBeforeUnmount(() => {
  viewportResizeObserver.disconnect();
});

/**
 * #641：内容**异步长高**（图片附件从占位换成真图）之后，原本贴底的人要重新贴回底部。
 *
 * 为什么需要这一步：`scrollToBottom()` 只在三个时机调用（挂载 / 消息条数变化 / 装载完成），
 * 都早于「图片载入」这个异步过程。实测（393×852 视口、房间 38 末页的图片附件）：最后一次贴底时
 * 图片还是占位，真图就位后内容长高数百 px（受控实验 343px、真实返回路径 780px）。
 * Chrome 有 scroll anchoring，会自动把这段位移补进 scrollTop（本次实测仍残留 187–191px）；
 * **iOS Safari 没有**（把 `.mx-stream` 设成 `overflow-anchor: none` 可等价复现）——
 * scrollTop 原地不动，列表就停在底部之上。
 *
 * 判据与列表自身的跟手口径一致（`NEAR_BOTTOM_PX`）：只跟随**长高之前**就贴底的人 ——
 * 「长高之前距底」= 现在距底 − 新增长度（长高那一刻 scrollTop 没动，新增的高度全在距底里）。
 * 正在往上翻历史的人一律不滚（与 #539 同一条取舍：不抢阅读位置）。
 *
 * #759：这条等式只对「新增内容接在末尾」成立；**头部插入更早历史（prepend）**的长高
 * 不走这里 —— `watch` 在那条路径上已经把 `scrollTop` 补过、并同步 `lastScrollHeight`
 * 作基线（与 PC `MessageStream.pendingPrependAnchor` 的豁免同义），因此不会把读者甩到底部。
 *
 * 观察器启动后的第一次通知只记基线（浏览器报的是当前尺寸，不是长高），免得挂载时白滚一次。
 */
useResizeObserver(contentRef, () => {
  const element = viewport();
  if (!element) {
    return;
  }
  const height = element.scrollHeight;
  const previous = lastScrollHeight;
  lastScrollHeight = height;
  // 观察器启动后的第一次通知只记基线：浏览器报的是「当前尺寸」，不是长高。
  if (previous === null) {
    return;
  }
  const grew = height - previous;
  if (grew <= 0) {
    return;
  }
  if (distanceToBottom() - grew > NEAR_BOTTOM_PX) {
    return;
  }
  void scrollToBottom();
});

defineExpose({ scrollToBottom, isNearBottom });
</script>

<template>
  <div ref="viewportRef" class="mx-stream" role="log" aria-live="polite" @scroll.passive="onScroll">
    <div ref="contentRef" class="mx-stream__content">
      <p v-if="loadingHistory" class="mx-stream__hint">{{ t('chat.loadingOlderMessages') }}</p>

      <p v-if="loadingInitial" class="mx-stream__hint">{{ t('chat.loadingMessages') }}</p>

      <div v-else-if="loadError" class="mx-stream__error">
        <p class="mx-stream__hint mx-hint--error">{{ loadError }}</p>
        <button type="button" class="mx-stream__retry" @click="emit('retryLoad')">
          {{ t('common.refresh') }}
        </button>
      </div>

      <p v-else-if="isEmpty" class="mx-stream__empty">{{ t('message.noMessage') }}</p>

      <ChatMessageItem
        v-for="row in rows"
        :key="row.key"
        :message="row.message"
        :show-sender="row.showSender"
        :show-avatar="row.showAvatar"
        :team-id="props.teamId"
        :avatar-name="avatarNameFor(row.message.sender_id)"
        @open-agent="emit('openAgent', $event)"
        @open-image="openImagePreview"
      />
    </div>

    <ImageLightbox
      v-if="previewOpen"
      :images="previewImages"
      :start-index="previewIndex"
      @close="closeImagePreview"
    />
  </div>
</template>

<style scoped>
.mx-stream {
  flex: 1 1 auto;
  min-height: 0;
  padding: 12px 14px;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  -webkit-overflow-scrolling: touch;
}

.mx-stream__content {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  min-height: 100%;
}

.mx-stream__hint {
  margin: 6px 0 10px;
  color: var(--text-tertiary);
  font-size: 0.74rem;
  text-align: center;
}

.mx-stream__hint--muted {
  margin-top: 0;
  opacity: 0.7;
}

.mx-stream__empty {
  margin: auto;
  padding: 40px 0;
  color: var(--text-tertiary);
  font-size: 0.86rem;
  text-align: center;
}

.mx-stream__error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  margin: 24px 0;
}

.mx-stream__retry {
  padding: 7px 18px;
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: var(--surface-panel);
  color: var(--text-secondary);
  font-size: 0.8rem;
  -webkit-tap-highlight-color: transparent;
}

.mx-stream__retry:active {
  background: var(--surface-panel-muted);
}
</style>
