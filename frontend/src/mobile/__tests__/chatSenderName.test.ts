import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ChatMessageItem from '../components/chat/ChatMessageItem.vue';
import { resolveSenderDisplayName } from '../components/chat/senderDisplayName';
import i18n from '../../i18n';
import type { MessageInfo } from '../../types';

/**
 * #546：手机端消息的发送者名字。
 *
 * 现场（Operator 截图）：实时收到的 Operator 消息，时间戳旁边那格渲染成 `—`。
 * 根因是 `sender_display_name` 为空时直接兜破折号——那个破折号没有任何信息，
 * 也无法区分「人 / 系统 / 已离职成员」。修法是与 PC `resolveSenderDisplayName` 同口径按身份解析。
 */

const stubs = {
  MarkdownContent: { props: ['content'], template: '<div class="md">{{ content }}</div>' },
};

function message(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 1,
    sender_id: -1,
    sender_display_name: '',
    content: '一条消息',
    time: '2026-12-13 11:14:29',
    seq: 1,
    insert_immediately: false,
    ...overrides,
  };
}

function mountItem(next: MessageInfo) {
  return mount(ChatMessageItem, {
    props: { message: next, showSender: true, showAvatar: true },
    global: { plugins: [i18n], stubs },
  });
}

describe('#546 发送者名字按身份解析（不再有破折号）', () => {
  it('operator 消息名字为空 → 渲染 OPERATOR（不是 —）', () => {
    const wrapper = mountItem(message({ sender_id: -1, sender_display_name: '' }));
    expect(wrapper.find('.mx-msg__sender').text()).toBe('OPERATOR');
    expect(wrapper.text()).not.toContain('—');
  });

  it('系统消息（-2）走居中分支：不渲染名字行，也不会出现破折号', () => {
    const wrapper = mountItem(message({ sender_id: -2, sender_display_name: '' }));
    // 居中分支（side === 'center'）本来就不出 `__meta`；这里钉的是「不给它补一个 —」。
    expect(wrapper.find('.mx-msg__meta').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('—');
  });

  it('agent 消息名字为空 → 退回发送者 id（PC 同口径），仍不是破折号', () => {
    const wrapper = mountItem(message({ sender_id: 42, sender_display_name: '' }));
    expect(wrapper.find('.mx-msg__sender').text()).toBe('42');
  });

  it('有名字时原样显示（不被身份兜底顶掉）', () => {
    const wrapper = mountItem(message({ sender_id: 6, sender_display_name: '小马哥' }));
    expect(wrapper.find('.mx-msg__sender').text()).toBe('小马哥');
  });

  it('纯空白名字视为空（实时路径可能给空格）', () => {
    const wrapper = mountItem(message({ sender_id: -1, sender_display_name: '   ' }));
    expect(wrapper.find('.mx-msg__sender').text()).toBe('OPERATOR');
  });

  it('头像 alt / 可访问名跟着用同一个名字（不会一处 OPERATOR、一处破折号）', () => {
    const wrapper = mountItem(message({ sender_id: -1, sender_display_name: '' }));
    const alts = wrapper.findAll('img').map((img) => img.attributes('alt'));
    expect(alts.length).toBeGreaterThan(0);
    for (const alt of alts) {
      expect(alt).not.toBe('—');
    }
  });
});

describe('#546 resolveSenderDisplayName 纯函数口径', () => {
  it.each([
    [-1, '', 'OPERATOR'],
    [-1, '   ', 'OPERATOR'],
    [-2, '', 'SYSTEM'],
    [7, '', '7'],
    [7, '  真名  ', '真名'],
    [7, '真名', '真名'],
  ])('sender_id=%s name=%j → %j', (senderId, name, expected) => {
    expect(resolveSenderDisplayName(senderId as number, name as string)).toBe(expected);
  });
});
