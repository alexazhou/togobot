/**
 * #716 输入框聚焦 + 空草稿按 ↑ 触发撤回（手机端输入框）。
 *
 * 与 PC 同一套门控：`canRecallOnUp` / 非组词 / 无修饰键 / 草稿空白 / 无待发图片；
 * 触发时 preventDefault 并 emit `recallKey`。手机端 `onKeydown` 同时负责 Enter 发送，
 * 这里顺带守住「↑ 不会误触发发送」。
 */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import MobileChatComposer from '../components/chat/MobileChatComposer.vue';
import i18n from '../../i18n';

function mountComposer(overrides: Record<string, unknown> = {}) {
  return mount(MobileChatComposer, {
    props: { modelValue: '', 'onUpdate:modelValue': () => {}, ...overrides },
    global: { plugins: [i18n] },
  });
}

function arrowUp(overrides: Record<string, unknown> = {}) {
  return new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true, ...overrides });
}

describe('#716 MobileChatComposer ↑ 触发撤回', () => {
  it('控制房 + 空草稿：emit recallKey 且 preventDefault，不误发 submit', () => {
    const wrapper = mountComposer({ canRecallOnUp: true });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toHaveLength(1);
    expect(wrapper.emitted('submit')).toBeUndefined();
    expect(event.defaultPrevented).toBe(true);
  });

  it('canRecallOnUp=false：不 emit、不拦默认行为（对照）', () => {
    const wrapper = mountComposer();
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
  });

  it('草稿非空：不触发', () => {
    const wrapper = mountComposer({ canRecallOnUp: true, modelValue: '正在写的文字' });
    const textarea = wrapper.find('textarea');
    const event = arrowUp();
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('recallKey')).toBeUndefined();
    expect(event.defaultPrevented).toBe(false);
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

  it('带修饰键的 ↑ 不触发（Alt/Shift/Ctrl/Meta 的组合手势留给编辑器）', () => {
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
      const wrapper = mountComposer({ canRecallOnUp: true });
      const textarea = wrapper.find('textarea');
      const event = arrowUp({ [modifier]: true });
      textarea.element.dispatchEvent(event);

      expect(wrapper.emitted('recallKey'), modifier).toBeUndefined();
      expect(event.defaultPrevented, modifier).toBe(false);
    }
  });

  it('对照：Enter 仍照常 submit（改动没影响发送路径）', () => {
    const wrapper = mountComposer({ canRecallOnUp: true, modelValue: '你好' });
    const textarea = wrapper.find('textarea');
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    textarea.element.dispatchEvent(event);

    expect(wrapper.emitted('submit')).toHaveLength(1);
    expect(wrapper.emitted('recallKey')).toBeUndefined();
  });
});
