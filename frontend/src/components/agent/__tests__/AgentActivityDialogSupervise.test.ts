import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentActivityDialog from '../AgentActivityDialog.vue';
import i18n from '../../../i18n';

/**
 * 追加指令输入框的键盘约定：与聊天输入框一致 —— Enter 发送、Shift+Enter 换行。
 *
 * #734：追加指令输入框的拖入文件（浏览器 + Tauri）也要能把非图片文件转路径插到光标处，
 * 并按拖入类型（图片 / 非图片）显示不同提示文案。
 */
const { getAgentDetailMock, superviseAgentMock } = vi.hoisted(() => ({
  getAgentDetailMock: vi.fn(),
  superviseAgentMock: vi.fn(),
}));

vi.mock('../../../api', () => ({
  getAgentDetail: getAgentDetailMock,
  resumeAgent: vi.fn(),
  stopAgent: vi.fn(),
  superviseAgent: superviseAgentMock,
}));

type DragDropPayload = { type: string; paths?: string[]; position?: { x: number; y: number } };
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

const childStubs = {
  AgentActivityPanel: true,
  AgentTaskPanel: true,
  AgentPropertiesPanel: true,
  AgentContainerPanel: true,
};

function mountDialog() {
  return mount(AgentActivityDialog, {
    props: {
      open: true,
      agentId: 7,
      agentName: '阿张',
      roleTemplateName: '架构师',
    },
    global: {
      plugins: [i18n],
      stubs: childStubs,
    },
    attachTo: document.body,
  });
}

function superviseTextarea(): HTMLTextAreaElement {
  const el = document.body.querySelector('.agent-supervise-section__textarea');
  expect(el).not.toBeNull();
  return el as HTMLTextAreaElement;
}

async function typeInto(el: HTMLTextAreaElement, value: string): Promise<void> {
  el.value = value;
  el.dispatchEvent(new Event('input'));
  await flushPromises();
}

function pressEnter(el: HTMLTextAreaElement, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
}

describe('AgentActivityDialog 追加指令输入框', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getAgentDetailMock.mockReset();
    superviseAgentMock.mockReset();
    getAgentDetailMock.mockResolvedValue({
      id: 7,
      name: '阿张',
      i18n: {},
      model: '',
      status: 'idle',
      exec_env: 'host',
      current_container_id: null,
      role_template_id: 3,
    });
    superviseAgentMock.mockResolvedValue(undefined);
  });

  it('Enter 直接发送（阻止默认换行），发送完成后输入框恢复聚焦以响应 ↑ 撤回', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    el.focus();
    await typeInto(el, '先跑一遍单测');
    const event = pressEnter(el);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    // #527：签名扩展为 (agentId, content, insertImmediately, resourceIds)；无图时 resourceIds 为空数组。
    expect(superviseAgentMock).toHaveBeenCalledWith(7, '先跑一遍单测', true, []);
    expect(document.activeElement).toBe(el);
    wrapper.unmount();
  });

  it('Shift+Enter 不发送（留给换行）', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    await typeInto(el, '第一行');
    const event = pressEnter(el, { shiftKey: true });
    await flushPromises();

    expect(event.defaultPrevented).toBe(false);
    expect(superviseAgentMock).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('输入法组词中的 Enter 不发送', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    await typeInto(el, 'zhong');
    const event = pressEnter(el, { isComposing: true });
    await flushPromises();

    expect(event.defaultPrevented).toBe(false);
    expect(superviseAgentMock).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('内容为空时 Enter 不发送', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    pressEnter(el);
    await flushPromises();

    expect(superviseAgentMock).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('发送失败或撤回失败的错误提示在关闭重开弹窗后清空，重新输入时也清空', async () => {
    superviseAgentMock.mockRejectedValueOnce(new Error('消息撤回失败'));
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    await typeInto(el, '测试指令');
    pressEnter(el);
    await flushPromises();

    expect(document.body.querySelector('.agent-supervise-section__error')?.textContent).toBe('消息撤回失败');

    // 重新输入应清空错误
    await typeInto(el, '新指令');
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__error')).toBeNull();

    // 再次触发错误后关闭再打开弹窗，错误应被清空
    superviseAgentMock.mockRejectedValueOnce(new Error('消息撤回失败'));
    pressEnter(el);
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__error')?.textContent).toBe('消息撤回失败');

    await wrapper.setProps({ open: false });
    await flushPromises();
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__error')).toBeNull();

    wrapper.unmount();
  });
});

/* ------------------------------ #734 拖入文件 ------------------------------ */

type FakeFile = { name: string; type?: string; path?: string; webkitRelativePath?: string };
type FakeDragItem = { kind: string; type: string };

function makeDragEvent(
  type: string,
  files: FakeFile[] = [],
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
  dataTransfer.getData = () => '';
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  return event;
}

function superviseSection(): HTMLElement {
  const el = document.body.querySelector('.agent-supervise-section');
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

const SECTION_RECT = { left: 10, top: 20, width: 400, height: 120 };
const SECTION_INSIDE = { x: 100, y: 100 };
const SECTION_OUTSIDE = { x: 900, y: 600 };

function stubSectionRect(): void {
  const section = superviseSection();
  section.getBoundingClientRect = () => ({
    ...SECTION_RECT,
    x: SECTION_RECT.left,
    y: SECTION_RECT.top,
    right: SECTION_RECT.left + SECTION_RECT.width,
    bottom: SECTION_RECT.top + SECTION_RECT.height,
    toJSON: () => SECTION_RECT,
  }) as DOMRect;
}

function enterTauriRuntime(): void {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
}

describe('#734 督导输入框拖入文件（浏览器形态）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    dragDropHandlers.length = 0;
    getAgentDetailMock.mockReset();
    superviseAgentMock.mockReset();
    getAgentDetailMock.mockResolvedValue({
      id: 7,
      name: '阿张',
      i18n: {},
      model: '',
      status: 'idle',
      exec_env: 'host',
      current_container_id: null,
      role_template_id: 3,
    });
    superviseAgentMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('拖入非图片文件 ⇒ 路径/文件名插入光标处（不再丢弃）', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    await typeInto(el, '看他');
    el.setSelectionRange(2, 2);

    const event = makeDragEvent('drop', [{ name: 'report.pdf' }]);
    el.dispatchEvent(event);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    expect(superviseTextarea().value).toBe('看他\nreport.pdf');
    wrapper.unmount();
  });

  it('拖入带 File.path 扩展属性的文件 ⇒ 优先插入完整路径', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const el = superviseTextarea();
    const event = makeDragEvent('drop', [{ name: 'report.pdf', path: '/Users/alexa/Desktop/report.pdf' }]);
    el.dispatchEvent(event);
    await flushPromises();

    expect(superviseTextarea().value).toBe('/Users/alexa/Desktop/report.pdf');
    wrapper.unmount();
  });

  it('dragover 按类型显示提示（图片 / 非图片），dragleave 清空高亮', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    const section = superviseSection();
    section.dispatchEvent(makeDragEvent('dragover', [], [{ kind: 'file', type: 'text/plain' }]));
    await flushPromises();
    expect(section.classList.contains('is-image-drag')).toBe(true);
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')?.textContent?.trim())
      .toBe('松手插入文件路径');

    section.dispatchEvent(makeDragEvent('dragover', [], [{ kind: 'file', type: 'image/png' }]));
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')?.textContent?.trim())
      .toBe('松手添加图片');

    // 部分浏览器在 dragover 阶段不填充 dataTransfer.items（仅 types 含 'Files'），仍应显示文件提示
    section.dispatchEvent(makeDragEvent('dragover', [{ name: 'dir' }], []));
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')?.textContent?.trim())
      .toBe('松手插入文件路径');

    section.dispatchEvent(makeDragEvent('dragleave'));
    await flushPromises();
    expect(section.classList.contains('is-image-drag')).toBe(false);
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')).toBeNull();
    wrapper.unmount();
  });
});

describe('#734 督导输入框拖入文件（Tauri 形态）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    dragDropHandlers.length = 0;
    enterTauriRuntime();
    getAgentDetailMock.mockReset();
    superviseAgentMock.mockReset();
    getAgentDetailMock.mockResolvedValue({
      id: 7,
      name: '阿张',
      i18n: {},
      model: '',
      status: 'idle',
      exec_env: 'host',
      current_container_id: null,
      role_template_id: 3,
    });
    superviseAgentMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('enter / over 命中督导区时显示提示，drop 插入绝对路径并清空提示', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    stubSectionRect();
    expect(dragDropHandlers).toHaveLength(1);

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.txt'], position: SECTION_INSIDE } });
    await flushPromises();
    expect(superviseSection().classList.contains('is-image-drag')).toBe(true);
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')?.textContent?.trim())
      .toBe('松手插入文件路径');

    dragDropHandlers[0]({ payload: { type: 'over', position: SECTION_OUTSIDE } });
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')).toBeNull();

    dragDropHandlers[0]({ payload: { type: 'over', position: SECTION_INSIDE } });
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')?.textContent?.trim())
      .toBe('松手插入文件路径');

    dragDropHandlers[0]({ payload: { type: 'drop', paths: ['/tmp/a.txt'], position: SECTION_INSIDE } });
    await flushPromises();
    expect(superviseTextarea().value).toBe('/tmp/a.txt');
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')).toBeNull();
    expect(superviseSection().classList.contains('is-image-drag')).toBe(false);
    wrapper.unmount();
  });

  it('拖入图片路径 ⇒ 高亮提示为图片文案；drop 时不插草稿并提示改用粘贴/选图', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    stubSectionRect();

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/b.png'], position: SECTION_INSIDE } });
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')?.textContent?.trim())
      .toBe('松手添加图片');

    dragDropHandlers[0]({ payload: { type: 'drop', paths: ['/tmp/b.png'], position: SECTION_INSIDE } });
    await flushPromises();
    await flushPromises();

    expect(superviseTextarea().value).toBe('');
    expect(document.body.textContent).toContain('桌面端暂不支持拖拽图片');
    wrapper.unmount();
  });

  it('拖入图片路径且读取成功 ⇒ 添加到待发图片预览，不显示不支持提示', async () => {
    invokeMock.mockResolvedValueOnce({
      bytes: [137, 80, 78, 71],
      mime_type: 'image/png',
      file_name: 'b.png',
    });
    const wrapper = mountDialog();
    await flushPromises();
    stubSectionRect();

    dragDropHandlers[0]({ payload: { type: 'drop', paths: ['/tmp/b.png'], position: SECTION_INSIDE } });
    await flushPromises();
    await flushPromises();

    expect(superviseTextarea().value).toBe('');
    expect(document.body.textContent).not.toContain('桌面端暂不支持拖拽图片');
    expect(invokeMock).toHaveBeenCalledWith('read_dropped_image', { path: '/tmp/b.png' });
    wrapper.unmount();
  });

  it('落点在督导区外 ⇒ 不插入、不显示提示', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    stubSectionRect();

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.txt'], position: SECTION_OUTSIDE } });
    await flushPromises();
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')).toBeNull();

    dragDropHandlers[0]({ payload: { type: 'drop', paths: ['/tmp/a.txt'], position: SECTION_OUTSIDE } });
    await flushPromises();
    expect(superviseTextarea().value).toBe('');
    wrapper.unmount();
  });

  it('leave 清空高亮与提示', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    stubSectionRect();

    dragDropHandlers[0]({ payload: { type: 'enter', paths: ['/tmp/a.txt'], position: SECTION_INSIDE } });
    await flushPromises();
    expect(superviseSection().classList.contains('is-image-drag')).toBe(true);

    dragDropHandlers[0]({ payload: { type: 'leave' } });
    await flushPromises();
    expect(superviseSection().classList.contains('is-image-drag')).toBe(false);
    expect(document.body.querySelector('.agent-supervise-section__drop-hint')).toBeNull();
    wrapper.unmount();
  });
});
