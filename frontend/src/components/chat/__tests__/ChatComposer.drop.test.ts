import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #339：聊天框拖入文件的两种运行形态。
 *
 * - 浏览器形态：只拿得到 `DataTransfer.files[i].name`（**拿不到绝对路径**），必须
 *   `preventDefault()` 阻止整页跳去打开文件。
 * - 桌面（Tauri）形态：DOM 层没有真实文件路径，插入交给 `onDragDropEvent` 的 `payload.paths`；
 *   同期 DOM `drop` 只兜底 `preventDefault`，**不得插入**（否则会与事件通道双插）。
 *
 * - 落点判定（#340）：桌面端是 webview 级事件，必须自己用 `payload.position`（物理像素）
 *   与输入框 rect（CSS 像素）按 DPR 比较；未命中 / 拿不到 position ⇒ 什么都不做（fail-closed）。
 *
 * 这里用 `vi.mock` 替掉 `@tauri-apps/api/webview`，并把注册到的 handler 抓出来手摇，
 * 因此断言的是「我们自己的接线」，不依赖真实 WKWebView。
 */
type DragDropPayload = {
  type: string;
  paths?: string[];
  position?: { x: number; y: number };
};
type DropPayloadHandler = (event: { payload: DragDropPayload }) => void;

const { dragDropHandlers, unlistenMock, invokeMock } = vi.hoisted(() => ({
  dragDropHandlers: [] as Array<DropPayloadHandler>,
  unlistenMock: vi.fn(),
  invokeMock: vi.fn(async () => null as unknown),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: DropPayloadHandler) => {
      dragDropHandlers.push(handler);
      return Promise.resolve(unlistenMock);
    },
  }),
}));

import ChatComposer from '../ChatComposer.vue';

function mountComposer(draft = '') {
  const i18n = createI18n({
    legacy: false,
    locale: 'zh',
    missingWarn: false,
    fallbackWarn: false,
    messages: {
      zh: {
        chat: {
          inputPlaceholder: '输入消息',
          sendHint: 'Enter 发送',
          send: '发送',
          imageDropHint: '松手添加图片',
          fileDropHint: '松手插入文件路径',
        },
      },
    },
  });

  return mount(ChatComposer, {
    props: { draft, dragging: false, composerStyle: {}, notice: '' },
    global: { plugins: [i18n] },
  });
}

type FakeDragItem = { kind: string; type: string };

function makeDragEvent(
  type: string,
  files: Array<{ name: string }> = [],
  items?: FakeDragItem[],
): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  const hasFiles = files.length > 0 || (items ?? []).some((item) => item.kind === 'file');
  const dataTransfer: Record<string, unknown> = {
    files,
    types: hasFiles ? ['Files'] : ['text/plain'],
  };
  if (items !== undefined) {
    dataTransfer.items = items;
  }
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  return event;
}

function lastDraft(wrapper: ReturnType<typeof mountComposer>): string | undefined {
  const emitted = wrapper.emitted('updateDraft') ?? [];
  return emitted.length > 0 ? (emitted[emitted.length - 1][0] as string) : undefined;
}

/**
 * #734 起「输入框」= **`.composer-editor` 视觉高亮整块**（含预览条 / 底部提示 / 发送行），
 * 不再是 textarea 本身（#340 的旧口径）；DOM 监听与 Tauri 命中判定都挂在同一元素上。
 * happy-dom 没有排版，rect 必须手动 stub。
 */
const TEXTAREA_RECT = { left: 10, top: 20, width: 300, height: 120 };
/** 整块容器（含底部提示/发送行）：视觉高亮框 = 可松手热区。 */
const EDITOR_RECT = { left: 10, top: 20, width: 300, height: 200 };
/** 落在 TEXTAREA_RECT 内的物理坐标（DPR = 1）。 */
const INSIDE = { x: 100, y: 100 };
/** 落在 TEXTAREA_RECT 外、但在 `.composer-editor` 内（底部提示/发送行）的物理坐标。 */
const IN_EDITOR_FOOT = { x: 100, y: 190 };
/** 落在两者之外的物理坐标（DPR = 1）：侧边栏区域。 */
const OUTSIDE = { x: 900, y: 600 };

function rectOf(rect: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    ...rect,
    x: rect.left,
    y: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => rect,
  } as DOMRect;
}

function stubTextareaRect(wrapper: ReturnType<typeof mountComposer>): void {
  const textarea = wrapper.find('textarea').element as HTMLTextAreaElement;
  textarea.getBoundingClientRect = () => rectOf(TEXTAREA_RECT);
  const editor = wrapper.find('.composer-editor').element as HTMLElement;
  editor.getBoundingClientRect = () => rectOf(EDITOR_RECT);
}

function dropEvent(paths: string[], position?: { x: number; y: number }): { payload: DragDropPayload } {
  return { payload: { type: 'drop', paths, position } };
}

function enterTauriRuntime() {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
}

function setDevicePixelRatio(value: number): void {
  Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true });
}

describe('ChatComposer 拖入文件（浏览器形态）', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('拖入单个文件 ⇒ 在光标处插入文件名，并阻止默认行为', async () => {
    const wrapper = mountComposer('看他');
    const textarea = wrapper.find('textarea');
    (textarea.element as HTMLTextAreaElement).setSelectionRange(2, 2);

    const event = makeDragEvent('drop', [{ name: 'report.pdf' }]);
    textarea.element.dispatchEvent(event);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    expect(lastDraft(wrapper)).toBe('看他\nreport.pdf');
  });

  it('拖入多个文件 ⇒ 逐行插入', async () => {
    const wrapper = mountComposer();
    const textarea = wrapper.find('textarea');

    textarea.element.dispatchEvent(makeDragEvent('drop', [{ name: 'a.txt' }, { name: 'b.png' }]));
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('a.txt\nb.png');
  });

  it('dragover 携带文件时阻止默认行为（否则 drop 不会触发）', () => {
    const wrapper = mountComposer();
    const textarea = wrapper.find('textarea');

    const withFiles = makeDragEvent('dragover', [{ name: 'a.txt' }]);
    textarea.element.dispatchEvent(withFiles);
    expect(withFiles.defaultPrevented).toBe(true);

    const withoutFiles = makeDragEvent('dragover');
    textarea.element.dispatchEvent(withoutFiles);
    expect(withoutFiles.defaultPrevented).toBe(false);
  });

  it('拖入的不是文件（如选中文本）⇒ 不插入、不改写草稿', async () => {
    const wrapper = mountComposer();
    const textarea = wrapper.find('textarea');
    const event = makeDragEvent('drop');

    textarea.element.dispatchEvent(event);
    await flushPromises();

    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('#734：浏览器端优先完整路径（File.path 扩展属性）而不是文件名', async () => {
    const wrapper = mountComposer();
    const textarea = wrapper.find('textarea');
    const file = { name: 'report.pdf', path: '/Users/alexa/Desktop/report.pdf' };
    const event = makeDragEvent('drop', [file]);

    textarea.element.dispatchEvent(event);
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('/Users/alexa/Desktop/report.pdf');
  });

  it('#734：浏览器端可从 text/uri-list 取 file:// 完整路径（按文件名配对）', async () => {
    const wrapper = mountComposer();
    const textarea = wrapper.find('textarea');
    const event = makeDragEvent('drop', [{ name: 'a b.txt' }]);
    (event.dataTransfer as unknown as { getData: (format: string) => string }).getData = (format: string) => (
      format === 'text/uri-list' ? 'file:///Users/alexa/Desktop/a%20b.txt' : ''
    );

    textarea.element.dispatchEvent(event);
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('/Users/alexa/Desktop/a b.txt');
  });

  it('#734：dragover 按拖入类型展示提示文案（图片 vs 非图片），dragleave 清空', async () => {
    const wrapper = mountComposer();
    const editor = wrapper.find('.composer-editor').element;

    editor.dispatchEvent(makeDragEvent('dragover', [], [{ kind: 'file', type: 'text/plain' }]));
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手插入文件路径');

    editor.dispatchEvent(makeDragEvent('dragover', [], [{ kind: 'file', type: 'image/png' }]));
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手添加图片');

    editor.dispatchEvent(makeDragEvent('dragover', [], [
      { kind: 'file', type: 'image/png' },
      { kind: 'file', type: '' },
    ]));
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手插入文件路径');

    // 部分浏览器在 dragover 阶段不填充 dataTransfer.items（仅 types 含 'Files'），仍应显示文件提示
    editor.dispatchEvent(makeDragEvent('dragover', [{ name: 'dir' }], []));
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手插入文件路径');

    editor.dispatchEvent(makeDragEvent('dragleave'));
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').exists()).toBe(false);
  });

  it('#734：落在 .composer-editor 底部行（textarea 外）也能松手命中并插入', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    const editor = wrapper.find('.composer-editor').element;
    const event = makeDragEvent('drop', [{ name: 'foot.txt' }]);
    editor.dispatchEvent(event);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    expect(lastDraft(wrapper)).toBe('foot.txt');
  });
});

describe('ChatComposer 拖入文件（Tauri 形态）', () => {
  beforeEach(() => {
    dragDropHandlers.length = 0;
    enterTauriRuntime();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.clearAllMocks();
  });

  it('注册 onDragDropEvent，drop 事件里插入绝对路径', async () => {
    const wrapper = mountComposer('PLEASE');
    await flushPromises();
    stubTextareaRect(wrapper);
    expect(dragDropHandlers).toHaveLength(1);

    dragDropHandlers[0](dropEvent(['/Users/alexa/Desktop/a b.txt'], INSIDE));
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('PLEASE\n/Users/alexa/Desktop/a b.txt');
  });

  it('多文件 drop ⇒ 每个绝对路径一行；但图片路径不插草稿，只提示改用粘贴/选图（#527）', async () => {
    // #527 起行为有变更（Operator 02:38 定：本轮 PC 拖拽只保证 Web 形态）：
    // 桌面端从事件通道只拿得到路径，转 File 需要新增 plugin-fs 依赖与 capability，
    // 因此图片路径**不进草稿**（把 `/tmp/b.png` 当文本插进去是脏数据），改为提示。
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0](dropEvent(['/tmp/a.txt', '/tmp/b.png'], INSIDE));
    await flushPromises();
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('/tmp/a.txt');
    expect(wrapper.emitted('imageDropUnsupported')).toHaveLength(1);
  });

  it('Tauri 拖入图片读取成功 ⇒ emit addImages 传入 File', async () => {
    invokeMock.mockResolvedValueOnce({
      bytes: [137, 80, 78, 71],
      mime_type: 'image/png',
      file_name: 'photo.png',
    });
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0](dropEvent(['/tmp/photo.png'], INSIDE));
    await flushPromises();
    await flushPromises();

    const added = wrapper.emitted('addImages');
    expect(added).toHaveLength(1);
    const files = added![0]![0] as File[];
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('photo.png');
    expect(files[0].type).toBe('image/png');
    expect(wrapper.emitted('imageDropUnsupported')).toBeUndefined();
  });

  it('enter / over / leave 不插入任何文本', async () => {
    const wrapper = mountComposer();
    await flushPromises();

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.txt'] } });
    dragDropHandlers[0]({ payload: { type: 'over' } });
    dragDropHandlers[0]({ payload: { type: 'leave' } });
    await flushPromises();

    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('DOM drop 在 Tauri 形态下只兜底 preventDefault，不插入（防双插）', async () => {
    const wrapper = mountComposer();
    await flushPromises();

    const event = makeDragEvent('drop', [{ name: 'a.txt' }]);
    wrapper.find('textarea').element.dispatchEvent(event);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('双插保护：原生已把路径插进输入框时，事件通道不再重复插入（只出现一次）', async () => {
    const wrapper = mountComposer();
    await flushPromises();

    stubTextareaRect(wrapper);
    const textarea = wrapper.find('textarea').element as HTMLTextAreaElement;
    // 模拟「webview 原生插入」：值与光标都已经是这条路径之后。
    textarea.value = '/tmp/a.txt';
    textarea.setSelectionRange(12, 12);

    dragDropHandlers[0](dropEvent(['/tmp/a.txt'], INSIDE));
    await flushPromises();

    expect(wrapper.emitted('updateDraft')).toBeUndefined();
    expect(textarea.value).toBe('/tmp/a.txt');
  });

  it('双插保护不误杀：光标不在该路径之后时仍然插入', async () => {
    const wrapper = mountComposer();
    await flushPromises();

    stubTextareaRect(wrapper);
    const textarea = wrapper.find('textarea').element as HTMLTextAreaElement;
    textarea.value = '/tmp/a.txt';
    textarea.setSelectionRange(0, 0);

    dragDropHandlers[0](dropEvent(['/tmp/a.txt'], INSIDE));
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('/tmp/a.txt\n/tmp/a.txt');
  });

  it('落点在输入框外（侧边栏区域）⇒ 什么都不做，不写进聊天草稿', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0](dropEvent(['/tmp/a.txt'], OUTSIDE));
    await flushPromises();

    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('#734 热区放宽到 .composer-editor 整块：落在底部提示/发送行也命中并插入', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0](dropEvent(['/tmp/foot.txt'], IN_EDITOR_FOOT));
    await flushPromises();

    expect(lastDraft(wrapper)).toBe('/tmp/foot.txt');
  });

  it('#734 enter / over 命中高亮区时按拖入类型显示提示，移出容器 / leave / drop 清空', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    // 图片路径 → imageDropHint
    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.png'], position: INSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手添加图片');

    // over 仍在命中区 → 保持
    dragDropHandlers[0]({ payload: { type: 'over', position: INSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手添加图片');

    // over 移出命中区 → 提示消失（不插入）
    dragDropHandlers[0]({ payload: { type: 'over', position: OUTSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').exists()).toBe(false);

    // over 移回 → 提示恢复
    dragDropHandlers[0]({ payload: { type: 'over', position: INSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手添加图片');

    // leave → 清空
    dragDropHandlers[0]({ payload: { type: 'leave' } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').exists()).toBe(false);
    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('#734 拖入非图片文件 → 显示「松手插入文件路径」；松手后插入并清空提示', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.txt'], position: INSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手插入文件路径');

    dragDropHandlers[0](dropEvent(['/tmp/a.txt'], INSIDE));
    await flushPromises();
    expect(lastDraft(wrapper)).toBe('/tmp/a.txt');
    expect(wrapper.find('.composer-drop-hint').exists()).toBe(false);
  });

  it('#734 enter 落点在命中区外 → 不显示提示；over 移入后才显示', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.txt'], position: OUTSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').exists()).toBe(false);

    dragDropHandlers[0]({ payload: { type: 'over', position: INSIDE } });
    await flushPromises();
    expect(wrapper.find('.composer-drop-hint').text()).toBe('松手插入文件路径');
  });

  it('#734 弹窗盖在输入框上方时，落点判未命中、不穿透插入', async () => {
    const overlay = document.createElement('div');
    overlay.className = 'agent-detail-overlay';
    overlay.getBoundingClientRect = () => rectOf({ left: 0, top: 0, width: 1200, height: 800 });
    document.body.appendChild(overlay);
    try {
      const wrapper = mountComposer();
      await flushPromises();
      stubTextareaRect(wrapper);

      dragDropHandlers[0](dropEvent(['/tmp/a.txt'], INSIDE));
      await flushPromises();

      expect(wrapper.emitted('updateDraft')).toBeUndefined();
    } finally {
      overlay.remove();
    }
  });

  it('拿不到 position ⇒ fail-closed，不插入', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    stubTextareaRect(wrapper);

    dragDropHandlers[0](dropEvent(['/tmp/a.txt']));
    await flushPromises();

    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('macOS/Linux DPR = 2 时 wry 返回逻辑像素：直接按 CSS 像素命中', async () => {
    setDevicePixelRatio(2);
    try {
      const wrapper = mountComposer();
      await flushPromises();
      stubTextareaRect(wrapper);

      // macOS/Linux 下 payload.position 已是逻辑像素，(100,100) 直接命中 rect(10,20,300,120)
      dragDropHandlers[0](dropEvent(['/tmp/hit-mac.txt'], { x: 100, y: 100 }));
      await flushPromises();
      expect(lastDraft(wrapper)).toBe('/tmp/hit-mac.txt');

      // (900,600) 仍在 rect 之外 ⇒ 不插入
      dragDropHandlers[0](dropEvent(['/tmp/miss-mac.txt'], { x: 900, y: 600 }));
      await flushPromises();
      expect(lastDraft(wrapper)).toBe('/tmp/hit-mac.txt');
    } finally {
      setDevicePixelRatio(1);
    }
  });

  it('Windows DPR = 2 时按物理像素换算：命中插入、按 CSS 直比会误判的点不插入', async () => {
    setDevicePixelRatio(2);
    const prevConfig = window.tgconfig;
    window.tgconfig = { ...prevConfig, windowsCustomTitlebar: true };
    try {
      const wrapper = mountComposer();
      await flushPromises();
      stubTextareaRect(wrapper);

      // css (100,100) 在 rect 内 ⇒ 物理 (200,200) 命中
      dragDropHandlers[0](dropEvent(['/tmp/hit.txt'], { x: 200, y: 200 }));
      await flushPromises();
      expect(lastDraft(wrapper)).toBe('/tmp/hit.txt');

      // 物理 (900,600) ⇒ css (450,300)，仍在 rect(10,20,300,120) 之外 ⇒ 不插入
      dragDropHandlers[0](dropEvent(['/tmp/miss.txt'], { x: 900, y: 600 }));
      await flushPromises();
      expect(lastDraft(wrapper)).toBe('/tmp/hit.txt');
    } finally {
      window.tgconfig = prevConfig;
      setDevicePixelRatio(1);
    }
  });

  it('输入框未挂载/尺寸为 0（rect 全 0）⇒ fail-closed', async () => {
    const wrapper = mountComposer();
    await flushPromises();
    // 不 stub：happy-dom 的 getBoundingClientRect 返回全 0，等价于「量不出尺寸」
    dragDropHandlers[0](dropEvent(['/tmp/a.txt'], { x: 0, y: 0 }));
    await flushPromises();

    expect(wrapper.emitted('updateDraft')).toBeUndefined();
  });

  it('组件卸载时调用 unlisten', async () => {
    const wrapper = mountComposer();
    await flushPromises();

    wrapper.unmount();

    expect(unlistenMock).toHaveBeenCalledTimes(1);
  });
});
