/**
 * #716 待读卡片与待读浮层的撤回入口（纯展示层）。
 *
 * 契约（step1 §3「交互」）：
 * - 撤回按钮只在 **控制房（由 `canRecall` 传进来）** + **Operator 本人发出** + **已落库（`db_id` 非空）**
 *   时出现；缺一条都不显示（SYSTEM/Agent 发的消息撤不了，未落库的也没 db_id 可撤）。
 * - 「撤回中」与「立即引导中」**双向互斥**：任一方在进行中，两个按钮都禁用，点击也不发事件。
 * - 预览行补 `[图片]` 前缀（纯图 `[图片]`、图文 `[图片] + 正文`），否则纯图待读条看起来是空条。
 * - `pickLatestRecallablePendingId`：↑ 键撤回取「最新一条可撤回的」，跳过不可撤回与撤回中的。
 */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import PendingMessageBar from '../PendingMessageBar.vue';
import PendingMessageDock from '../PendingMessageDock.vue';
import { pickLatestRecallablePendingId } from '../types';
import i18n from '../../../../i18n';
import type { MessageInfo } from '../../../../types';
import type { PendingMessageItem } from '../types';

function createMessage(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 21,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content: 'hello',
    time: '2026-05-08T00:00:00Z',
    seq: 5,
    insert_immediately: false,
    ...overrides,
  };
}

function createItem(overrides: Partial<MessageInfo> = {}, status: 'queued' | 'pending-immediate' = 'queued'): PendingMessageItem {
  const message = createMessage(overrides);
  return {
    key: String(message.db_id ?? 'k'),
    message,
    status,
    sender: { displayName: 'OPERATOR', avatarUrl: '', clickable: false },
  };
}

function mountBar(props: {
  item?: PendingMessageItem;
  expanded?: boolean;
  canEscalate?: boolean;
  escalating?: boolean;
  canRecall?: boolean;
  recalling?: boolean;
}) {
  return mount(PendingMessageBar, {
    props: {
      item: props.item ?? createItem(),
      expanded: props.expanded ?? false,
      canEscalate: props.canEscalate ?? true,
      escalating: props.escalating ?? false,
      canRecall: props.canRecall ?? false,
      recalling: props.recalling ?? false,
    },
    global: { plugins: [i18n] },
  });
}

describe('PendingMessageBar 撤回按钮', () => {
  it('canRecall=false（非控制房）：不显示撤回按钮', () => {
    const wrapper = mountBar({ canRecall: false });
    expect(wrapper.find('[data-test="pending-recall"]').exists()).toBe(false);
  });

  it('canRecall=true：显示撤回按钮与向上箭头 ↑，点击 emit recall', async () => {
    const wrapper = mountBar({ canRecall: true });
    const button = wrapper.find('[data-test="pending-recall"]');
    expect(button.exists()).toBe(true);
    expect(button.find('.pending-message-action__arrow').text()).toBe('↑');
    expect(button.text()).toContain('撤回');

    await button.trigger('click');
    // 卡片只管「这条被点了」，db_id 由 Dock 绑定（同 escalate 的口径）。
    expect(wrapper.emitted('recall')).toHaveLength(1);
  });

  it('非 Operator 发出的消息即使 canRecall=true 也不显示', () => {
    const wrapper = mountBar({ canRecall: true, item: createItem({ sender_id: 12 }) });
    expect(wrapper.find('[data-test="pending-recall"]').exists()).toBe(false);
  });

  it('未落库（db_id=null）不显示（没有 db_id 可撤）', () => {
    const wrapper = mountBar({ canRecall: true, item: createItem({ db_id: null }) });
    expect(wrapper.find('[data-test="pending-recall"]').exists()).toBe(false);
  });

  it('「将尽快注入」（pending-immediate）也显示撤回按钮', () => {
    const wrapper = mountBar({ canRecall: true, item: createItem({}, 'pending-immediate') });
    expect(wrapper.find('[data-test="pending-recall"]').exists()).toBe(true);
  });

  it('recalling=true：按钮变「撤回中…」并隐藏向上箭头且禁用，点击不发 recall', async () => {
    const wrapper = mountBar({ canRecall: true, recalling: true });
    const button = wrapper.find('[data-test="pending-recall"]');
    expect(button.find('.pending-message-action__arrow').exists()).toBe(false);
    expect(button.text()).toBe('撤回中…');
    expect(button.attributes('disabled')).toBeDefined();

    await button.trigger('click');
    expect(wrapper.emitted('recall')).toBeUndefined();
  });

  it('双向互斥：recalling 时「立即引导」也禁用且点不动', async () => {
    const wrapper = mountBar({ canRecall: true, recalling: true });
    const escalate = wrapper.find('.pending-message-action:not([data-test="pending-recall"])');
    expect(escalate.attributes('disabled')).toBeDefined();

    await escalate.trigger('click');
    expect(wrapper.emitted('escalate')).toBeUndefined();
  });

  it('双向互斥：escalating 时撤回按钮禁用且点不动', async () => {
    const wrapper = mountBar({ canRecall: true, escalating: true });
    const button = wrapper.find('[data-test="pending-recall"]');
    expect(button.attributes('disabled')).toBeDefined();

    await button.trigger('click');
    expect(wrapper.emitted('recall')).toBeUndefined();
  });
});

describe('PendingMessageBar 预览补 [图片]', () => {
  const image = { resource_id: 1, filename: 'a.png', mime_type: 'image/png' };

  it('纯图片消息：预览显示 [图片]', () => {
    const wrapper = mountBar({ item: createItem({ content: '', attachments: [image] }) });
    expect(wrapper.find('.pending-message-content').text()).toBe('[图片]');
  });

  it('图文消息：预览是 [图片] + 正文', () => {
    const wrapper = mountBar({ item: createItem({ content: '看这张图', attachments: [image] }) });
    expect(wrapper.find('.pending-message-content').text()).toBe('[图片] + 看这张图');
  });

  it('纯文字消息：预览就是正文（不出现 [图片]）', () => {
    const wrapper = mountBar({ item: createItem({ content: '只有文字' }) });
    expect(wrapper.find('.pending-message-content').text()).toBe('只有文字');
  });
});

describe('PendingMessageDock 透传撤回', () => {
  function mountDock(props: { items: PendingMessageItem[]; canRecall?: boolean; recallingIds?: number[] }) {
    return mount(PendingMessageDock, {
      props: {
        items: props.items,
        canRecall: props.canRecall ?? false,
        recallingIds: props.recallingIds ?? [],
      },
      global: { plugins: [i18n] },
    });
  }

  it('canRecall 透传给卡片；recallingIds 命中时该条显示「撤回中…」，其它条不受影响', () => {
    const wrapper = mountDock({
      items: [createItem({ db_id: 21 }), createItem({ db_id: 22 })],
      canRecall: true,
      recallingIds: [22],
    });
    const buttons = wrapper.findAll('[data-test="pending-recall"]');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.find('.pending-message-action__arrow').text()).toBe('↑');
    expect(buttons[0]!.text()).toContain('撤回');
    expect(buttons[1]!.text()).toBe('撤回中…');
  });

  it('点击卡片撤回按钮 → dock emit recall(db_id)', async () => {
    const wrapper = mountDock({ items: [createItem({ db_id: 33 })], canRecall: true });
    await wrapper.find('[data-test="pending-recall"]').trigger('click');
    expect(wrapper.emitted('recall')).toEqual([[33]]);
  });

  it('canRecall=false：整层都没有撤回入口', () => {
    const wrapper = mountDock({ items: [createItem({ db_id: 33 })], canRecall: false });
    expect(wrapper.find('[data-test="pending-recall"]').exists()).toBe(false);
  });
});

describe('pickLatestRecallablePendingId（↑ 键撤回的判据）', () => {
  it('取最新一条可撤回的（从尾往前），跳过非 Operator 与未落库的', () => {
    const items = [
      createItem({ db_id: 11 }),
      createItem({ db_id: 12, sender_id: 7 }),
      createItem({ db_id: 13 }),
      createItem({ db_id: null, sender_id: -1 }),
      createItem({ db_id: 15, sender_id: 7 }),
    ];
    expect(pickLatestRecallablePendingId(items)).toBe(13);
  });

  it('跳过正在撤回中的（连按 ↑ 依次撤回剩下更早的）', () => {
    const items = [createItem({ db_id: 11 }), createItem({ db_id: 13 })];
    expect(pickLatestRecallablePendingId(items, [13])).toBe(11);
  });

  it('没有可撤回的条目时返回 null', () => {
    expect(pickLatestRecallablePendingId([])).toBeNull();
    expect(pickLatestRecallablePendingId([createItem({ db_id: 12, sender_id: 7 })])).toBeNull();
    expect(pickLatestRecallablePendingId([createItem({ db_id: 11 })], [11])).toBeNull();
  });
});
