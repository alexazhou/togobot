import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import i18n from '../../../i18n';
import QuickInitModal from '../QuickInitModal.vue';

/**
 * #778：快速配置（QuickInit）页面加「模型支持的输入类型」（T/I/A/V），默认勾选 image。
 *
 * 判据（对外可观察）：
 * 1. 打开页面时 `text`（基线、不可取消）与 `image` 已勾选，`audio` / `video` 未勾选；
 * 2. 用户改勾选后保存，`quick_init` 的 payload.input 反映实际选择（去重并强制含 `text`）；
 * 3. 只留 `text` 时 payload.input = `['text']`（后端据此按纯文本口径落盘，不写 input key）；
 * 4. `text` 点不动（基线能力，口径同模型编辑器 `useModelFormState.toggleInput`）；
 * 5. 其它字段（base_url / api_key / model / protocol …）与既有行为不变。
 */
const { quickInitMock } = vi.hoisted(() => ({
  quickInitMock: vi.fn(async (_payload: unknown) => ({ status: 'ok', message: '配置保存成功' })),
}));

vi.mock('../../../api', () => ({
  getProviderPresets: vi.fn(async () => ({})),
  testLlmProvider: vi.fn(async () => ({ status: 'ok', message: 'ok' })),
  quickInit: quickInitMock,
}));

function checkbox(type: string): HTMLInputElement {
  const element = document.body.querySelector<HTMLInputElement>(`input[data-input-checkbox="${type}"]`);
  if (!element) throw new Error(`找不到输入类型勾选框：${type}`);
  return element;
}

function setValue(element: HTMLInputElement, value: string): void {
  element.value = value;
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 填满「测试连接/完成」所需的三项（API Key / API 地址 / 模型名）。 */
function fillRequiredFields(): void {
  const apiKey = document.body.querySelector<HTMLInputElement>('.quick-init-form input[type="password"]');
  const apiUrl = document.body.querySelector<HTMLInputElement>('.quick-init-form input[placeholder="https://api.openai.com/v1"]');
  const model = document.body.querySelector<HTMLInputElement>(
    `.quick-init-form input[placeholder="${i18n.global.t('quickInit.modelPlaceholder')}"]`,
  );
  if (!apiKey || !apiUrl || !model) throw new Error('快速初始化表单字段缺失');
  setValue(apiKey, 'sk-test-key');
  setValue(apiUrl, 'https://api.example.com/v1');
  setValue(model, 'gpt-4o');
}

async function saveAndGetPayload() {
  fillRequiredFields();
  await nextTick();
  const saveButton = document.body.querySelector<HTMLButtonElement>('.quick-init-dialog .save-button');
  if (!saveButton) throw new Error('找不到「完成」按钮');
  expect(saveButton.disabled).toBe(false);
  saveButton.click();
  await flushPromises();
  expect(quickInitMock).toHaveBeenCalled();
  return quickInitMock.mock.calls[quickInitMock.mock.calls.length - 1][0] as Record<string, unknown>;
}

function mountModal() {
  return mount(QuickInitModal, { global: { plugins: [i18n] } });
}

beforeEach(() => {
  quickInitMock.mockClear();
  document.body.innerHTML = '';
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('#778 快速配置页面的模型输入类型选择', () => {
  it('打开页面：text 与 image 默认已勾选（text 置灰不可取消），audio/video 未勾选', async () => {
    mountModal();
    await flushPromises();

    expect(checkbox('image').checked).toBe(true);
    expect(checkbox('text').checked).toBe(true);
    expect(checkbox('text').disabled).toBe(true);
    expect(checkbox('audio').checked).toBe(false);
    expect(checkbox('video').checked).toBe(false);

    // 控件与文案复用模型编辑器那一套（label + 四个类型名 + hint）
    const formText = document.body.querySelector('.quick-init-form')?.textContent ?? '';
    expect(formText).toContain(i18n.global.t('settings.models.inputLabel'));
    for (const type of ['text', 'image', 'audio', 'video']) {
      expect(formText).toContain(i18n.global.t(`settings.models.inputTypes.${type}`));
    }
  });

  it('默认保存：payload.input 含 text 与 image，其它字段与既有行为一致', async () => {
    mountModal();
    await flushPromises();

    const payload = await saveAndGetPayload();

    expect(payload.input).toEqual(['text', 'image']);
    expect(payload.base_url).toBe('https://api.example.com/v1');
    expect(payload.api_key).toBe('sk-test-key');
    expect(payload.model).toBe('gpt-4o');
    expect(payload.type).toBe('other');
    expect(payload.protocol).toBe('openai');
    expect(payload.extra_params).toBeUndefined();
  });

  it('用户取消勾选 image：payload.input 只剩 text', async () => {
    mountModal();
    await flushPromises();

    const image = checkbox('image');
    image.checked = false;
    image.dispatchEvent(new Event('change', { bubbles: true }));
    await nextTick();
    expect(checkbox('image').checked).toBe(false);

    const payload = await saveAndGetPayload();
    expect(payload.input).toEqual(['text']);
  });

  it('用户再勾上 audio / video：payload.input 按实际勾选（去重含 text）', async () => {
    mountModal();
    await flushPromises();

    for (const type of ['audio', 'video']) {
      const box = checkbox(type);
      box.checked = true;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await nextTick();

    const payload = await saveAndGetPayload();
    expect(payload.input).toEqual(['text', 'image', 'audio', 'video']);
  });

  it('text 不可取消：点在 text 上不改变勾选与 payload', async () => {
    mountModal();
    await flushPromises();

    const text = checkbox('text');
    expect(text.disabled).toBe(true);
    // 即使 change 事件被派发到 text 上，也不改变勾选状态与提交内容（toggleInput 早退）。
    text.dispatchEvent(new Event('change', { bubbles: true }));
    await nextTick();

    expect(checkbox('text').checked).toBe(true);
    const payload = await saveAndGetPayload();
    expect(payload.input).toEqual(['text', 'image']);
  });
});
