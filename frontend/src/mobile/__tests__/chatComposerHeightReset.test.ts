import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import MobileChatComposer from '../components/chat/MobileChatComposer.vue';
import i18n from '../../i18n';

/**
 * #546：发送成功后输入框要回落到单行高度。
 *
 * 现场（Operator 截图）：发过一条三行消息后，草稿已空，输入框仍占 3~4 行高。
 * 根因：高度只在 `@input` 里重算，而「发送成功」是父组件 `await postRoomMessage` 之后
 * 把 v-model 置空的——那一刻没有 input 事件，内联 `height` 就停在发送前那一档。
 *
 * happy-dom 没有布局引擎，`scrollHeight` 恒为 0，所以这里按「行数 → 高度」造一个量具：
 * 单行 36px（18px 内边距 + 20px 行高）、每多一行 +20px，与真页面读数（36/56/76）同口径。
 */

const LINE_HEIGHT = 20;
const PADDING = 18;

function fakeTextareaGeometry(wrapper: ReturnType<typeof mount>) {
  const textarea = wrapper.find('textarea').element as HTMLTextAreaElement;
  Object.defineProperty(textarea, 'scrollHeight', {
    configurable: true,
    get: () => {
      const lines = textarea.value === '' ? 1 : textarea.value.split('\n').length;
      const content = PADDING + LINE_HEIGHT * lines;
      // 浏览器语义：`scrollHeight` 至少等于可视高度。配成「内联 height」后，**不先把它归零
      // 就缩不回去**——这正是 `syncHeight()` 里 `style.height = 'auto'` 那一行的存在理由，
      // 量具必须还原这一条，否则那条实现被删掉也测不出来（实测：第一版量具下该变异存活）。
      const inline = Number.parseFloat(textarea.style.height || '0') || 0;
      return Math.max(content, inline);
    },
  });
  return textarea;
}

function mountComposer(modelValue = '') {
  const wrapper = mount(MobileChatComposer, {
    props: { modelValue, 'onUpdate:modelValue': () => {} },
    global: { plugins: [i18n] },
  });
  const textarea = fakeTextareaGeometry(wrapper);
  return { wrapper, textarea };
}

/** 让 syncHeight 里的 `await nextTick()` 与随后的样式写入都跑完。 */
async function settle() {
  await nextTick();
  await nextTick();
  await nextTick();
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('#546 发送后输入框高度复位', () => {
  it('外部把模型改成多行 → 自动增高（既有行为不回退）', async () => {
    const { wrapper, textarea } = mountComposer('');
    await wrapper.setProps({ modelValue: '第一行\n第二行\n第三行' });
    await settle();
    expect(textarea.style.height).toBe(`${PADDING + LINE_HEIGHT * 3}px`);
  });

  it('**发送成功**（父组件把模型置空）→ 高度回到单行，不再停在多行档', async () => {
    const { wrapper, textarea } = mountComposer();
    await wrapper.setProps({ modelValue: '第一行\n第二行\n第三行' });
    await settle();
    expect(textarea.style.height).toBe(`${PADDING + LINE_HEIGHT * 3}px`);

    // 发送成功：父组件清空 v-model（没有 input 事件，只有 prop 变化）
    await wrapper.setProps({ modelValue: '' });
    await settle();

    expect(textarea.value).toBe('');
    expect(textarea.style.height).toBe(`${PADDING + LINE_HEIGHT}px`);
    expect(textarea.style.height).toBe('38px');
  });

  it('连续两次：多行发送 → 单行发送 → 每次都回落', async () => {
    const { wrapper, textarea } = mountComposer();
    await wrapper.setProps({ modelValue: 'A\nB\nC\nD' });
    await settle();
    expect(textarea.style.height).toBe(`${PADDING + LINE_HEIGHT * 4}px`);

    await wrapper.setProps({ modelValue: '' });
    await settle();
    expect(textarea.style.height).toBe('38px');

    await wrapper.setProps({ modelValue: '单行' });
    await settle();
    expect(textarea.style.height).toBe(`${PADDING + LINE_HEIGHT}px`);

    await wrapper.setProps({ modelValue: '' });
    await settle();
    expect(textarea.style.height).toBe('38px');
  });

  it('**发送失败**（模型不变）→ 高度与草稿都保持原样', async () => {
    const { wrapper, textarea } = mountComposer();
    await wrapper.setProps({ modelValue: '会失败的一行\n第二行' });
    await settle();
    const before = textarea.style.height;
    expect(before).toBe(`${PADDING + LINE_HEIGHT * 2}px`);

    // 失败路径只置 sendError，不动草稿
    await wrapper.setProps({ sendError: '发送失败' });
    await settle();

    expect(textarea.value).toBe('会失败的一行\n第二行');
    expect(textarea.style.height).toBe(before);
  });

  it('用户手打多行仍走 @input → 高度跟着内容走（两种触发路径结果一致）', async () => {
    const { wrapper, textarea } = mountComposer('');
    textarea.value = '一\n二';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['一\n二']);

    // 模拟 v-model 回写
    await wrapper.setProps({ modelValue: '一\n二' });
    await settle();
    expect(textarea.style.height).toBe(`${PADDING + LINE_HEIGHT * 2}px`);
  });
});
