<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, type StyleValue } from 'vue';
import { useI18n } from 'vue-i18n';
import { currentViewportSize, isDropInsideRect, resolveTauriDropScale } from '../../utils/dropHitTest';
import { buildDropText, extractBrowserDroppedFilePaths, insertDroppedText } from '../../utils/dropText';
import { dropHintKindFromItems, dropHintKindFromPaths, type DropHintKind } from '../../utils/dropHintKind';
import { isTauri } from '../../utils/platform';
import type { PendingImageItem } from '../../composables/useChatImageAttachments';
import { handleClipboardImagePaste, isImagePath, pickImageFiles, readTauriClipboardImage, readTauriDroppedImages } from '../../utils/imageInput';
import ChatImagePreviewStrip from './ChatImagePreviewStrip.vue';

/**
 * 聊天输入区（含可拖拽分隔条）：从 `ChatPanel.vue` 抽出（P4）。
 *
 * 高度计算与拖拽逻辑仍在 `useChatComposerResize`（父组件调用后把 `composerStyle` 与
 * `dragging` 传下来），本组件只负责结构与交互事件，保持模板层级与 class 名不变。
 *
 * 拖入文件：两端都走我们自己的实现，不依赖内核默认行为——
 * - 浏览器：`drop` 事件里取 `DataTransfer.files[i].name`（**只有文件名，拿不到绝对路径，
 *   这是浏览器安全限制**），`preventDefault()` 阻止默认行为（否则整页会跳去打开文件）；
 * - 桌面（Tauri）：Tauri 默认 `dragDropEnabled: true` 会拦下 webview 的原生 drop
 *   （`tauri-runtime-wry` 的 drag_drop handler 恒返回 `true` ⇒ wry 不再回调 OS 默认行为），
 *   因此改为订阅 `getCurrentWebview().onDragDropEvent`，从 `payload.paths` 取**绝对路径**。
 *   同期监听 DOM `drop` 只为兜底 `preventDefault`，不做插入，避免双插。
 *
 * 落点判定：`onDragDropEvent` 是 webview 级事件，不带「命中哪个 DOM」，所以必须自己判——
 * 用 `payload.position`（物理像素）与输入区 `getBoundingClientRect()`（CSS 像素）按
 * `devicePixelRatio` 换算后比较，**未命中就什么都不做**；position / rect / DPR 任一不可用一律
 * 视为未命中（fail-closed：宁可漏插，不可乱插）。浏览器侧 DOM `drop` 天然只在本输入框上触发。
 *
 * 两端热区统一为视觉高亮框 `.composer-editor` 整块（DOM 监听也挂同一元素）；Tauri
 * `enter/over/leave` 驱动高亮与提示层，`drop` 时按类型分流；提示文案分图片/文件两套；
 * 有打开的弹窗盖在输入框上方时判未命中（不穿透）。
 */
const { t } = useI18n();

const props = withDefaults(defineProps<{
  draft: string;
  dragging: boolean;
  composerStyle: StyleValue;
  notice: string;
  /** 待发送图片（状态由 `useChatImageAttachments` 持有，本组件只渲染）。 */
  attachments?: PendingImageItem[];
  /** 是否允许发送（有文字或有图片、且不在上传中）。缺省退化为「有文字才可发」。 */
  canSend?: boolean;
  /** 图片相关的即时提示（被拒原因 / 桌面端拖拽不支持等），空串不显示。 */
  imageNotice?: string;
  /**
   * 输入框聚焦且草稿为空时，按 ↑ 触发撤回。
   * 仅控制房开启；其它房间保持浏览器原生行为（光标上移）。
   */
  canRecallOnUp?: boolean;
}>(), {
  // 三元显式给 `undefined`：Boolean 类型 prop 缺席时 Vue 会自动转成 `false`，
  // 那样「未传 ⇒ 退化为有文字才可发」这条存量行为就永远走不到了。
  attachments: undefined,
  canSend: undefined,
  imageNotice: undefined,
  canRecallOnUp: false,
});

const emit = defineEmits<{
  updateDraft: [value: string];
  submit: [];
  resizeStart: [event: PointerEvent];
  composingChange: [value: boolean];
  /** 粘贴 / 选图 / 拖拽得到的图片文件（校验与去重由共享 composable 负责）。 */
  addImages: [files: File[]];
  removeImage: [localId: string];
  retryImage: [localId: string];
  /** 桌面端拖入图片时拿不到文件内容（只能拿到路径），提示改用粘贴/选图。 */
  imageDropUnsupported: [];
  /** 空草稿下按 ↑ 请求撤回「最新一条可撤回的待读消息」。 */
  recallKey: [];
}>();

const textareaRef = ref<HTMLTextAreaElement | null>(null);
const editorRef = ref<HTMLElement | null>(null);
let stopDragDropListener: (() => void) | null = null;

/**
 * 盖在输入框上方、会挡住拖放落点的「弹窗/遮罩」选择器。
 * - `.ui-modal__overlay`：通用 ModalDialog；
 * - `.agent-detail-overlay`：Agent 活动弹窗（AgentActivityDialogShell，Teleport 到 body）；
 * - `[role="dialog"]`：大图预览、头像选择等其它打开的对话框。
 */
const DIALOG_OVERLAY_SELECTOR = '[role="dialog"], .ui-modal__overlay, .agent-detail-overlay';

/**
 * 落点（CSS 像素）是否被一个打开的弹窗/遮罩盖住。
 *
 * 判据：存在匹配选择器、尺寸为正、矩形包含落点、且**不包含本输入框**的元素。
 * （本输入框若就在弹窗内部 —— 例如弹窗里的聊天框 —— 弹窗不是「盖住它」的遮挡，不能误判。）
 * 为什么按矩形而不按 `elementFromPoint`：无排版环境（单测）里它不可用，且矩形判定足够确定。
 */
function isBlockedByDialogOverlay(cssX: number, cssY: number): boolean {
  if (typeof document === 'undefined' || !Number.isFinite(cssX) || !Number.isFinite(cssY)) {
    return false;
  }
  let overlays: HTMLElement[];
  try {
    overlays = Array.from(document.querySelectorAll<HTMLElement>(DIALOG_OVERLAY_SELECTOR));
  } catch {
    return false;
  }
  const editor = editorRef.value;
  for (const overlay of overlays) {
    if (editor && overlay.contains(editor)) {
      continue;
    }
    const rect = overlay.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    const right = rect.left + rect.width;
    const bottom = rect.top + rect.height;
    if (cssX >= rect.left && cssX <= right && cssY >= rect.top && cssY <= bottom) {
      return true;
    }
  }
  return false;
}

/**
 * 桌面端拖放落点是否命中输入区（物理像素 ÷ DPR 后与 CSS 像素矩形比较，fail-closed）。
 *
 * 命中热区 = 视觉高亮框 `.composer-editor` 整块（含图片预览条、底部提示/发送行）——
 * 看到哪里高亮就能在哪里松手；DOM 侧 `@dragenter/@dragover/@dragleave/@drop` 也挂在同一元素上，
 * 两端热区同源。弹窗盖在输入框上方时判未命中（不穿透到底部聊天框）。
 * 坐标还带视口量纲校验（`currentViewportSize`），超出「窗口逻辑尺寸 × DPR」的物理坐标判未命中。
 */
function isDropInsideComposer(position: { x: number; y: number } | null | undefined): boolean {
  const editor = editorRef.value ?? textareaRef.value;
  if (!editor || !position) {
    return false;
  }
  const scale = resolveTauriDropScale(window.devicePixelRatio);
  if (!scale || !isDropInsideRect(position, editor.getBoundingClientRect(), scale, currentViewportSize())) {
    return false;
  }
  if (isBlockedByDialogOverlay(position.x / scale, position.y / scale)) {
    return false;
  }
  return true;
}

/** 在聊天框光标处插入拖入项；桌面端传绝对路径，浏览器端传文件名。 */
function insertDroppedItems(items: readonly string[]): void {
  const element = textareaRef.value;
  const block = buildDropText(items);
  if (!element || block.length === 0) {
    return;
  }

  const { value, caret } = insertDroppedText(
    element.value,
    element.selectionStart ?? element.value.length,
    element.selectionEnd ?? element.value.length,
    block,
    // 双插保护：桌面端若 webview 原生也已插入同一路径，这里不再重复插入。
    { skipIfAlreadyBeforeCaret: true },
  );
  if (value === element.value) {
    return;
  }
  emit('updateDraft', value);
  void nextTick(() => {
    element.focus();
    element.setSelectionRange(caret, caret);
  });
}

let pasteEventSeen = false;
let pasteFallbackTimer: number | null = null;

/**
 * 粘贴图片。**只在剪贴板没有纯文本时** `preventDefault`——
 * 设计要求「文本 + 图片同时存在时，文本照常插入光标处、图片进预览条」，
 * 所以有文本时放行默认粘贴，只旁路取走图片文件。
 */
function handlePaste(event: ClipboardEvent): void {
  pasteEventSeen = true;
  if (pasteFallbackTimer !== null) {
    window.clearTimeout(pasteFallbackTimer);
    pasteFallbackTimer = null;
  }
  handleClipboardImagePaste(event, (files) => emit('addImages', files));
}

function handleTextareaKeydown(event: KeyboardEvent): void {
  if (!isTauri()) {
    return;
  }
  const isPasteShortcut = (event.metaKey || event.ctrlKey)
    && !event.altKey
    && !event.shiftKey
    && event.key.toLowerCase() === 'v';
  if (!isPasteShortcut) {
    return;
  }
  pasteEventSeen = false;
  if (pasteFallbackTimer !== null) {
    window.clearTimeout(pasteFallbackTimer);
  }
  pasteFallbackTimer = window.setTimeout(() => {
    pasteFallbackTimer = null;
    if (pasteEventSeen) {
      return;
    }
    void readTauriClipboardImage().then((file) => {
      if (file) {
        emit('addImages', [file]);
      }
    });
  }, 60);
}

const fileInputRef = ref<HTMLInputElement | null>(null);

function openImagePicker(): void {
  fileInputRef.value?.click();
}

function handleFileInputChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (files.length > 0) {
    emit('addImages', files);
  }
  // 允许连续选同一张图（不清空 value 时第二次 change 不触发）。
  input.value = '';
}

function handleDrop(event: DragEvent): void {
  if (!dragCarriesFiles(event)) {
    return;
  }
  event.preventDefault();
  dropHintKind.value = null;

  if (isTauri()) {
    // 桌面端插入交给 onDragDropEvent（DOM 层拿不到真实文件路径），这里只阻止默认行为。
    // 保留这个早退而不是「两条通道都插」：`dragDropEnabled = true`（默认）时 wry 的 drag_drop
    // handler 会吞掉 drop、DOM `drop` 根本不派发；`= false` 时 handler 不安装、事件通道也不发
    // 事件——两条通道按源码是互斥的（我们**没有**真机拖拽能力实测这一点），所以早退不会漏插。
    // 若将来要把 `dragDropEnabled` 设成 false，必须同时删掉这段早退并各自补真机验证。
    return;
  }

  const dropped = Array.from(event.dataTransfer?.files ?? []);
  const images = pickImageFiles(dropped);
  if (images.length > 0) {
    // 图片进待发列表，不再把文件名当文本插进草稿。
    emit('addImages', images);
  }
  const rest = dropped.filter((file) => !images.includes(file));
  if (rest.length > 0) {
    // 优先完整路径（File.path / text/uri-list 的 file:// URI / webkitRelativePath），
    // 拿不到才回退文件名（纯浏览器从文件管理器拖入只有文件名，这是安全限制）。
    insertDroppedItems(extractBrowserDroppedFilePaths(event.dataTransfer, rest));
  }
}

function dragCarriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

/**
 * 拖拽悬停高亮 + 提示文案类型。
 * - `'image'` → `chat.imageDropHint`（松手添加图片）
 * - `'file'`  → `chat.fileDropHint`（松手插入文件路径）
 * - `null`    → 未悬停 / 已离开 / 已松手，不显示提示层
 */
const dropHintKind = ref<DropHintKind>(null);
const dropActive = computed(() => dropHintKind.value !== null);

function handleDragOver(event: DragEvent): void {
  // 不让浏览器接管拖放，否则 drop 不会触发、松手还会跳去打开文件。
  if (dragCarriesFiles(event)) {
    event.preventDefault();
    // 部分浏览器（如 Safari 或拖入目录时）dragover 阶段可能不填充 dataTransfer.items，
    // 只要 types 含 'Files' 就兜底显示文件提示，避免无任何悬停反馈。
    dropHintKind.value = dropHintKindFromItems(event.dataTransfer?.items) ?? 'file';
  }
}

function handleDragLeave(event?: DragEvent): void {
  // 在 editor 的子元素之间移动也会触发 dragleave（relatedTarget 仍在 editor 内）⇒ 不清空高亮。
  const editor = editorRef.value;
  const related = (event?.relatedTarget ?? null) as Node | null;
  if (editor && related && editor.contains(related)) {
    return;
  }
  dropHintKind.value = null;
}

/** 桌面端当前拖入项的类型（`enter` 时从 `payload.paths` 记录；`over` 只带坐标，沿用这份）。 */
let tauriDragKind: DropHintKind = null;

/** Tauri `onDragDropEvent` 全生命周期（enter / over / leave 同步驱动高亮与提示层）。 */
function handleTauriDragDropEvent(event: {
  payload?: { type?: string; paths?: string[]; position?: { x: number; y: number } };
}): void {
  const payload = event?.payload;
  if (!payload || typeof payload.type !== 'string') {
    return;
  }

  if (payload.type === 'leave') {
    dropHintKind.value = null;
    tauriDragKind = null;
    return;
  }

  const inside = isDropInsideComposer(payload.position);

  if (payload.type === 'enter') {
    tauriDragKind = dropHintKindFromPaths(payload.paths ?? []);
    dropHintKind.value = inside ? tauriDragKind : null;
    return;
  }

  if (payload.type === 'over') {
    dropHintKind.value = inside ? tauriDragKind : null;
    return;
  }

  if (payload.type !== 'drop') {
    return;
  }

  dropHintKind.value = null;
  tauriDragKind = null;

  // webview 级事件无落点信息，必须自己判：拖到侧边栏/设置页时不能插进聊天草稿。
  if (!inside) {
    return;
  }

  const paths = payload.paths ?? [];
  const imagePaths = paths.filter((path) => isImagePath(path));
  const restPaths = paths.filter((path) => !isImagePath(path));
  if (imagePaths.length > 0) {
    void readTauriDroppedImages(imagePaths).then((files) => {
      if (files.length > 0) {
        emit('addImages', files);
      } else {
        emit('imageDropUnsupported');
      }
    });
  }
  insertDroppedItems(restPaths);
}

onMounted(async () => {
  if (!isTauri()) {
    return;
  }
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview');
    // 依赖：`tauri.conf.json` 的 window `dragDropEnabled` 必须保持默认 true。
    // 显式设成 false 后 Tauri 不再安装 drag_drop handler、事件通道不再发事件，
    // 而 DOM `drop` 在 Tauri 形态下又被 `handleDrop` 早退挡掉 ⇒ 拖入会**静默失效**。
    stopDragDropListener = await getCurrentWebview().onDragDropEvent((event) => {
      handleTauriDragDropEvent(event as Parameters<typeof handleTauriDragDropEvent>[0]);
    });
  } catch (error) {
    console.warn('onDragDropEvent failed:', error);
  }
});

onBeforeUnmount(() => {
  if (pasteFallbackTimer !== null) {
    window.clearTimeout(pasteFallbackTimer);
    pasteFallbackTimer = null;
  }
  stopDragDropListener?.();
  stopDragDropListener = null;
});

function handleInput(event: Event): void {
  emit('updateDraft', (event.target as HTMLTextAreaElement).value);
}

const submitDisabled = computed(() => (
  props.canSend === undefined ? !props.draft.trim() : !props.canSend
));

function handleSubmit(): void {
  emit('submit');
  // 点击「发送」按钮后按钮会因草稿清空被禁用，焦点可能落到 body；主动恢复焦点便于立刻按 ↑ 撤回。
  void nextTick(() => {
    textareaRef.value?.focus();
  });
}

function handleEnterKey(e: KeyboardEvent): void {
  // 输入法组合态下的回车用于选词，不能当发送；keyCode 229 是 Safari/旧 WebKit 的组合态标记。
  if (e.isComposing || e.keyCode === 229) {
    return;
  }
  e.preventDefault();
  handleSubmit();
}

/**
 * ↑ 键触发撤回。
 *
 * 只在「本房间可撤回 + 草稿全空 + 没挂待发图片」时接管按键——草稿非空时 ↑ 仍是普通的光标
 * / 多行上移（不抢编辑器默认行为），空草稿下也没别的可失去，才不会误伤用户。
 * 是否真有可撤回的条目由上层（MessageStream）判定，那里没有就不拦默认行为。
 */
function handleArrowUpKey(e: KeyboardEvent): void {
  if (!props.canRecallOnUp) {
    return;
  }
  if (e.isComposing || e.keyCode === 229) {
    return;
  }
  if (props.draft.trim() !== '') {
    return;
  }
  if ((props.attachments?.length ?? 0) > 0) {
    return;
  }
  e.preventDefault();
  emit('recallKey');
}
</script>

<template>
  <form
    v-if="!notice"
    class="composer active"
    :style="composerStyle"
    @submit.prevent="handleSubmit"
  >
    <button
      type="button"
      class="composer-drag-zone"
      :class="{ dragging }"
      aria-label="调整消息区和输入框高度"
      @pointerdown="emit('resizeStart', $event)"
    >
      <span class="composer-drag-zone__grip"></span>
    </button>
    <div
      ref="editorRef"
      class="composer-editor"
      :class="{ 'is-drop-active': dropActive }"
      @dragenter="handleDragOver"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
    >
      <div v-if="dropHintKind" class="composer-drop-hint">
        {{ dropHintKind === 'image' ? t('chat.imageDropHint') : t('chat.fileDropHint') }}
      </div>
      <ChatImagePreviewStrip
        :items="props.attachments ?? []"
        @remove="emit('removeImage', $event)"
        @retry="emit('retryImage', $event)"
      />
      <textarea
        ref="textareaRef"
        :value="draft"
        :placeholder="t('chat.inputPlaceholder')"
        rows="2"
        @input="handleInput"
        @paste="handlePaste"
        @keydown="handleTextareaKeydown"
        @compositionstart="emit('composingChange', true)"
        @compositionend="emit('composingChange', false)"
        @keydown.enter.exact="handleEnterKey"
        @keydown.up.exact="handleArrowUpKey"
      ></textarea>
      <div class="composer-foot">
        <button
          type="button"
          class="composer-image-picker"
          :title="t('chat.imagePick')"
          :aria-label="t('chat.imagePick')"
          @click="openImagePicker"
        >
          {{ t('chat.imagePick') }}
        </button>
        <span>{{ t('chat.sendHint') }}</span>
        <span v-if="props.imageNotice" class="composer-image-notice">{{ props.imageNotice }}</span>
        <input
          ref="fileInputRef"
          class="composer-image-input"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          @change="handleFileInputChange"
        />
        <button type="submit" class="composer-submit" :disabled="submitDisabled">{{ t('chat.send') }}</button>
      </div>
    </div>
  </form>

  <div v-else class="composer-hint">{{ notice }}</div>
</template>

<style scoped>
.composer-drag-zone {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  height: var(--composer-drag-zone-height, 8px);
  padding: 0;
  border: none;
  background: transparent;
  cursor: row-resize;
  touch-action: none;
}

.composer-drag-zone__grip {
  width: 100%;
  height: 1px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--border-default) 72%, transparent);
  transition:
    background 0.18s ease,
    transform 0.18s ease;
}

.composer-drag-zone:hover .composer-drag-zone__grip,
.composer-drag-zone.dragging .composer-drag-zone__grip {
  background: color-mix(in srgb, var(--interactive-focus-border) 48%, var(--border-default) 52%);
}

.composer-drag-zone.dragging .composer-drag-zone__grip {
  transform: scaleY(1.4);
}

.composer {
  box-sizing: border-box;
  background: transparent;
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.composer-editor {
  background: var(--surface-input);
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  border: 1px solid color-mix(in srgb, var(--border-subtle) 78%, var(--border-default) 22%);
  border-radius: 8px;
  overflow: hidden;
  transition:
    border-color 160ms ease,
    box-shadow 160ms ease;
}

.composer-editor:focus-within {
  border-color: var(--input-focus-border);
  box-shadow: 0 0 0 2px var(--input-focus-ring);
}

.composer textarea {
  width: 100%;
  resize: none;
  flex: 1 1 auto;
  min-height: 40px;
  border: none;
  border-radius: 0;
  padding: 12px;
  color: var(--text-primary);
  background: transparent;
  outline: none;
  font-size: 0.8rem;
  line-height: 1.3;
  display: block;
}

.composer textarea::placeholder {
  color: var(--text-secondary);
}

.composer textarea:focus {
  box-shadow: none;
}

.composer textarea:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.composer-foot {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  margin-top: 0;
  /* 右侧只给发送按钮留位（图片按钮已移到左下角） */
  padding: 10px 56px 10px 10px;
  font-size: 0.74rem;
  background: transparent;
}

/* 提示文字靠右（贴着发送按钮），图片按钮留在左下角 */
.composer-foot span:not(.composer-image-notice) {
  margin-left: auto;
}

.composer-foot span {
  display: block;
  color: var(--text-secondary);
  line-height: 1;
}

.composer-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 5px;
  font-size: 0.74rem;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.composer-toggle input {
  display: none;
}

.composer-toggle.active {
  color: #f59e0b;
}

.composer-hint {
  background: transparent;
  border-top: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
  text-align: center;
  padding: 3px 8px;
  font-size: 0.74rem;
}

.composer-submit {
  position: absolute;
  right: 9px;
  bottom: 9px;
  border: 0;
  border-radius: 6px;
  padding: 5px 10px;
  background: var(--interactive-selected);
  color: var(--text-primary);
  font-weight: 700;
  cursor: pointer;
  font-size: 0.74rem;
}

.composer-editor.is-drop-active {
  border-color: var(--input-focus-border);
  box-shadow: 0 0 0 2px var(--input-focus-ring);
}

.composer-drop-hint {
  padding: 6px 12px;
  font-size: 0.72rem;
  color: var(--text-secondary);
  border-bottom: 1px dashed var(--border-subtle);
}

/* 与 Agent 督导输入区的「选择图片」文本按钮同形 */
.composer-image-picker {
  flex-shrink: 0;
  padding: 1px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.72rem;
  font-family: inherit;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}

.composer-image-picker:hover:not(:disabled) {
  color: var(--text-primary);
  border-color: var(--accent);
}

.composer-image-notice {
  display: block;
  margin-top: 4px;
  color: #f59e0b;
  line-height: 1.3;
}

.composer-submit:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}

html.bp-layout-narrow .chat-head,
html.bp-layout-narrow .composer-foot {
  flex-direction: column;
  align-items: flex-start;
}

html.bp-compact .composer {
  --composer-drag-zone-height: 10px;
}

html.bp-compact .composer textarea {
  min-height: 40px;
  padding: 12px 12px 10px;
  font-size: 0.86rem;
  line-height: 1.45;
}

html.bp-compact .composer-foot {
  min-height: 58px;
  padding: 10px 76px 11px 12px;
}

html.bp-compact .composer-foot span {
  line-height: 1.35;
}

html.bp-compact .composer-submit {
  right: 10px;
  bottom: 10px;
  min-width: 56px;
  min-height: 36px;
  font-size: 0.76rem;
}

html.bp-compact .composer-hint {
  padding: 8px 10px calc(8px + env(safe-area-inset-bottom, 0px));
  line-height: 1.4;
}

html.bp-console-short .composer {
  --composer-drag-zone-height: 4px;
}

html.bp-console-short .composer-editor {
  border-radius: 8px;
}

html.bp-console-short .composer textarea {
  min-height: 32px;
  padding: 8px 8px 6px;
  font-size: 0.76rem;
  line-height: 1.3;
}

html.bp-console-short .composer-foot {
  min-height: 34px;
  padding: 6px 54px 6px 8px;
  font-size: 0.64rem;
}

html.bp-console-short .composer-foot span {
  line-height: 1.2;
}

html.bp-console-short .composer-submit {
  right: 6px;
  bottom: 5px;
  min-width: 44px;
  min-height: 24px;
  font-size: 0.66rem;
}

html.bp-console-short .composer-hint {
  padding: 4px 6px;
  font-size: 0.66rem;
}
</style>
