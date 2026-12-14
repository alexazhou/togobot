import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import TaskFolderSidebar from '../TaskFolderSidebar.vue';
import i18n from '../../../../i18n';
import type { TaskFolder, TaskFolderTaskCounts } from '../../../../types';

const TEAM_ID = 7;

function folder(id: number, name: string, parentId: number | null): TaskFolder {
  return {
    id,
    team_id: TEAM_ID,
    name,
    parent_id: parentId,
    created_at: null,
    updated_at: null,
  };
}

/**
 * 夹具层级：
 *   1 版本 0.7            (depth 0)
 *   ├─ 2 前端             (depth 1)
 *   │   └─ 4 前端-回归     (depth 2)
 *   └─ 3 后端             (depth 1)
 *   5 独立                (depth 0)
 */
function folders(): TaskFolder[] {
  return [
    folder(1, '版本 0.7', null),
    folder(2, '前端', 1),
    folder(3, '后端', 1),
    folder(4, '前端-回归', 2),
    folder(5, '独立', null),
  ];
}

function counts(): TaskFolderTaskCounts[] {
  return [
    { folder_id: 1, task_count: 12, active_count: 5 },
    { folder_id: 2, task_count: 7, active_count: 3 },
    { folder_id: 3, task_count: 5, active_count: 2 },
    { folder_id: 4, task_count: 4, active_count: 3 },
    { folder_id: 5, task_count: 0, active_count: 0 },
  ];
}

function mountSidebar(overrides: Partial<{
  folders: TaskFolder[];
  counts: TaskFolderTaskCounts[];
  scope: 'all' | 'unfiled' | number;
  systemCounts: { all: number | null; unfiled: number | null } | null;
}> = {}) {
  return mount(TaskFolderSidebar, {
    props: {
      folders: overrides.folders ?? folders(),
      counts: overrides.counts ?? counts(),
      scope: overrides.scope ?? 'all',
      systemCounts: 'systemCounts' in overrides
        ? overrides.systemCounts
        : { all: 9, unfiled: 2 },
    },
    global: {
      plugins: [i18n],
      // ModalDialog 用 Teleport to body：stub 掉之后弹窗内容仍留在 wrapper 里，便于断言。
      stubs: { teleport: true },
    },
  });
}

/** 构造一个带 `text/plain` 载荷的拖拽事件（jsdom 没有 DragEvent/DataTransfer 实现）。 */
function dragEvent(type: string, payload: string | null): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const types = payload === null ? [] : ['text/plain'];
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types,
      getData: () => payload ?? '',
      dropEffect: 'none',
    },
  });
  return event;
}

describe('TaskFolderSidebar · 渲染', () => {
  it('按 buildFolderForest 的顺序渲染目录树，父子顺序与 id 升序一致', () => {
    const wrapper = mountSidebar();
    const names = wrapper.findAll('.folder-node__label').map((node) => node.text());
    expect(names).toEqual(['版本 0.7', '前端', '前端-回归', '后端', '独立']);
  });

  it('缩进由 node.depth 决定：根级 0px，二级 14px，三级 28px', () => {
    const wrapper = mountSidebar();
    const rowOf = (id: number) => wrapper.find(`[data-folder-id="${id}"] > .folder-node__row`).attributes('style') ?? '';
    expect(rowOf(1)).toContain('padding-left: 0px');
    expect(rowOf(2)).toContain('padding-left: 14px');
    expect(rowOf(4)).toContain('padding-left: 28px');
  });

  it('目录徽标读 counts.task_count，0 时弱化，counts 缺失时显示「—」而不是 0', () => {
    const wrapper = mountSidebar({
      counts: [
        { folder_id: 1, task_count: 12, active_count: 5 },
        // 故意不给 2/3/4 的计数
        { folder_id: 5, task_count: 0, active_count: 0 },
      ],
    });
    const badge1 = wrapper.find('[data-testid="folder-badge-1"]');
    expect(badge1.text()).toBe('12');
    expect(badge1.classes()).not.toContain('is-zero');

    const badge5 = wrapper.find('[data-testid="folder-badge-5"]');
    expect(badge5.text()).toBe('0');
    expect(badge5.classes()).toContain('is-zero');

    const badge2 = wrapper.find('[data-testid="folder-badge-2"]');
    expect(badge2.text()).toBe('—');
    expect(badge2.classes()).toContain('is-unknown');
  });

  it('系统视图默认「全部任务」（根目录）选中，不单独显示「未归类」', async () => {
    const wrapper = mountSidebar({ scope: 'all' });
    expect(wrapper.find('[data-testid="scope-all"]').classes()).toContain('is-selected');
    expect(wrapper.find('[data-testid="scope-unfiled"]').exists()).toBe(false);
    await wrapper.find('[data-testid="scope-all"]').trigger('click');
    expect(wrapper.emitted('update:scope')).toEqual([['all']]);
  });

  it('点目录名 emit update:scope 为该目录 id，并高亮该行', async () => {
    const wrapper = mountSidebar({ scope: 2 });
    expect(wrapper.find('[data-testid="folder-label-2"]').classes()).toContain('is-selected');
    await wrapper.find('[data-testid="folder-label-3"]').trigger('click');
    expect(wrapper.emitted('update:scope')).toEqual([[3]]);
  });

  it('折叠后子项不渲染，再点一次恢复', async () => {
    const wrapper = mountSidebar();
    expect(wrapper.find('[data-folder-id="2"]').exists()).toBe(true);

    await wrapper.find('[data-testid="folder-toggle-1"]').trigger('click');
    expect(wrapper.find('[data-folder-id="2"]').exists()).toBe(false);
    expect(wrapper.find('[data-folder-id="3"]').exists()).toBe(false);
    // 折叠父级不影响同级根目录
    expect(wrapper.find('[data-folder-id="5"]').exists()).toBe(true);

    await wrapper.find('[data-testid="folder-toggle-1"]').trigger('click');
    expect(wrapper.find('[data-folder-id="2"]').exists()).toBe(true);
  });

  it('没有自定义目录时显示空态提示', () => {
    const wrapper = mountSidebar({ folders: [], counts: [] });
    expect(wrapper.find('[data-testid="folder-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="folder-tree"]').findAll('.folder-node')).toHaveLength(0);
  });

  it('系统视图徽标缺失时显示「—」并在 title 上标注降级', () => {
    const wrapper = mountSidebar({ systemCounts: null });
    const all = wrapper.find('[data-testid="scope-all-badge"]');
    expect(all.text()).toBe('—');
    expect(all.classes()).toContain('is-unknown');
    expect(all.attributes('title')).toBeTruthy();
  });
});

describe('TaskFolderSidebar · 新建与重命名', () => {
  it('根级 ＋ 打开输入行，回车提交 emit create-folder（parentId 为 null）', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-create-root"]').trigger('click');
    const input = wrapper.find('[data-testid="folder-root-input"]');
    expect(input.exists()).toBe(true);

    await input.setValue('新目录');
    await input.trigger('keydown.enter');
    expect(wrapper.emitted('create-folder')).toEqual([[{ name: '新目录', parentId: null }]]);
    // 提交后输入行收起
    expect(wrapper.find('[data-testid="folder-root-draft"]').exists()).toBe(false);
  });

  it('在目录下「新建子目录」emit create-folder 且 parentId 为该目录', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-new-sub-2"]').trigger('click');
    const input = wrapper.find('[data-testid="folder-subfolder-input"]');
    expect(input.exists()).toBe(true);

    await input.setValue('前端-冒烟');
    await wrapper.find('[data-testid="folder-subfolder-submit"]').trigger('click');
    expect(wrapper.emitted('create-folder')).toEqual([[{ name: '前端-冒烟', parentId: 2 }]]);
  });

  it('同级重名时不 emit，并给出冲突提示', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-create-root"]').trigger('click');
    const input = wrapper.find('[data-testid="folder-root-input"]');
    await input.setValue('独立');
    await input.trigger('keydown.enter');

    expect(wrapper.emitted('create-folder')).toBeUndefined();
    expect(wrapper.find('[data-testid="folder-root-error"]').text()).toContain('同名');
  });

  it('空名称不 emit，并给出必填提示', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-create-root"]').trigger('click');
    const input = wrapper.find('[data-testid="folder-root-input"]');
    await input.setValue('   ');
    await input.trigger('keydown.enter');

    expect(wrapper.emitted('create-folder')).toBeUndefined();
    expect(wrapper.find('[data-testid="folder-root-error"]').text()).toContain('不能为空');
  });

  it('超过 4 层时拒绝新建子目录（第 4 层的节点不能再建）', async () => {
    // depth 0/1/2/3 四层；在最深一层再新建就是第 5 层
    const deep: TaskFolder[] = [
      folder(11, 'L1', null),
      folder(12, 'L2', 11),
      folder(13, 'L3', 12),
      folder(14, 'L4', 13),
    ];
    const wrapper = mountSidebar({ folders: deep, counts: [] });
    await wrapper.find('[data-testid="folder-new-sub-14"]').trigger('click');
    const input = wrapper.find('[data-testid="folder-subfolder-input"]');
    await input.setValue('L5');
    await input.trigger('keydown.enter');

    expect(wrapper.emitted('create-folder')).toBeUndefined();
    expect(wrapper.find('[data-testid="folder-subfolder-error"]').text()).toContain('4 层');
  });

  it('重命名行内编辑：回车 emit rename-folder，Esc 取消不发事件', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-rename-2"]').trigger('click');
    const input = wrapper.find('[data-testid="folder-rename-input"]');
    expect((input.element as HTMLInputElement).value).toBe('前端');

    await input.setValue('前端组');
    await input.trigger('keydown.enter');
    expect(wrapper.emitted('rename-folder')).toEqual([[{ folderId: 2, name: '前端组' }]]);

    await wrapper.find('[data-testid="folder-rename-3"]').trigger('click');
    const input2 = wrapper.find('[data-testid="folder-rename-input"]');
    await input2.setValue('后端组');
    await input2.trigger('keydown.esc');
    expect(wrapper.emitted('rename-folder')).toHaveLength(1);
  });
});

describe('TaskFolderSidebar · 删除确认', () => {
  it('确认框给出准确的子目录数与任务数（不含自身、含终态）', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-delete-1"]').trigger('click');

    const body = wrapper.find('[data-testid="delete-confirm-body"]').text();
    // 子树 {1,2,3,4} → 子目录 3 个；task_count 12（含 DONE/CANCELLED）
    expect(body).toContain('3 个子目录');
    expect(body).toContain('12 条任务');
    expect(wrapper.find('[data-testid="delete-confirm"]').attributes('disabled')).toBeUndefined();

    await wrapper.find('[data-testid="delete-confirm"]').trigger('click');
    expect(wrapper.emitted('delete-folder')).toEqual([[{ folderId: 1 }]]);
  });

  it('叶子目录的子目录数为 0', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-delete-4"]').trigger('click');
    expect(wrapper.find('[data-testid="delete-confirm-body"]').text()).toContain('0 个子目录');
  });

  it('任务数拿不到时不显示 0，写「暂不可用」并禁用确认按钮', async () => {
    const wrapper = mountSidebar({
      counts: [{ folder_id: 5, task_count: 0, active_count: 0 }],
    });
    await wrapper.find('[data-testid="folder-delete-1"]').trigger('click');

    const body = wrapper.find('[data-testid="delete-confirm-body"]').text();
    expect(body).toContain('暂不可用');
    expect(body).not.toContain('0 条任务');
    expect(wrapper.find('[data-testid="delete-confirm"]').attributes('disabled')).toBeDefined();

    await wrapper.find('[data-testid="delete-confirm"]').trigger('click');
    expect(wrapper.emitted('delete-folder')).toBeUndefined();
  });

  it('取消关闭确认框且不发事件', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-delete-1"]').trigger('click');
    await wrapper.find('[data-testid="delete-cancel"]').trigger('click');
    expect(wrapper.find('[data-testid="delete-confirm-body"]').exists()).toBe(false);
    expect(wrapper.emitted('delete-folder')).toBeUndefined();
  });
});

describe('TaskFolderSidebar · 移动防成环', () => {
  it('可选目标排除自身与全部后代', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-move-1"]').trigger('click');

    // 1 的子树是 {1,2,3,4}，只剩 5 可选
    expect(wrapper.find('[data-testid="move-target-5"]').exists()).toBe(true);
    for (const blockedId of [1, 2, 3, 4]) {
      expect(wrapper.find(`[data-testid="move-target-${blockedId}"]`).exists()).toBe(false);
    }
    // 根级始终可选
    expect(wrapper.find('[data-testid="move-target-root"]').exists()).toBe(true);
  });

  it('移动到根级：选中后点确认才 emit parentId 为 null', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-move-4"]').trigger('click');
    expect(wrapper.find('[data-testid="move-confirm"]').attributes('disabled')).toBeDefined();
    await wrapper.find('[data-testid="move-target-root"]').trigger('click');
    expect(wrapper.emitted('move-folder')).toBeUndefined();
    expect(wrapper.find('[data-testid="move-target-root"]').classes()).toContain('is-selected');
    await wrapper.find('[data-testid="move-confirm"]').trigger('click');
    expect(wrapper.emitted('move-folder')).toEqual([[{ folderId: 4, parentId: null }]]);
  });

  it('移动到另一个目录：选中后点确认才 emit 该目录 id', async () => {
    const wrapper = mountSidebar();
    await wrapper.find('[data-testid="folder-move-2"]').trigger('click');
    // 2 的子树是 {2,4}；3、5 可选
    expect(wrapper.find('[data-testid="move-target-3"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="move-target-4"]').exists()).toBe(false);
    await wrapper.find('[data-testid="move-target-3"]').trigger('click');
    expect(wrapper.emitted('move-folder')).toBeUndefined();
    await wrapper.find('[data-testid="move-confirm"]').trigger('click');
    expect(wrapper.emitted('move-folder')).toEqual([[{ folderId: 2, parentId: 3 }]]);
  });
});

describe('TaskFolderSidebar · 拖拽落点', () => {
  it('拖到目录节点 emit drop-task（folderId 为该目录）', async () => {
    const wrapper = mountSidebar();
    const row = wrapper.find('[data-folder-id="2"] > .folder-node__row');
    row.element.dispatchEvent(dragEvent('dragover', '42'));
    row.element.dispatchEvent(dragEvent('drop', '42'));

    expect(wrapper.emitted('drop-task')).toEqual([[{ taskId: 42, folderId: 2 }]]);
  });

  it('拖到「全部任务」（根目录）emit drop-task 且 folderId 为 null', async () => {
    const wrapper = mountSidebar();
    const root = wrapper.find('[data-testid="scope-all"]');
    root.element.dispatchEvent(dragEvent('dragover', '7'));
    root.element.dispatchEvent(dragEvent('drop', '7'));

    expect(wrapper.emitted('drop-task')).toEqual([[{ taskId: 7, folderId: null }]]);
  });

  it('非法 payload（空串 / 非数字 / 负数 / 小数）一律忽略，不发事件', async () => {
    const wrapper = mountSidebar();
    const row = wrapper.find('[data-folder-id="2"] > .folder-node__row');
    for (const payload of ['', '  ', 'abc', '-3', '0', '1.5', 'NaN']) {
      row.element.dispatchEvent(dragEvent('dragover', payload));
      row.element.dispatchEvent(dragEvent('drop', payload));
    }
    expect(wrapper.emitted('drop-task')).toBeUndefined();
  });

  it('不带 text/plain 的拖拽不高亮也不 emit', async () => {
    const wrapper = mountSidebar();
    const row = wrapper.find('[data-folder-id="2"] > .folder-node__row');
    row.element.dispatchEvent(dragEvent('dragover', null));
    await wrapper.vm.$nextTick();
    expect(row.classes()).not.toContain('is-drop-target');

    row.element.dispatchEvent(dragEvent('drop', null));
    expect(wrapper.emitted('drop-task')).toBeUndefined();
  });

  it('dragover 后落点高亮，dragleave 取消高亮', async () => {
    const wrapper = mountSidebar();
    const row = wrapper.find('[data-folder-id="2"] > .folder-node__row');
    row.element.dispatchEvent(dragEvent('dragover', '42'));
    await wrapper.vm.$nextTick();
    expect(row.classes()).toContain('is-drop-target');

    row.element.dispatchEvent(dragEvent('dragleave', '42'));
    await wrapper.vm.$nextTick();
    expect(row.classes()).not.toContain('is-drop-target');
  });
});
