import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import AgentPropertiesPanel from '../AgentPropertiesPanel.vue';
import i18n from '../../../i18n';
import type { AgentDetail } from '../../../types';

const { getRoleTemplateDetailMock } = vi.hoisted(() => ({
  getRoleTemplateDetailMock: vi.fn(),
}));

vi.mock('../../../api', () => ({
  getAvailableTools: vi.fn().mockResolvedValue([]),
  getAvailableSkills: vi.fn().mockResolvedValue([]),
  getFrontendConfig: vi.fn().mockResolvedValue({ model_slots: [] }),
  updateAgentProperties: vi.fn(),
  getRoleTemplateDetail: getRoleTemplateDetailMock,
}));

function createAgent(overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    id: 5,
    name: 'Alice',
    i18n: {},
    model: '',
    status: 'idle',
    exec_env: 'host',
    current_container_id: null,
    role_template_id: 3,
    ...overrides,
  };
}

function mountPanel(agent: AgentDetail | null, roleTemplateName: string | null = null) {
  return mount(AgentPropertiesPanel, {
    props: { agentId: agent?.id ?? null, initialAgent: agent, roleTemplateName },
    global: { plugins: [i18n] },
  });
}

describe('AgentPropertiesPanel 角色模板', () => {
  beforeEach(() => {
    getRoleTemplateDetailMock.mockReset();
    getRoleTemplateDetailMock.mockResolvedValue({
      id: 3,
      name: 'architect',
      i18n: { display_name: '架构师' },
      soul: '# 架构师 Soul',
      type: 'system',
    });
  });

  it('渲染「角色模板」段，显示传入的模板展示名与「查看」按钮', async () => {
    const wrapper = mountPanel(createAgent(), '架构师');
    await flushPromises();

    // 按标题定位而不是按下标：`#517` 在最前面插入了「头像」段，下标会漂；
    // 这段用例要验的是「角色模板段的内容」，与它排第几无关。
    const templateSection = wrapper
      .findAll('.form-section')
      .find((section) => section.find('.section-title').text() === '角色模板');
    expect(templateSection).toBeDefined();
    expect(templateSection!.find('.template-name').text()).toBe('架构师');
    expect(templateSection!.find('.template-view-button').text()).toBe('查看');
  });

  it('未传展示名时退回「模板 #id」', async () => {
    const wrapper = mountPanel(createAgent(), null);
    await flushPromises();
    expect(wrapper.find('.template-name').text()).toBe('模板 #3');
  });

  it('无 role_template_id 时显示「未配置模板」且不显示「查看」按钮', async () => {
    const wrapper = mountPanel(createAgent({ role_template_id: null }), null);
    await flushPromises();
    expect(wrapper.find('.template-name').text()).toBe('未配置模板');
    expect(wrapper.find('.template-view-button').exists()).toBe(false);
  });

  it('点击「查看」按模板 ID 拉详情并展示类型标签与 Soul', async () => {
    const wrapper = mountPanel(createAgent(), '架构师');
    await flushPromises();

    await wrapper.find('.template-view-button').trigger('click');
    await flushPromises();

    expect(getRoleTemplateDetailMock).toHaveBeenCalledWith(3);
    const dialog = document.body.querySelector('.ui-modal__dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('系统模板');
    expect(dialog?.textContent).toContain('架构师 Soul');
    wrapper.unmount();
  });
});

// `#482`：模型下拉要能直接选供应商的具体模型（后端 `resolve_model` 已支持 `模型名@供应商`）。
// 数据来自 `GET /config/frontend.json` 的 `available_models`（只含启用中的 provider 与模型），
// 前端不得硬编码任何供应商清单。
describe('AgentPropertiesPanel 模型下拉（#482）', () => {
  function mountWithModels(model: string) {
    return mountPanel(createAgent({ model }));
  }

  function leftOptions(): string[] {
    return Array.from(document.body.querySelectorAll('.model-select__panel--providers .model-select__option')).map(
      (node) => node.textContent?.replace('✓', '').replace('›', '').trim() ?? '',
    );
  }

  function rightOptions(): string[] {
    return Array.from(document.body.querySelectorAll('.model-select__panel--models .model-select__option')).map(
      (node) => node.textContent?.replace('✓', '').replace(/[TIAV]+/g, '').trim() ?? '',
    );
  }

  async function openModelMenu(model: string) {
    const wrapper = mountWithModels(model);
    await flushPromises();
    await wrapper.find('.model-select__button').trigger('click');
    await flushPromises();
    return wrapper;
  }

  function hoverProvider(name: string) {
    const node = Array.from(document.body.querySelectorAll('.model-select__panel--providers .model-select__option'))
      .find((item) => item.textContent?.includes(name));
    node?.dispatchEvent(new MouseEvent('mouseenter'));
  }

  beforeEach(async () => {
    const api = await import('../../../api');
    (api.getFrontendConfig as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      model_slots: [
        { key: 'primary', value: 'gpt-4o@openai' },
        { key: 'lite', value: '' },
        { key: 'advanced', value: '' },
        { key: 'vision', value: '' },
      ],
      available_models: [
        { provider: 'openai', model: 'gpt-4o', input: ['text', 'image'] },
        { provider: 'openai', model: 'gpt-4o-mini', input: ['text'] },
        { provider: 'deepseek', model: 'deepseek-chat', input: ['text'] },
      ],
    });
  });

  it('左栏列「系统槽位」+ 供应商，右栏列该组下的模型', async () => {
    const wrapper = await openModelMenu('');
    const left = leftOptions();

    expect(left).toEqual(['自动', '系统槽位', 'openai', 'deepseek']);
    // 「自动」是直接选项，右栏不展开
    expect(rightOptions()).toEqual([]);

    hoverProvider('系统槽位');
    await flushPromises();
    expect(rightOptions()).toEqual(['主模型', '轻量模型', '高级模型', '视觉模型']);

    hoverProvider('openai');
    await flushPromises();
    expect(rightOptions()).toEqual(['gpt-4o', 'gpt-4o-mini']);

    hoverProvider('deepseek');
    await flushPromises();
    expect(rightOptions()).toEqual(['deepseek-chat']);

    wrapper.unmount();
  });

  it('打开时不自动高亮任何分组，仅选中项带 is-selected', async () => {
    const wrapper = await openModelMenu('');
    const leftNodes = () => Array.from(document.body.querySelectorAll('.model-select__panel--providers .model-select__option'));
    const autoNode = () => leftNodes().find((node) => node.textContent?.includes('自动'))!;
    const systemNode = () => leftNodes().find((node) => node.textContent?.includes('系统槽位'))!;

    expect(autoNode().classList.contains('is-selected')).toBe(true);
    expect(systemNode().classList.contains('is-selected')).toBe(false);
    expect(leftNodes().some((node) => node.classList.contains('is-active'))).toBe(false);
    // 可展开的分组条目始终带 ›，直接选项「自动」不带
    expect(autoNode().textContent).not.toContain('›');
    expect(systemNode().textContent).toContain('›');

    wrapper.unmount();
  });

  it('hover 分组后再 hover「自动」，右栏收起、不残留分组模型', async () => {
    const wrapper = await openModelMenu('');
    const leftNodes = () => Array.from(document.body.querySelectorAll('.model-select__panel--providers .model-select__option'));
    const autoNode = () => leftNodes().find((node) => node.textContent?.includes('自动'))!;

    const systemNode = () => leftNodes().find((node) => node.textContent?.includes('系统槽位'))!;

    hoverProvider('系统槽位');
    await flushPromises();
    expect(systemNode().classList.contains('is-active')).toBe(true);
    expect(rightOptions()).toEqual(['主模型', '轻量模型', '高级模型', '视觉模型']);

    autoNode().dispatchEvent(new MouseEvent('mouseenter'));
    await flushPromises();
    expect(systemNode().classList.contains('is-active')).toBe(false);
    expect(rightOptions()).toEqual([]);
    wrapper.unmount();
  });

  it('选中的分组显示 ✓，同时保留可展开的 ›', async () => {
    const wrapper = await openModelMenu('gpt-4o@openai');
    const openaiNode = Array.from(document.body.querySelectorAll('.model-select__panel--providers .model-select__option'))
      .find((node) => node.textContent?.includes('openai'))!;

    expect(openaiNode.classList.contains('is-selected')).toBe(true);
    expect(openaiNode.textContent).toContain('✓');
    expect(openaiNode.textContent).toContain('›');
    wrapper.unmount();
  });

  it('只渲染配置里给出的模型（没有硬编码条目），并显示模态徽标', async () => {
    const wrapper = await openModelMenu('');
    hoverProvider('openai');
    await flushPromises();

    const all = [...leftOptions(), ...rightOptions()];
    expect(all.some((label) => /claude|anthropic/i.test(label))).toBe(false);

    const badges = Array.from(document.body.querySelectorAll('.model-select__badge')).map(n => n.textContent?.trim());
    expect(badges).toEqual(['T', 'I', 'T']);

    wrapper.unmount();
  });

  it('点槽位直接选中 `primary@system` 并 emit 更新', async () => {
    const wrapper = await openModelMenu('');
    hoverProvider('系统槽位');
    await flushPromises();
    const slotBtn = Array.from(document.body.querySelectorAll('.model-select__panel--models .model-select__option'))
      .find((node) => node.textContent?.includes('主模型')) as HTMLElement;
    slotBtn.click();
    await flushPromises();

    expect(wrapper.find('.model-select__label-text').text()).toBe('主模型');
    wrapper.unmount();
  });

  it('回显：空串显示「自动」', async () => {
    const wrapper = mountPanel(createAgent({ model: '' }));
    await flushPromises();

    expect(wrapper.find('.model-select__button').text()).toBe('自动');
    wrapper.unmount();
  });

  it('回显：`primary@system` 显示「主模型」，不是空白也不是「自动」', async () => {
    const wrapper = mountPanel(createAgent({ model: 'primary@system' }));
    await flushPromises();

    expect(wrapper.find('.model-select__button').text()).toBe('主模型');
    wrapper.unmount();
  });

  it('回显：`gpt-4o@openai` 显示模型名与供应商标签', async () => {
    const wrapper = mountPanel(createAgent({ model: 'gpt-4o@openai' }));
    await flushPromises();

    expect(wrapper.find('.model-select__label-text').text()).toBe('gpt-4o');
    expect(wrapper.find('.model-select__label-tag').text()).toBe('openai');
    wrapper.unmount();
  });

  it('回显：失效值原样显示并标「已不可用」，不静默变空', async () => {
    const wrapper = mountPanel(createAgent({ model: 'gpt-5@removed' }));
    await flushPromises();

    expect(wrapper.find('.model-select__label-text').text()).toBe('gpt-5');
    expect(wrapper.find('.model-select__label-tag').text()).toBe('removed');
    expect(wrapper.find('.model-select__button').text()).toContain('已不可用');
    wrapper.unmount();
  });
});
