/**
 * #716 输入框聚焦 + 空草稿按 ↑ 触发撤回（PC 聊天输入框）。
 *
 * 门控（缺一条都不触发，也不拦默认行为）：
 * - 本房间不是控制房（`canRecallOnUp=false`）⇒ 什么都不做；
 * - 草稿非空（含只有空白）⇒ 不触发（↑ 仍是光标 / 多行上移）；
 * - 已挂待发图片 ⇒ 不触发（用户正在组织一条带图消息）；
 * - 输入法组词中 ⇒ 不触发。
 * 触发时 preventDefault 并 emit `recallKey`。
 */
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it } from 'vitest';
import ChatComposer from '../ChatComposer.vue';

function makeI18n() {
  return createI18n({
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
          imagePick: '选图',
          imageDropHint: '松开以添加图片',
          imageUploading: '上传中',
          imageUploadFailed: '上传失败',
          imageRetry: '重试',
          imageRemove: '移除',
        },
      },
    },
  });
}

function mountComposer(extraProps: Record<string, unknown> = {}) {
  return mount(ChatComposer, {
    props: {
      draft: '',
      dragging: false,
      composerStyle: {},
      notice: '',
      canRecallOnUp: false,
      ...extraProps,
    },
    global: { plugins: [makeI18n()] },
  });
}

function arrowUp(overrides: Record<string, unknown> = {}) {
  return new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true, ...overrides });
}

describe('#716 ChatComposer ↑ 触发撤回', () => {
  it('控制房 + 空草稿：emit recallKey 且 preventDefault', () => {
    const wrapper = mountComposer({ canRecallOnUp: true });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toHaveLength(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('非控制房（canRecallOnUp=false）：不 emit、不拦默认行为（对照）', () => {
    const wrapper = mountComposer({ canRecallOnUp: false });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
  });

  it('草稿非空：不触发（↑ 仍是编辑器的光标上移）', () => {
    const wrapper = mountComposer({ canRecallOnUp: true, draft: '正在写的文字' });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
  });

  it('草稿只有空白也算空（与发送按钮的 trim 口径一致）', () => {
    const wrapper = mountComposer({ canRecallOnUp: true, draft: '   ' });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toHaveLength(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('已挂待发图片：不触发', () => {
    const wrapper = mountComposer({
      canRecallOnUp: true,
      attachments: [{
        localId: 'a',
        file: new File(['x'], 'a.png', { type: 'image/png' }),
        previewUrl: 'blob:a',
        status: 'ready',
      }],
    });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
  });

  it('输入法组词中：不触发', () => {
    const wrapper = mountComposer({ canRecallOnUp: true });
    const textarea = wrapper.find('textarea');
    const event = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
  });

  it('带修饰键的 ↑ 不触发（.exact 门控，Alt/Shift/Ctrl 组合留给编辑器）', async () => {
    const wrapper = mountComposer({ canRecallOnUp: true });
    const textarea = wrapper.find('textarea');
    await textarea.trigger('keydown', { key: 'ArrowUp', shiftKey: true });

    expect(wrapper.emitted('recallKey')).toBeUndefined();
  });
});
