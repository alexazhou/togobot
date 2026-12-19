import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { ref } from 'vue';
import zhCN from '../../locales/zh-CN.json';
import en from '../../locales/en.json';
import type { AgentInfo, RoleTemplateSummary } from '../../types';

const createTeamRoom = vi.fn();
const loadRoleTemplates = vi.fn().mockResolvedValue(undefined);
const roleTemplatesRef = ref<RoleTemplateSummary[]>([
  { id: 10, name: 'Architect', i18n: { display_name: { 'zh-CN': '架构师' } }, soul: '', prompt_file: '' } as unknown as RoleTemplateSummary,
]);

vi.mock('../../api', () => ({
  createTeamRoom: (...args: unknown[]) => createTeamRoom(...args),
}));

vi.mock('../../realtime/runtimeActions', () => ({
  loadRoleTemplates: () => loadRoleTemplates(),
}));

vi.mock('../../realtime/selectors', () => ({
  useRoleTemplates: () => roleTemplatesRef,
}));

const MobileNewRoomPage = (await import('../components/MobileNewRoomPage.vue')).default;

function makeI18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, en },
  });
}

function makeAgents(): AgentInfo[] {
  return [
    { id: -1, name: 'OPERATOR', special: 'operator', status: 'idle', i18n: { display_name: { 'zh-CN': '人类操作者' } } } as unknown as AgentInfo,
    { id: 7, name: 'arch', role_template_id: 10, status: 'idle', i18n: { display_name: { 'zh-CN': '总架构师' } } } as unknown as AgentInfo,
  ];
}

describe('MobileNewRoomPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createTeamRoom.mockResolvedValue({ status: 'ok', room_name: '同步群' });
  });

  it('以独立页面列表展示头像、名字、角色/人类操作者，且可选中人类操作者提交创建', async () => {
    const wrapper = mount(MobileNewRoomPage, {
      props: { teamId: 2, agents: makeAgents() },
      global: { plugins: [makeI18n()] },
    });
    await flushPromises();

    const opRow = wrapper.get('[data-test="mx-new-room-member--1"]');
    expect(opRow.text()).toContain('人类操作者');
    expect(opRow.find('img.mx-new-room__avatar').exists()).toBe(true);

    const archRow = wrapper.get('[data-test="mx-new-room-member-7"]');
    expect(archRow.text()).toContain('总架构师');
    expect(archRow.text()).toContain('架构师');

    await wrapper.get('[data-test="mx-new-room-name"]').setValue('同步群');
    await opRow.trigger('click');
    await archRow.trigger('click');
    await wrapper.get('[data-test="mx-new-room-submit"]').trigger('click');
    await flushPromises();

    expect(createTeamRoom).toHaveBeenCalledWith(2, {
      name: '同步群',
      agent_ids: [-1, 7],
    });
    expect(wrapper.emitted('created')).toEqual([['同步群']]);
  });

  it('点击返回按钮触发 close', async () => {
    const wrapper = mount(MobileNewRoomPage, {
      props: { teamId: 2, agents: makeAgents() },
      global: { plugins: [makeI18n()] },
    });
    await wrapper.get('[data-test="mx-new-room-back"]').trigger('click');
    expect(wrapper.emitted('close')).toEqual([[]]);
  });
});
