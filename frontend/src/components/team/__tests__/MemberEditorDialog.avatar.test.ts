import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MemberEditorDialog from '../MemberEditorDialog.vue';
import i18n from '../../../i18n';
import { __resetAgentAvatarOverrides } from '../../../avatar';

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(MemberEditorDialog, {
    props: {
      open: true,
      editable: true,
      agentId: 5,
      memberName: 'Alice',
      status: 'idle',
      employeeNumber: 'E-001',
      memberModel: '',
      keyword: '',
      selectedTemplateId: 3,
      selectedTemplateName: '架构师',
      currentTemplateModel: '',
      currentTemplateSoul: '',
      driver: 'tsp',
      avatar: 'builtin:057',
      driverOptions: [],
      templateOptions: [],
      ...overrides,
    },
    global: {
      plugins: [i18n],
      // ModalDialog 把内容 Teleport 到 body；测试里就地渲染，方便直接查询。
      stubs: { teleport: true },
    },
  });
}

describe('MemberEditorDialog 头像（统一草稿更新）', () => {
  beforeEach(() => {
    __resetAgentAvatarOverrides();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  async function openAvatarPopup(wrapper: ReturnType<typeof mountDialog>): Promise<void> {
    if (!wrapper.find('.avatar-picker__popup').exists()) {
      await wrapper.find('.avatar-picker__trigger').trigger('click');
    }
  }

  async function clickAvatarItem(wrapper: ReturnType<typeof mountDialog>, index: number): Promise<void> {
    await openAvatarPopup(wrapper);
    await wrapper.find(`.avatar-picker__popup [data-avatar-index="${index}"]`).trigger('click');
    await flushPromises();
  }

  it('打开时从 props.avatar 读取当前头像，选择器落在对应编号上', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find('.member-editor-avatar').exists()).toBe(false);
    expect(wrapper.find('.member-selected-card-wrap .avatar-picker--icon').exists()).toBe(true);
    expect(wrapper.find('.member-selected-card-wrap .avatar-picker__icon-trigger').exists()).toBe(true);
    expect(wrapper.find('.member-selected-panel .avatar-picker__current-img').exists()).toBe(false);
    await openAvatarPopup(wrapper);
    expect(wrapper.find('.avatar-picker__current-text').text()).toContain('57');
    expect(wrapper.find('.avatar-picker__item.is-selected').attributes('data-avatar-index')).toBe('57');
  });

  it('未存值（null）时显示「未设置」', async () => {
    const wrapper = mountDialog({ avatar: null });
    await flushPromises();
    await openAvatarPopup(wrapper);
    expect(wrapper.find('.avatar-picker__current-text').text()).toContain('未设置');
  });

  it('选头像触发 update:avatar 草稿更新，不直接发请求', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    await clickAvatarItem(wrapper, 3);

    expect(wrapper.emitted('update:avatar')).toEqual([['builtin:003']]);
    expect(wrapper.emitted('save')).toBeUndefined();
  });

  it('点「恢复默认」⇒ 触发 update:avatar(null)', async () => {
    const wrapper = mountDialog();
    await flushPromises();

    await openAvatarPopup(wrapper);
    await wrapper.find('.avatar-picker__default-btn').trigger('click');
    await flushPromises();

    expect(wrapper.emitted('update:avatar')).toEqual([[null]]);
  });

  it('新建成员（尚无 agentId）时同样可以选择头像，且不再显示先保存提示', async () => {
    const wrapper = mountDialog({ agentId: null, memberName: 'Newbie', avatar: null });
    await flushPromises();

    expect(wrapper.find('.avatar-picker').classes()).not.toContain('is-disabled');
    expect(wrapper.text()).not.toContain('先保存成员');

    await clickAvatarItem(wrapper, 12);
    expect(wrapper.emitted('update:avatar')).toEqual([['builtin:012']]);
  });

  it('只读（editable=false）时不能改头像', async () => {
    const wrapper = mountDialog({ editable: false });
    await flushPromises();

    await wrapper.find('.avatar-picker__trigger').trigger('click');
    await flushPromises();
    expect(wrapper.find('.avatar-picker__popup').exists()).toBe(false);
    expect(wrapper.emitted('update:avatar')).toBeUndefined();
  });
});
