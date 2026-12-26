<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { getTaskDetail, getTeamTasks } from '../../api';
import { getAgentAvatarUrl } from '../../avatar';
import { useTeamAgents } from '../../realtime/selectors';
import { displayName } from '../../utils';
import { applyTaskBoardFilters } from '../../utils/taskBoard';
import type { AgentTask } from '../../types';
import { useKeyboardViewport } from '../composables/useKeyboardViewport';
import { useMobileBack } from '../composables/useMobileBack';
import { useMobileRuntime } from '../composables/useMobileRuntime';
import { usePullToRefresh } from '../composables/usePullToRefresh';
import MobilePullRefresh from '../components/MobilePullRefresh.vue';
import MobileThemeButton from '../components/MobileThemeButton.vue';
import MobileTaskCreatePage from '../components/tasks/MobileTaskCreatePage.vue';
import MobileTaskDetailPanel from '../components/tasks/MobileTaskDetailPanel.vue';
import MobileTaskRow from '../components/tasks/MobileTaskRow.vue';
import {
  FETCH_LIMIT,
  PAGE_STEP,
  TASK_SCOPE_FILTERS,
  filterTasksByScope,
  maybeTruncated,
  nextVisibleCount,
  normalizeTaskScopeFilter,
  remainingCount,
  sortTasksByScope,
  taskOwnerName,
  taskScopeCounts,
  visibleSlice,
  type TaskScopeFilter,
} from '../components/tasks/taskView';

/**
 * 手机端「任务」tab（#492 第三个 tab，#502 补列表可用性与详情）。
 *
 * 数据全部复用 PC 同一套接口（`GET /teams/{id}/tasks.json`、`GET /tasks/{id}.json`），
 * 不新增接口；状态文案复用 `agent.taskStatus.*`，不新造中文。
 *
 * #764 起这一页多一个写入口：头部「＋」打开「新建任务」独立页（`MobileTaskCreatePage`，字段与 PC
 * `AgentTaskCreateModal` 对齐，提交走的也是 PC 同一个 `POST /teams/{id}/tasks/create.json`）。
 * 创建成功后把返回的任务并进本地列表并跳到它的详情——与 PC 看板「建完就选中新任务」一致；
 * 其余写操作（详情里的状态流转/评论）不在这里，见 #762。
 *
 * 列表与详情是**同一条路由链上的两级**：`/tasks` 与 `/tasks/:taskId`，两条路由共用本组件，
 * `taskId` 由路由 prop 传入。详情走路由而不是页内 query，是因为「详情隐藏底部 tab」只能通过
 * `route.meta.hideTabBar` 表达（`MobileApp.vue` 只认这一个通道）。
 */
const props = defineProps<{ taskId?: number }>();

const { t } = useI18n();
const router = useRouter();
const route = useRoute();
const { teamId } = useMobileRuntime();
const agents = useTeamAgents(teamId);

const tasks = ref<AgentTask[]>([]);
const loading = ref(false);
const failed = ref(false);

/**
 * 当前列表显示多少条，用于「显示更多」分批渲染（不丢项、不重复）。
 * 换分组（chip）时归零。
 */
const visibleCount = ref(PAGE_STEP);

const agentNameById = computed(() => {
  const map = new Map<number, string>();
  for (const agent of agents.value) {
    if (typeof agent.id === 'number') {
      map.set(agent.id, displayName(agent));
    }
  }
  return map;
});

/** 头像按 **原始 name** 取（`getAgentAvatarUrl` 的哈希规则用 name，不是展示名）。 */
const agentKeyById = computed(() => {
  const map = new Map<number, string>();
  for (const agent of agents.value) {
    if (typeof agent.id === 'number' && agent.name) {
      map.set(agent.id, agent.name);
    }
  }
  return map;
});

/**
 * 当前分组档（= PC 任务看板的分组列）。**放在路由 query 里**，不放组件内部 state：
 * 详情是另一条路由记录（`/tasks/:taskId`），组件实例会被重建；只有 query 才能
 * 「进详情 → 返回」后原样恢复分组。query 不改变 `router.ts` 的任何路由条目。
 */
const activeFilter = computed<TaskScopeFilter>(() => normalizeTaskScopeFilter(route.query.filter));

function normalizeSearchQuery(raw: unknown): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : '';
}

const searchQuery = ref(normalizeSearchQuery(route.query.q));
const searchOpen = ref(searchQuery.value.trim() !== '');
const searchInputRef = useTemplateRef<HTMLInputElement>('searchInputRef');

watch(
  () => route.query.q,
  (next) => {
    const normalized = normalizeSearchQuery(next);
    if (normalized !== searchQuery.value) {
      searchQuery.value = normalized;
    }
    if (normalized.trim() !== '') {
      searchOpen.value = true;
    }
  },
);

const searchedTasks = computed(() => applyTaskBoardFilters(tasks.value, { keyword: searchQuery.value }));
const filterCounts = computed(() => taskScopeCounts(searchedTasks.value));

/**
 * 列表 = 搜索过滤 + 当前分组过滤 + 分组内排序。
 *
 * 搜索口径复用 PC `applyTaskBoardFilters`（标题子串大小写不敏感，或 `#id` / 纯数字精确匹配 id）；
 * 分组与排序都复用 `utils/taskBoard`（PC 看板同一份实现）：列归属 8 个状态 → 5 列，
 * 列内排序 `sortColumnTasks`（待开始按优先级 + 创建时间，其余按更新时间倒序）；
 * 「全部任务」按 PC 列序拼接。手机端不另算一套，否则「同一任务 PC 在这列、手机在另一列」查不出来。
 */
const filteredTasks = computed(() => filterTasksByScope(searchedTasks.value, activeFilter.value));
const sortedTasks = computed(() => sortTasksByScope(filteredTasks.value, activeFilter.value));
const visibleTasks = computed(() => visibleSlice(sortedTasks.value, visibleCount.value));
const remainingTasks = computed(() => remainingCount(sortedTasks.value, visibleCount.value));

/** 是否疑似被后端 limit 截断（拿满即视为「可能还有更早的任务」）。 */
const truncated = computed(() => maybeTruncated(tasks.value.length, FETCH_LIMIT));

const selectedTaskId = computed<number | null>(() => {
  const id = props.taskId;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
});

const detail = ref<AgentTask | null>(null);
const detailLoading = ref(false);
const detailError = ref('');

/**
 * 列表快照：详情接口未返回（或失败）时垫屏用。
 *
 * 必须是 computed 而不是在 `loadDetail` 里取一次——深链场景下详情 watch 在 setup 期就触发，
 * 那时列表还在路上；取一次会拿到 null，导致「详情失败」时只剩一行报错、没有内容可看。
 */
const listSnapshot = computed<AgentTask | null>(() => {
  const id = selectedTaskId.value;
  if (id === null) {
    return null;
  }
  return tasks.value.find((item) => item.id === id) ?? null;
});

const viewTask = computed<AgentTask | null>(() => detail.value ?? listSnapshot.value);

function resetPaging(): void {
  visibleCount.value = PAGE_STEP;
}

const SCROLL_LOAD_THRESHOLD = 120;

function showMore(): void {
  visibleCount.value = nextVisibleCount(visibleCount.value, sortedTasks.value.length);
}

function handleScroll(): void {
  if (remainingTasks.value <= 0) {
    return;
  }
  const el = containerRef.value;
  if (!el) {
    return;
  }
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_LOAD_THRESHOLD) {
    showMore();
  }
}

async function load(): Promise<void> {
  if (teamId.value === null) {
    return;
  }
  loading.value = true;
  failed.value = false;
  resetPaging();
  try {
    tasks.value = await getTeamTasks(teamId.value, true, FETCH_LIMIT);
  } catch (error) {
    failed.value = true;
    tasks.value = [];
    console.error('[mobile][tasks] load failed', error);
  } finally {
    loading.value = false;
  }
}

/**
 * 详情加载：先用列表快照垫屏（避免空白/一直 loading），再换成详情接口结果。
 * 失败时保留快照 + 一行提示（`agent.taskDetailLoadFailed`，与 PC 同一句）。
 */
async function loadDetail(id: number): Promise<void> {
  detailLoading.value = true;
  detailError.value = '';
  detail.value = null;
  try {
    const fresh = await getTaskDetail(id);
    if (selectedTaskId.value === id) {
      detail.value = fresh;
    }
  } catch (error) {
    console.error('[mobile][tasks] detail load failed', error);
    if (selectedTaskId.value === id) {
      detailError.value = t('agent.taskDetailLoadFailed');
    }
  } finally {
    if (selectedTaskId.value === id) {
      detailLoading.value = false;
    }
  }
}

/**
 * 下拉刷新（#523）：触发的是页面既有的 `load`（同一份 `getTeamTasks` + 重置分批游标），
 * 不新造接口；失败重试按钮与筛选 chip 一条都不动。
 */
const { containerRef, distance, armed, refreshing, pulling, justRefreshed, threshold } = usePullToRefresh({
  onRefresh: load,
  threshold: 64,
  maxPull: 96,
});

onMounted(load);

watch(teamId, () => {
  tasks.value = [];
  void load();
});

watch(selectedTaskId, (id) => {
  if (id === null) {
    detail.value = null;
    detailError.value = '';
    detailLoading.value = false;
    return;
  }
  void loadDetail(id);
}, { immediate: true });

// 换档等于换一份列表：分批计数必须归零，否则「新档 3 条」会沿用上一档的 30 条游标（看不出问题，
// 但一旦某档超过一屏就会漏掉「显示更多」）。读屏与视觉上的选中态由 chip 的 aria-pressed 表达。
watch(activeFilter, () => {
  resetPaging();
});

const closeDetail = useMobileBack({ name: 'mobile-tasks' });

/**
 * #570：详情里改了「所属目录」后，把新快照同时写回「详情」与「列表」两份状态 ——
 * 列表侧不重拉接口（`moveTaskToFolder` 已返回最新任务），避免返回列表时还是旧目录。
 */
function applyTaskUpdate(updated: AgentTask): void {
  detail.value = updated;
  tasks.value = tasks.value.map((item) => (item.id === updated.id ? { ...item, ...updated } : item));
}

function openTask(task: AgentTask): void {
  void router.push({ name: 'mobile-task-detail', params: { taskId: String(task.id) } });
}

/**
 * #764：新建任务独立页的开关。它与详情一样是「同一页里的下一级」，不再另开一条路由——
 * 创建页没有可深链的状态，路由里也没有它该占的路径。
 */
const createOpen = ref(false);

function openCreate(): void {
  createOpen.value = true;
}

/**
 * 创建成功（对齐 PC 看板 `handleTaskCreated`）：关掉创建页 → 把新任务并进本地列表 → 跳到它的详情。
 *
 * 列表侧不重拉接口：`createTask` 已经回了完整任务（PC 也是拿这一个快照 `setTeamTasks([task, ...])`）；
 * 清单排序/分组是 computed 重算的，插进 `tasks` 即可落到正确分组，返回列表时也看得到它。
 */
function onTaskCreated(task: AgentTask): void {
  createOpen.value = false;
  tasks.value = [task, ...tasks.value.filter((item) => item.id !== task.id)];
  resetPaging();
  void router.push({ name: 'mobile-task-detail', params: { taskId: String(task.id) } });
}

function ownerLabel(task: AgentTask): string {
  return taskOwnerName(task, agentNameById.value);
}

/** 负责人头像：优先进详情接口给的持棒人，其次执行人；取不到原始 name 就不渲染头像。 */
function avatarOf(task: AgentTask): string {
  const id = task.current_owner_id ?? task.assignee_id;
  if (typeof id !== 'number') {
    return '';
  }
  const name = agentKeyById.value.get(id);
  return name ? getAgentAvatarUrl(name) : '';
}

/** chip 文案：`all` 复用 `agent.taskFilterAll`；其余分组直接用 PC 看板列名 `taskBoard.column.<key>`。 */
function filterLabel(filter: TaskScopeFilter): string {
  if (filter === 'all') {
    return t('agent.taskFilterAll');
  }
  return t(`taskBoard.column.${filter}`);
}

function buildTasksQuery(filter: TaskScopeFilter, keyword: string): Record<string, string> {
  const query: Record<string, string> = {};
  if (filter !== 'all') {
    query.filter = filter;
  }
  if (keyword.trim() !== '') {
    query.q = keyword;
  }
  return query;
}

watch(searchQuery, (next) => {
  resetPaging();
  const nextQuery = buildTasksQuery(activeFilter.value, next);
  const currentQ = normalizeSearchQuery(route.query.q);
  if ((nextQuery.q ?? '') === currentQ) {
    return;
  }
  void router.replace({
    name: 'mobile-tasks',
    query: nextQuery,
  });
});

function openSearch(): void {
  searchOpen.value = true;
  void nextTick(() => {
    searchInputRef.value?.focus();
  });
}

function closeSearch(): void {
  searchQuery.value = '';
  searchOpen.value = false;
}

/**
 * 切档写进 query：`all` 不留参数（地址干净），其余写 `?filter=`。
 * 用 `replace` 而不是 `push`——用户点分组不该在返回栈里堆一层，「返回」仍是一次回上一页。
 */
function selectFilter(filter: TaskScopeFilter): void {
  if (filter === activeFilter.value) {
    return;
  }
  void router.replace({
    name: 'mobile-tasks',
    query: buildTasksQuery(filter, searchQuery.value),
  });
}
  useKeyboardViewport(useTemplateRef<HTMLElement>('pageRef'));
</script>

<template>
  <MobileTaskCreatePage
    v-if="createOpen"
    :team-id="teamId"
    :agents="agents"
    :tasks="tasks"
    @close="createOpen = false"
    @created="onTaskCreated"
  />

  <MobileTaskDetailPanel
    v-else-if="selectedTaskId !== null"
    :task="viewTask"
    :loading="detailLoading"
    :error-text="detailError"
    :name-by-id="agentNameById"
    @task-updated="applyTaskUpdate"
    @back="closeDetail"
  />

  <section v-else ref="pageRef" class="mx-page">
    <!-- 头部一条到底：标题 + 条数 + 主题切换 + 筛选 chips（不再叠「顶栏 / 标题条」两层）。
         **不给团队切换**——任务列表跟随当前团队，在这一页切团队只会让人分不清看到的是哪队任务。
         搜索只在有任务时露出来（后端无搜索接口，空列表里放搜索是空壳）；「＋ 新建任务」**始终在**，
         空列表/失败态恰恰最需要它（#764）。 -->
    <header class="mx-page__header mx-tasks__header">
      <div v-if="searchOpen" class="mx-tasks__search-wrap">
        <label class="mx-tasks__search-field">
          <svg viewBox="0 0 24 24" class="mx-tasks__search-icon" aria-hidden="true">
            <circle cx="11" cy="11" r="6.2" fill="none" stroke="currentColor" stroke-width="1.8" />
            <path d="M15.6 15.6 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
          <input
            ref="searchInputRef"
            v-model="searchQuery"
            class="mx-tasks__search-input"
            type="search"
            :placeholder="t('taskBoard.searchPlaceholder')"
            :aria-label="t('taskBoard.searchPlaceholder')"
            data-testid="mobile-tasks-search"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            enterkeyhint="search"
          />
          <button
            type="button"
            class="mx-tasks__search-clear"
            :aria-label="t('mobile.closeSearch')"
            data-testid="mobile-tasks-search-close"
            @click="closeSearch"
          >
            <svg viewBox="0 0 24 24" class="mx-tasks__search-icon" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </button>
        </label>
      </div>

      <div v-else class="mx-tasks__header-row">
        <div class="mx-page__title-block">
          <h1 class="mx-page__title">{{ t('console.taskListTitle') }}</h1>
          <p class="mx-page__subtitle">
            {{ t('console.taskSummary', { count: tasks.length }) }}
          </p>
        </div>
        <div class="mx-tasks__header-actions">
          <button
            type="button"
            class="mx-tasks__icon-btn mx-tasks__icon-btn--create"
            :aria-label="t('agent.taskCreateButton')"
            data-testid="mobile-tasks-create-open"
            @click="openCreate"
          >
            <svg viewBox="0 0 24 24" class="mx-tasks__btn-icon" aria-hidden="true">
              <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
            </svg>
          </button>
          <button
            v-if="!loading && !failed && tasks.length > 0"
            type="button"
            class="mx-tasks__icon-btn"
            :aria-label="t('taskBoard.searchPlaceholder')"
            data-testid="mobile-tasks-search-open"
            @click="openSearch"
          >
            <svg viewBox="0 0 24 24" class="mx-tasks__btn-icon" aria-hidden="true">
              <circle cx="11" cy="11" r="6.2" fill="none" stroke="currentColor" stroke-width="1.8" />
              <path d="M15.6 15.6 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
          </button>
          <MobileThemeButton />
        </div>
      </div>

      <!-- 分组 chips = PC 任务看板的列分组（全部任务 + 待开始 / 进行中 / 验收中 / 已完成 / 已取消），
           带真实条数（与切档后列表同源）。分组只在这一排，下面就是平铺列表。 -->
      <div
        v-if="!loading && !failed && tasks.length > 0"
        class="mx-filters"
        role="group"
        :aria-label="t('console.taskListTitle')"
      >
        <button
          v-for="filter in TASK_SCOPE_FILTERS"
          :key="filter"
          type="button"
          class="mx-filters__chip"
          :class="{ 'mx-filters__chip--active': activeFilter === filter }"
          :aria-pressed="activeFilter === filter"
          @click="selectFilter(filter)"
        >
          {{ filterLabel(filter) }}
          <span class="mx-filters__count">({{ filterCounts[filter] }})</span>
        </button>
      </div>
    </header>

    <div ref="containerRef" class="mx-page__body mx-tasks__body" @scroll="handleScroll">
      <MobilePullRefresh
        :distance="distance"
        :armed="armed"
        :refreshing="refreshing"
        :pulling="pulling"
        :refreshed="justRefreshed"
        :threshold="threshold"
      />
      <p v-if="loading" class="mx-hint">{{ t('console.loadingTasks') }}</p>
      <template v-else-if="failed">
        <p class="mx-hint mx-hint--error">{{ t('console.tasksLoadFailed') }}</p>
        <button type="button" class="mx-tasks__retry" @click="load">{{ t('agent.taskEventsRetry') }}</button>
      </template>
      <p v-else-if="tasks.length === 0" class="mx-hint">{{ t('console.noTasks') }}</p>
      <!-- 有数据但当前分组为空：必须与「真的没有任务」分开说，否则用户会以为任务被删了 -->
      <p v-else-if="filteredTasks.length === 0" class="mx-hint">{{ t('agent.taskFilterEmpty') }}</p>

      <template v-else>
        <div class="mx-tasks__list">
          <ul class="mx-tasks">
            <li v-for="task in visibleTasks" :key="task.id">
              <MobileTaskRow
                :task="task"
                :owner="ownerLabel(task)"
                :avatar-url="avatarOf(task)"
                @open="openTask(task)"
              />
            </li>
          </ul>
          <button
            v-if="remainingTasks > 0"
            type="button"
            class="mx-tasks__more"
            @click="showMore"
          >
            {{ t('agent.taskListShowMore', { count: remainingTasks }) }}
          </button>
        </div>

        <p v-if="truncated" class="mx-tasks__truncated">
          {{ t('agent.taskListTruncated', { limit: FETCH_LIMIT }) }}
        </p>
      </template>
    </div>
  </section>
</template>

<style scoped>
/* 合并头部：标题行 + 筛选 chips 合成一条，只画一道下边框。
   基础内边距来自 `.mx-page__header`（含 `--mx-safe-top`），这里只把方向改成竖排。 */
.mx-tasks__header {
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
}

.mx-tasks__header-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mx-tasks__header-row .mx-page__title-block {
  flex: 1 1 auto;
}

.mx-tasks__header-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  /* #764：新建任务按钮靠伪元素把命中区撑到 44×44（44-32=12，左右各外扩 6px），
     gap 必须 ≥ 6px 才不让相邻按钮的命中区互相盖住（与手机顶栏 `.mx-topbar__actions` 同一修法）。 */
  gap: 6px;
}

.mx-tasks__icon-btn {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  -webkit-tap-highlight-color: transparent;
}

.mx-tasks__icon-btn:active {
  background: var(--surface-panel-muted);
  color: var(--text-primary);
}

/* #764：新建任务入口的 44×44 命中区（视觉尺寸不变，仍是 32×32 图标按钮）。 */
.mx-tasks__icon-btn--create {
  position: relative;
}

.mx-tasks__icon-btn--create::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 44px;
  height: 44px;
  transform: translate(-50%, -50%);
}

.mx-tasks__btn-icon {
  width: 20px;
  height: 20px;
}

.mx-tasks__search-wrap {
  flex: 0 0 auto;
}

.mx-tasks__search-field {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--mx-row-divider);
  border-radius: 10px;
  background: var(--surface-panel-muted);
  color: var(--text-secondary);
}

.mx-tasks__search-field:focus-within {
  border-color: var(--state-info);
}

.mx-tasks__search-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}

.mx-tasks__search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 1rem;
  outline: none;
}

.mx-tasks__search-input::placeholder {
  color: var(--text-tertiary);
}

.mx-tasks__search-input::-webkit-search-cancel-button {
  -webkit-appearance: none;
}

.mx-tasks__search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  -webkit-tap-highlight-color: transparent;
}

.mx-tasks__search-clear:active {
  background: var(--mx-row-divider);
}

/* 筛选 chips（#508）：胶囊 + 真实条数；选中态仍是既有 info 强调色（不引入新色相）。
   #515 两处修正：
   1) `flex: 0 0 auto` —— 缺这一行时它是可压缩的 flex item，列表一长（实测 484 条）就被
      压到 8px 内容高，chip 只剩 14px、底边被 `overflow` 裁掉，看起来像「chips 被切了一半」；
      条数少时不会出现，所以只有在真实积压数据上才暴露。
   2) 左右留白跟随头部（16px）——chips 现在是标题行下面的同一块头部内容，
      与标题左对齐；列表文字仍在自己那一列（body 12 + 行内 16）。 */
.mx-filters {
  display: flex;
  flex: 0 0 auto;
  gap: 8px;
  overflow-x: auto;
  scrollbar-width: none;
}

.mx-filters::-webkit-scrollbar {
  display: none;
}

.mx-filters__chip {
  flex: 0 0 auto;
  padding: 6px 13px;
  border: 1px solid var(--mx-row-divider);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 0.78rem;
  white-space: nowrap;
  -webkit-tap-highlight-color: transparent;
}

.mx-filters__chip:active {
  background: var(--surface-panel-muted);
}

/*
 * 选中态配色（#754）。
 *
 * 原来写的是 `background: var(--state-info)` **实心** + `color: var(--text-on-accent)`
 * （#508），本意是「选中态用既有 info 色，不用装饰色」。问题出在深色主题：`--state-info`
 * 是浅蓝 #78b8ee、`--text-on-accent` 是近白 #eef6ff，浅底压近白字 → 对比度只有 **1.95:1**
 * （WCAG 要求 4.5:1），文字发虚；而且一屏里其它元素都是深底细边，突然一整块高亮蓝非常突兀
 * （Operator 2026-12-26 反馈「暗色模式下的蓝底实心很奇怪」）。
 *
 * 改法：保留 info 作为强调色，但把「实心填充」换成**淡染底**——
 *   底色 = `--state-info` 26% 叠在 `--surface-pill` 74%（深色 #2b4965，与全站选中态
 *   `--interactive-selected` #2a5278 同一族；手机端这条 token 本来就是淡蓝底，见 mobile.css）；
 *   文字 = `--text-primary`（跟随主题自动取亮/暗，不用 `--text-on-accent` 这类只在浅底上
 *   才成立的近白色）；边框 = `--state-info` 58% 混 `--mx-row-divider`，给淡底一条明确的边。
 * 字重仍 600：选中态在「有底 + 有色边 + 更亮的字 + 加粗」四个维度上都是 chip 行里最醒目的
 * 一个；未选中仍是透明底 + 细边 + 灰字（`--text-secondary`），两者一眼分得清。
 *
 * 实测（Chrome 159，393px，computed style 算 WCAG 比值，脚本见 754 证据目录）：
 * 选中态文字对比度 深色 6.96 / 浅色 8.25 / 浅色 light-blue 8.27 / 深色 dark-black 7.58
 * （原来深色是 1.95）。底色相对页面亮度 深色 2.07 / 浅色 1.59（未选中透明，无填充），
 * 三套主题都不需要额外写覆盖。
 */
.mx-filters__chip--active {
  border-color: color-mix(in srgb, var(--state-info) 58%, var(--mx-row-divider) 42%);
  background: color-mix(in srgb, var(--state-info) 26%, var(--surface-pill) 74%);
  color: var(--text-primary);
  font-weight: 600;
}

.mx-filters__count {
  margin-left: 2px;
  font-variant-numeric: tabular-nums;
}

/* 平铺列表页：去掉外层卡片边框与左右留白，只保留行间分割线 */
.mx-tasks__body {
  padding: 0;
}

.mx-tasks__body .mx-hint {
  padding: 0 16px;
}

.mx-tasks__list {
  margin: 0;
}

.mx-tasks {
  margin: 0;
  padding: 0;
  list-style: none;
  background: transparent;
}

.mx-tasks__more,
.mx-tasks__retry {
  display: block;
  width: 100%;
  padding: 12px 16px;
  border: 0;
  background: transparent;
  color: var(--state-info);
  font: inherit;
  font-size: 0.84rem;
  text-align: center;
  -webkit-tap-highlight-color: transparent;
}

.mx-tasks__more:active,
.mx-tasks__retry:active {
  background: var(--surface-panel-muted);
}

.mx-tasks__truncated {
  margin: 12px 16px 16px;
  color: var(--text-tertiary);
  font-size: 0.74rem;
}
</style>
