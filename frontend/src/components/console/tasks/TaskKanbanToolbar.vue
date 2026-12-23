<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AgentInfo, AgentTaskPriority, TaskFolder } from '../../../types';
import type { TaskBoardFilters, TaskScope } from '../../../utils/taskBoard';
import { displayName } from '../../../utils';

/**
 * #558 T7：看板顶部工具栏。
 *
 * 左边：当前目录面包屑（可点回上级）+ 范围汇总「共 N 个 · 未完成 M 个」；
 * 右边：关键词 / 成员 / 优先级 / 「显示已取消」开关（step1 §4.2）。
 *
 * 纯受控组件：不改内部状态，一切通过 `update:*` 事件上抛，筛选口径由容器的
 * `buildTaskBoardView` 统一计算（避免组件各自算一份导致列头数字和卡片对不上）。
 */
const props = defineProps<{
  /** 当前选中目录的路径（根 → 目标）；系统视图为空数组。 */
  breadcrumb: TaskFolder[];
  scope: TaskScope;
  summary: { total: number; active: number };
  filters: TaskBoardFilters;
  agents: AgentInfo[];
  showCancelled: boolean;
}>();

const emit = defineEmits<{
  'update:filters': [filters: TaskBoardFilters];
  'update:showCancelled': [value: boolean];
  'select-folder': [folderId: number | null];
  'create-task': [];
}>();

const { t } = useI18n();

const keyword = computed(() => props.filters.keyword ?? '');
const memberId = computed(() => props.filters.memberId ?? null);
const priority = computed(() => props.filters.priority ?? 'ALL');

/** 成员筛选选项：只收 id 有效的 agent（id 缺失的展示项放不进 `<option value>`）。 */
const memberOptions = computed(() => props.agents
  .filter((agent) => typeof agent.id === 'number' && Number.isFinite(agent.id) && agent.id > 0)
  .map((agent) => ({ id: agent.id as number, label: displayName(agent) })));

const scopeLabel = computed(() => {
  if (props.scope === 'all') {
    return t('taskFolder.allTasks');
  }
  if (props.scope === 'unfiled') {
    return t('taskFolder.unfiled');
  }
  return props.breadcrumb[props.breadcrumb.length - 1]?.name ?? '';
});

function patchFilters(patch: Partial<TaskBoardFilters>): void {
  emit('update:filters', { ...props.filters, ...patch });
}

function handleKeyword(event: Event): void {
  patchFilters({ keyword: (event.target as HTMLInputElement).value });
}

function handleMember(event: Event): void {
  const raw = (event.target as HTMLSelectElement).value;
  patchFilters({ memberId: raw === '' ? null : Number(raw) });
}

function handlePriority(event: Event): void {
  patchFilters({ priority: (event.target as HTMLSelectElement).value as AgentTaskPriority | 'ALL' });
}

function handleShowCancelled(event: Event): void {
  emit('update:showCancelled', (event.target as HTMLInputElement).checked);
}

/** 面包屑：点第 i 段回到那段目录；点「全部任务」回到 all。 */
function selectCrumb(index: number): void {
  emit('select-folder', props.breadcrumb[index]?.id ?? null);
}
</script>

<template>
  <div class="task-kanban-toolbar" data-testid="task-kanban-toolbar">
    <div class="task-kanban-toolbar__left">
      <slot name="leading"></slot>
      <nav class="task-kanban-toolbar__crumbs" :aria-label="t('taskBoard.crumbsLabel')">
        <template v-if="breadcrumb.length > 0">
          <button
            type="button"
            class="task-kanban-toolbar__crumb task-kanban-toolbar__crumb--root"
            data-testid="task-kanban-crumb-all"
            @click="emit('select-folder', null)"
          >
            {{ t('taskFolder.allTasks') }}
          </button>
          <template v-for="(folder, index) in breadcrumb" :key="folder.id">
            <span class="task-kanban-toolbar__sep" aria-hidden="true">/</span>
            <button
              type="button"
              class="task-kanban-toolbar__crumb"
              :class="{ 'is-current': index === breadcrumb.length - 1 }"
              :data-testid="`task-kanban-crumb-${folder.id}`"
              @click="selectCrumb(index)"
            >
              {{ folder.name }}
            </button>
          </template>
        </template>
        <span v-else class="task-kanban-toolbar__crumb is-current">{{ scopeLabel }}</span>
      </nav>
      <span class="task-kanban-toolbar__summary" data-testid="task-kanban-summary">
        {{ t('taskBoard.summary', { total: summary.total, active: summary.active }) }}
      </span>
    </div>

    <div class="task-kanban-toolbar__right">
      <input
        class="task-kanban-toolbar__search"
        type="search"
        :value="keyword"
        :placeholder="t('taskBoard.searchPlaceholder')"
        :aria-label="t('taskBoard.searchPlaceholder')"
        data-testid="task-kanban-search"
        @input="handleKeyword"
      />
      <select
        class="task-kanban-toolbar__select"
        :value="memberId === null ? '' : String(memberId)"
        :aria-label="t('taskBoard.memberFilterLabel')"
        data-testid="task-kanban-member-filter"
        @change="handleMember"
      >
        <option value="">{{ t('taskBoard.memberFilterAll') }}</option>
        <option v-for="member in memberOptions" :key="member.id" :value="String(member.id)">
          {{ member.label }}
        </option>
      </select>
      <select
        class="task-kanban-toolbar__select"
        :value="priority"
        :aria-label="t('taskBoard.priorityFilterLabel')"
        data-testid="task-kanban-priority-filter"
        @change="handlePriority"
      >
        <option value="ALL">{{ t('taskBoard.priorityFilterAll') }}</option>
        <option value="HIGH">{{ t('taskBoard.priority.HIGH') }}</option>
        <option value="NORMAL">{{ t('taskBoard.priority.NORMAL') }}</option>
        <option value="LOW">{{ t('taskBoard.priority.LOW') }}</option>
      </select>
      <label class="task-kanban-toolbar__toggle">
        <input
          type="checkbox"
          :checked="showCancelled"
          data-testid="task-kanban-show-cancelled"
          @change="handleShowCancelled"
        />
        <span>{{ t('taskBoard.showCancelled') }}</span>
      </label>
      <button
        type="button"
        class="task-kanban-toolbar__create-btn"
        data-testid="task-kanban-create-btn"
        @click="emit('create-task')"
      >
        + {{ t('agent.taskCreateButton') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.task-kanban-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  padding: 0 0 8px;
  border-bottom: 1px solid var(--panel-border);
  flex: 0 0 auto;
}

.task-kanban-toolbar__left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.task-kanban-toolbar__crumbs {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.task-kanban-toolbar__crumb {
  padding: 2px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.8rem;
  font-weight: 500;
  cursor: pointer;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-kanban-toolbar__crumb:hover {
  background: var(--surface-pill);
  color: var(--text-strong);
}

.task-kanban-toolbar__crumb.is-current {
  color: var(--text-strong);
  font-weight: 600;
  cursor: default;
}

.task-kanban-toolbar__crumb--root {
  color: var(--text-secondary);
}

.task-kanban-toolbar__sep {
  color: var(--muted);
  font-size: 0.76rem;
}

.task-kanban-toolbar__summary {
  color: var(--muted);
  font-size: 0.76rem;
  white-space: nowrap;
}

.task-kanban-toolbar__right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.task-kanban-toolbar__search {
  width: 164px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--panel-border);
  border-radius: 6px;
  background: var(--surface-pill);
  color: var(--text-strong);
  font-size: 0.75rem;
}

.task-kanban-toolbar__search:focus {
  outline: none;
  border-color: var(--panel-border-strong);
}

.task-kanban-toolbar__select {
  height: 28px;
  padding: 0 6px;
  border: 1px solid var(--panel-border);
  border-radius: 6px;
  background: var(--surface-pill);
  color: var(--text-secondary);
  font-size: 0.75rem;
}

.task-kanban-toolbar__toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--text-secondary);
  font-size: 0.75rem;
  cursor: pointer;
  white-space: nowrap;
}

.task-kanban-toolbar__toggle input {
  accent-color: var(--accent);
  cursor: pointer;
}

.task-kanban-toolbar__create-btn {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--state-info);
  border-radius: 7px;
  background: var(--surface-panel);
  color: var(--state-info);
  font-size: 0.75rem;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}

.task-kanban-toolbar__create-btn:hover {
  border-color: var(--state-info);
  background: color-mix(in srgb, var(--state-info) 10%, var(--surface-panel) 90%);
}
</style>
