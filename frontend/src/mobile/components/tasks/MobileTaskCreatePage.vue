<script setup lang="ts">
import { computed, onMounted, reactive, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { createTask, type CreateTaskStageInput } from '../../../api';
import { getTeamTaskFolders as fetchTeamTaskFolders } from '../../../api/taskFolders';
import { loadRoleTemplates } from '../../../realtime/runtimeActions';
import { useRoleTemplates } from '../../../realtime/selectors';
import { getTeamTaskFolders, setTeamTaskFolders } from '../../../realtime/runtimeStore';
import type {
  AgentInfo,
  AgentTask,
  AgentTaskPriority,
  AgentTaskStageNodeType,
  TaskFolder,
} from '../../../types';
import { displayName } from '../../../utils';
import { useKeyboardViewport } from '../../composables/useKeyboardViewport';
import MobileBackButton from '../MobileBackButton.vue';
import SettingsCheckPicker, { type CheckPickerOption } from '../settings/SettingsCheckPicker.vue';
import SettingsMultiCheckPicker, { type MultiCheckPickerOption } from '../settings/SettingsMultiCheckPicker.vue';
import SettingsSection from '../settings/SettingsSection.vue';
import SettingsToggle from '../settings/SettingsToggle.vue';
import MobileTaskAttachmentPicker from './MobileTaskAttachmentPicker.vue';
import { useTaskAttachments } from '../../../composables/useTaskAttachments';

/**
 * 手机端「新建协作任务」独立页（#764，对齐 PC `AgentTaskCreateModal`）。
 *
 * 与 PC 同一套接口（`createTask`，`POST /teams/{id}/tasks/create.json`）、同一批 i18n key、
 * 同一套提交口径（第 1 步强制 `EXECUTION`、步骤名空白不进 payload、`folder_id` 传 `null` 表示未归类、
 * 只有选了才带 `depends_on` / `hold_on_create`）。手机端不复用 PC 的 `ModalDialog`，
 * 按既有范式（`MobileNewRoomPage.vue`）做成整页表单。
 *
 * 与 PC 的取舍（只报差异，不改口径）：
 * - 无「取消」页脚按钮，返回靠头部返回键（iOS 惯例）；
 * - 「前置依赖任务」用列表多选（`SettingsMultiCheckPicker`），不带搜索框——PC 的 `SearchMultiSelect`
 *   在手机上要另造一套搜索态，当前任务是手机端条目规模，先靠滚动查找；
 * - 无「所属目录」选择时的根目录行沿用 PC 同一句 `taskFolder.moveToRoot`。
 */

interface StageDraft {
  key: number;
  node_type: AgentTaskStageNodeType;
  owner_id: number | null;
  name: string;
}

type CreateSubview = null | 'priority' | 'folder' | 'stageType' | 'stageOwner' | 'depends';

/** 目录多选里的「根目录（未归类）」哨兵值：`SettingsCheckPicker` 只吃字符串。 */
const FOLDER_ROOT = '__root__';

const props = withDefaults(defineProps<{
  teamId: number | null;
  agents: AgentInfo[];
  /** 可选的前置依赖候选（= 列表页已加载的同一份任务，口径同 PC：排除 `CANCELLED`）。 */
  tasks?: AgentTask[];
}>(), {
  tasks: () => [],
});

const emit = defineEmits<{
  close: [];
  created: [task: AgentTask];
}>();

const { t } = useI18n();

useKeyboardViewport(useTemplateRef<HTMLElement>('pageRef'));

let nextStageKey = 1;
function makeStageDraft(nodeType: AgentTaskStageNodeType, ownerId: number | null = null): StageDraft {
  return {
    key: nextStageKey++,
    node_type: nodeType,
    owner_id: ownerId,
    name: '',
  };
}

const activeAgents = computed(() =>
  props.agents.filter(
    (agent) => typeof agent.id === 'number' && Number.isFinite(agent.id) && agent.id > 0
      && agent.employ_status !== 'OFF_BOARD',
  ),
);

const title = ref('');
const description = ref('');
const priority = ref<AgentTaskPriority>('NORMAL');
const folderId = ref<number | null>(null);
const stages = ref<StageDraft[]>([makeStageDraft('EXECUTION', activeAgents.value[0]?.id ?? null)]);
const advancedOpen = ref(false);
const dependsOn = ref<number[]>([]);
const holdOnCreate = ref(false);
const holdNote = ref('');
const submitting = ref(false);
const errorMessage = ref('');
const subview = ref<CreateSubview>(null);
/** #788：任务附件（选团队已有资源 / 直接上传新文件，落 `/.auto/task`）。 */
const attachments = reactive(useTaskAttachments());
/** 打开 `stageType` / `stageOwner` 选择器时正在编辑的那一步。 */
const stageIndex = ref(-1);

/**
 * 成员是异步来的：打开页面时 `agents` 可能还是空的，默认第 1 步负责人要补上
 * （与 PC 打开弹窗时取 `activeAgents[0]` 同一口径）。只在「还没选过人」时补，不覆盖用户选择。
 */
watch(
  activeAgents,
  (list) => {
    const first = list[0]?.id;
    const firstStage = stages.value[0];
    if (typeof first === 'number' && firstStage && firstStage.owner_id === null) {
      firstStage.owner_id = first;
    }
  },
  { immediate: true },
);

// ─── 角色模板（只作负责人选择器里的一行副标题，与 PC `agentRoleLabel` 同源） ───

const roleTemplates = useRoleTemplates();
const roleTemplateNameById = computed(
  () => new Map(roleTemplates.value.map((template) => [template.id, displayName(template)])),
);

function agentRoleLabel(agent: AgentInfo): string | undefined {
  const tplId = agent.role_template_id;
  if (typeof tplId !== 'number' || tplId <= 0) {
    return undefined;
  }
  return roleTemplateNameById.value.get(tplId);
}

// ─── 所属目录（与任务详情同一份数据源：`runtimeStore` + `getTeamTaskFolders`） ───

const folders = computed<TaskFolder[]>(() => (props.teamId === null ? [] : getTeamTaskFolders(props.teamId)));

const folderTreeOptions = computed<Array<{ id: number; name: string; depth: number }>>(() => {
  const byParent = new Map<number | null, TaskFolder[]>();
  for (const folder of folders.value) {
    const pid = folder.parent_id ?? null;
    const list = byParent.get(pid);
    if (list) {
      list.push(folder);
    } else {
      byParent.set(pid, [folder]);
    }
  }
  const out: Array<{ id: number; name: string; depth: number }> = [];
  const seen = new Set<number>();
  function visit(parentId: number | null, depth: number): void {
    for (const child of byParent.get(parentId) ?? []) {
      if (seen.has(child.id)) {
        continue;
      }
      seen.add(child.id);
      out.push({ id: child.id, name: child.name, depth });
      visit(child.id, depth + 1);
    }
  }
  visit(null, 0);
  return out;
});

let foldersRequestToken = 0;

/** 目录列表：store 里没有就拉一次落缓存（失败不阻塞创建：此时只剩「根目录」一个选项）。 */
async function ensureFolders(id: number): Promise<void> {
  if (getTeamTaskFolders(id).length > 0) {
    return;
  }
  const token = ++foldersRequestToken;
  try {
    const data = await fetchTeamTaskFolders(id);
    if (token === foldersRequestToken) {
      setTeamTaskFolders(id, data);
    }
  } catch (error) {
    console.error(error);
  }
}

onMounted(() => {
  if (props.teamId !== null) {
    void ensureFolders(props.teamId);
  }
  if (roleTemplates.value.length === 0) {
    void loadRoleTemplates().catch(() => undefined);
  }
});

// ─── 选择器选项 ───

const priorityOptions = computed<CheckPickerOption[]>(() => [
  { value: 'NORMAL', label: t('agent.taskPriority.NORMAL'), dataTest: 'mx-task-create-priority-normal' },
  { value: 'HIGH', label: t('agent.taskPriority.HIGH'), dataTest: 'mx-task-create-priority-high' },
  { value: 'LOW', label: t('agent.taskPriority.LOW'), dataTest: 'mx-task-create-priority-low' },
]);

const stageTypeOptions = computed<CheckPickerOption[]>(() => [
  { value: 'REVIEW', label: t('agent.taskStageTypeReview'), dataTest: 'mx-task-create-stage-type-review' },
  { value: 'EXECUTION', label: t('agent.taskStageTypeExecution'), dataTest: 'mx-task-create-stage-type-execution' },
]);

const agentOptions = computed<CheckPickerOption[]>(() =>
  activeAgents.value.map((agent) => ({
    value: String(agent.id),
    label: displayName(agent),
    sub: agentRoleLabel(agent),
    dataTest: `mx-task-create-agent-${agent.id}`,
  })),
);

const agentNameById = computed(() => {
  const map = new Map<number, string>();
  for (const agent of activeAgents.value) {
    if (typeof agent.id === 'number') {
      map.set(agent.id, displayName(agent));
    }
  }
  return map;
});

const folderOptions = computed<CheckPickerOption[]>(() => [
  { value: FOLDER_ROOT, label: t('taskFolder.moveToRoot'), dataTest: 'mx-task-create-folder-root' },
  ...folderTreeOptions.value.map((folder) => ({
    value: String(folder.id),
    label: `${'\u3000'.repeat(folder.depth)}${folder.name}`,
    dataTest: `mx-task-create-folder-${folder.id}`,
  })),
]);

const folderPickerValue = computed(() => (folderId.value === null ? FOLDER_ROOT : String(folderId.value)));

const selectedFolderLabel = computed(() => {
  const id = folderId.value;
  if (id === null) {
    return t('taskFolder.moveToRoot');
  }
  return folders.value.find((folder) => folder.id === id)?.name ?? t('taskFolder.moveToRoot');
});

const dependencyOptions = computed<MultiCheckPickerOption[]>(() =>
  props.tasks
    .filter((task) => task.status !== 'CANCELLED')
    .map((task) => ({
      value: String(task.id),
      label: task.title,
      sub: `#${task.id}`,
      dataTest: `mx-task-create-dep-${task.id}`,
    })),
);

const dependsSummary = computed(() => dependsOn.value.map((id) => `#${id}`).join(' '));

// ─── 步骤 ───

function ownerName(stage: StageDraft): string {
  return stage.owner_id === null ? '' : (agentNameById.value.get(stage.owner_id) ?? '');
}

function stageTypeLabel(nodeType: AgentTaskStageNodeType): string {
  return nodeType === 'REVIEW' ? t('agent.taskStageTypeReview') : t('agent.taskStageTypeExecution');
}

function addStage(): void {
  const defaultType: AgentTaskStageNodeType = stages.value.length >= 1 ? 'REVIEW' : 'EXECUTION';
  stages.value = [...stages.value, makeStageDraft(defaultType)];
}

function removeStage(index: number): void {
  if (index <= 0 || stages.value.length <= 1) {
    return;
  }
  stages.value = stages.value.filter((_, idx) => idx !== index);
}

function openStageType(index: number): void {
  if (submitting.value) {
    return;
  }
  stageIndex.value = index;
  subview.value = 'stageType';
}

function openStageOwner(index: number): void {
  if (submitting.value) {
    return;
  }
  stageIndex.value = index;
  subview.value = 'stageOwner';
}

function pickStageType(value: string): void {
  const stage = stages.value[stageIndex.value];
  if (stage) {
    stage.node_type = value === 'REVIEW' ? 'REVIEW' : 'EXECUTION';
  }
  subview.value = null;
}

function pickStageOwner(value: string): void {
  const stage = stages.value[stageIndex.value];
  const ownerId = Number(value);
  if (stage && Number.isFinite(ownerId) && ownerId > 0) {
    stage.owner_id = ownerId;
  }
  subview.value = null;
}

/** 选择器里当前选中值（下标失效时给空串，避免模板取到 undefined）。 */
const currentStageTypeValue = computed(() => stages.value[stageIndex.value]?.node_type ?? '');
const currentStageOwnerValue = computed(() => {
  const id = stages.value[stageIndex.value]?.owner_id;
  return typeof id === 'number' ? String(id) : '';
});

// ─── 选择器回调 ───

function pickPriority(value: string): void {
  priority.value = value === 'HIGH' || value === 'LOW' ? value : 'NORMAL';
  subview.value = null;
}

function pickFolder(value: string): void {
  if (value === FOLDER_ROOT) {
    folderId.value = null;
  } else {
    const id = Number(value);
    if (Number.isFinite(id) && id > 0) {
      folderId.value = id;
    }
  }
  subview.value = null;
}

function toggleDependency(value: string): void {
  const id = Number(value);
  if (!Number.isFinite(id) || id <= 0) {
    return;
  }
  dependsOn.value = dependsOn.value.includes(id)
    ? dependsOn.value.filter((item) => item !== id)
    : [...dependsOn.value, id];
}

// ─── 提交（口径与 PC `AgentTaskCreateModal.handleSubmit` 逐条对齐） ───

const canSubmit = computed(() => {
  if (submitting.value || props.teamId === null || !title.value.trim()) {
    return false;
  }
  return stages.value.length > 0 && stages.value.every((stage) => stage.owner_id !== null && stage.owner_id > 0);
});

function handleBack(): void {
  if (submitting.value) {
    return;
  }
  if (subview.value !== null) {
    subview.value = null;
    return;
  }
  emit('close');
}

async function handleSubmit(): Promise<void> {
  if (!canSubmit.value) {
    if (!stages.value[0]?.owner_id) {
      errorMessage.value = t('agent.taskCreateStageRequired');
    }
    return;
  }
  const teamId = props.teamId;
  if (teamId === null) {
    return;
  }
  submitting.value = true;
  errorMessage.value = '';
  try {
    const normalizedStages: CreateTaskStageInput[] = stages.value.map((stage, index) => ({
      owner_id: stage.owner_id as number,
      node_type: index === 0 ? 'EXECUTION' : stage.node_type,
      ...(stage.name.trim() ? { name: stage.name.trim() } : {}),
    }));

    const created = await createTask(teamId, {
      title: title.value.trim(),
      description: description.value.trim(),
      priority: priority.value,
      stages: normalizedStages,
      folder_id: folderId.value,
      ...(dependsOn.value.length > 0 ? { depends_on: dependsOn.value } : {}),
      ...(holdOnCreate.value ? { hold_on_create: true, note: holdNote.value.trim() } : {}),
      // #788：有附件才带 resource_ids（无附件时请求体与改前一致）。
      ...(attachments.items.length > 0 ? { resource_ids: attachments.items.map((item) => item.resource_id) } : {}),
    });
    emit('created', created);
  } catch (error) {
    errorMessage.value = error instanceof Error && error.message.trim()
      ? error.message
      : t('agent.taskCreateFailed');
    console.error(error);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <section ref="pageRef" class="mx-page mx-page--detail" data-test="mx-task-create-page">
    <header class="mx-page__header mx-page__header--detail">
      <MobileBackButton data-test="mx-task-create-back" @click="handleBack" />
      <div class="mx-page__title-block">
        <h1 class="mx-page__title mx-page__title--detail">{{ t('agent.taskCreateTitle') }}</h1>
      </div>
    </header>

    <div class="mx-page__body mx-task-create__body">
      <!-- 二级选择页：替换整张表单（与属性面板的 subview 同一范式），返回键先退回表单。 -->
      <SettingsCheckPicker
        v-if="subview === 'priority'"
        :title="t('agent.taskCreatePriorityLabel')"
        :options="priorityOptions"
        :model-value="priority"
        :disabled="submitting"
        @select="pickPriority"
        @cancel="subview = null"
      />

      <SettingsCheckPicker
        v-else-if="subview === 'folder'"
        :title="t('agent.taskCreateFolderLabel')"
        :options="folderOptions"
        :model-value="folderPickerValue"
        :disabled="submitting"
        @select="pickFolder"
        @cancel="subview = null"
      />

      <SettingsCheckPicker
        v-else-if="subview === 'stageType'"
        :title="t('agent.taskCreateStagesLabel')"
        :options="stageTypeOptions"
        :model-value="currentStageTypeValue"
        :disabled="submitting"
        @select="pickStageType"
        @cancel="subview = null"
      />

      <SettingsCheckPicker
        v-else-if="subview === 'stageOwner'"
        :title="t('agent.taskCreateStagesLabel')"
        :options="agentOptions"
        :model-value="currentStageOwnerValue"
        :disabled="submitting"
        @select="pickStageOwner"
        @cancel="subview = null"
      />

      <SettingsMultiCheckPicker
        v-else-if="subview === 'depends'"
        :title="t('agent.taskCreateDependsOnLabel')"
        :options="dependencyOptions"
        :model-value="dependsOn.map(String)"
        :empty-text="t('agent.taskCreateDependsEmpty')"
        @toggle="toggleDependency"
        @confirm="subview = null"
      />

      <div v-else class="mx-task-create__form">
        <SettingsSection :title="`${t('agent.taskTitleLabel')} *`">
          <div class="mx-panel-block">
            <div class="mx-kv-textarea-wrap">
              <input
                v-model="title"
                class="mx-task-create__text"
                data-test="mx-task-create-title"
                type="text"
                :placeholder="t('agent.taskCreateTitlePlaceholder')"
                :disabled="submitting"
                autocomplete="off"
              >
            </div>
          </div>
        </SettingsSection>

        <SettingsSection>
          <div class="mx-panel-block">
            <button
              type="button"
              class="mx-menu-row"
              data-test="mx-task-create-priority"
              :disabled="submitting"
              @click="subview = 'priority'"
            >
              <span class="mx-menu-row__main">
                <span class="mx-menu-row__label">{{ t('agent.taskCreatePriorityLabel') }}</span>
              </span>
              <span class="mx-menu-row__right">
                <span class="mx-kv-row__value">{{ t(`agent.taskPriority.${priority}`) }}</span>
                <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
              </span>
            </button>
            <button
              type="button"
              class="mx-menu-row"
              data-test="mx-task-create-folder"
              :disabled="submitting"
              @click="subview = 'folder'"
            >
              <span class="mx-menu-row__main">
                <span class="mx-menu-row__label">{{ t('agent.taskCreateFolderLabel') }}</span>
              </span>
              <span class="mx-menu-row__right">
                <span class="mx-kv-row__value">{{ selectedFolderLabel }}</span>
                <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
              </span>
            </button>
          </div>
        </SettingsSection>

        <SettingsSection :title="`${t('agent.taskCreateStagesLabel')} *`">
          <div class="mx-panel-block mx-task-create__stages">
            <p v-if="activeAgents.length === 0" class="mx-hint mx-task-create__no-agents">
              {{ t('agent.taskCreateNoAgents') }}
            </p>

            <div
              v-for="(stage, index) in stages"
              :key="stage.key"
              class="mx-task-create__stage"
              :data-test="`mx-task-create-stage-${index}`"
            >
              <div class="mx-task-create__stage-head">
                <span class="mx-task-create__stage-index" aria-hidden="true">{{ index + 1 }}</span>
                <button
                  v-if="index > 0"
                  type="button"
                  class="mx-task-create__stage-type"
                  :data-test="`mx-task-create-stage-type-${index}`"
                  :disabled="submitting"
                  @click="openStageType(index)"
                >
                  <span>{{ stageTypeLabel(stage.node_type) }}</span>
                  <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
                </button>
                <span v-else class="mx-task-create__stage-fixed">{{ t('agent.taskStageTypeExecution') }}</span>
                <button
                  v-if="index > 0"
                  type="button"
                  class="mx-task-create__stage-remove"
                  :data-test="`mx-task-create-stage-remove-${index}`"
                  :disabled="submitting"
                  @click="removeStage(index)"
                >
                  {{ t('common.delete') }}
                </button>
              </div>

              <button
                type="button"
                class="mx-menu-row mx-task-create__stage-owner"
                :data-test="`mx-task-create-stage-owner-${index}`"
                :disabled="submitting"
                @click="openStageOwner(index)"
              >
                <span class="mx-menu-row__main">
                  <span
                    class="mx-menu-row__label"
                    :class="{ 'mx-task-create__placeholder': !ownerName(stage) }"
                  >
                    {{ ownerName(stage) || t('agent.taskCreateStageOwnerPlaceholder') }}
                  </span>
                </span>
                <span class="mx-menu-row__right">
                  <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
                </span>
              </button>

              <label class="mx-kv-row">
                <input
                  v-model="stage.name"
                  class="mx-kv-row__input mx-kv-row__input--left"
                  :data-test="`mx-task-create-stage-name-${index}`"
                  type="text"
                  :placeholder="t('agent.taskCreateStageNamePlaceholder')"
                  :disabled="submitting"
                  autocomplete="off"
                >
              </label>
            </div>

            <button
              type="button"
              class="mx-cell-action"
              data-test="mx-task-create-add-stage"
              :disabled="submitting || activeAgents.length === 0"
              @click="addStage"
            >
              + {{ t('agent.taskCreateAddStage') }}
            </button>
          </div>
        </SettingsSection>

        <SettingsSection :title="t('agent.taskCreateDescLabel')">
          <div class="mx-panel-block">
            <div class="mx-kv-textarea-wrap">
              <textarea
                v-model="description"
                class="mx-kv-textarea mx-task-create__textarea"
                data-test="mx-task-create-description"
                rows="4"
                :placeholder="t('agent.taskCreateDescPlaceholder')"
                :disabled="submitting"
              ></textarea>
            </div>
          </div>
        </SettingsSection>

        <SettingsSection :title="t('agent.taskAttachmentsLabel')">
          <div class="mx-panel-block">
            <MobileTaskAttachmentPicker
              :model="attachments"
              :team-id="teamId"
              :disabled="submitting"
              test-id="mx-task-create-attachment"
            />
          </div>
        </SettingsSection>

        <SettingsSection>
          <div class="mx-panel-block">
            <button
              type="button"
              class="mx-menu-row"
              data-test="mx-task-create-advanced"
              :aria-expanded="advancedOpen"
              @click="advancedOpen = !advancedOpen"
            >
              <span class="mx-menu-row__main">
                <span class="mx-menu-row__label">{{ t('agent.taskCreateAdvancedToggle') }}</span>
              </span>
              <span class="mx-menu-row__right">
                <span class="mx-menu-row__chevron" aria-hidden="true">{{ advancedOpen ? '▾' : '›' }}</span>
              </span>
            </button>

            <template v-if="advancedOpen">
              <button
                v-if="dependencyOptions.length > 0"
                type="button"
                class="mx-menu-row"
                data-test="mx-task-create-depends"
                :disabled="submitting"
                @click="subview = 'depends'"
              >
                <span class="mx-menu-row__main">
                  <span class="mx-menu-row__label">{{ t('agent.taskCreateDependsOnLabel') }}</span>
                </span>
                <span class="mx-menu-row__right">
                  <span class="mx-kv-row__value">{{ dependsSummary }}</span>
                  <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
                </span>
              </button>
              <p v-else class="mx-hint mx-task-create__no-deps">{{ t('agent.taskCreateDependsEmpty') }}</p>

              <div class="mx-kv-row">
                <span class="mx-kv-row__label">{{ t('agent.taskCreateHoldOnCreate') }}</span>
                <SettingsToggle
                  v-model="holdOnCreate"
                  data-test="mx-task-create-hold"
                  :label="t('agent.taskCreateHoldOnCreate')"
                  :disabled="submitting"
                />
              </div>

              <label v-if="holdOnCreate" class="mx-kv-row">
                <input
                  v-model="holdNote"
                  class="mx-kv-row__input mx-kv-row__input--left"
                  data-test="mx-task-create-hold-note"
                  type="text"
                  :placeholder="t('agent.taskCreateHoldNotePlaceholder')"
                  :disabled="submitting"
                  autocomplete="off"
                >
              </label>
            </template>
          </div>
        </SettingsSection>

        <p v-if="errorMessage" class="mx-inline-error" role="alert" data-test="mx-task-create-error">
          {{ errorMessage }}
        </p>

        <SettingsSection>
          <div class="mx-panel-block">
            <button
              type="button"
              class="mx-cell-action mx-cell-action--primary"
              data-test="mx-task-create-submit"
              :disabled="!canSubmit"
              @click="handleSubmit"
            >
              {{ submitting ? t('agent.taskCreateSubmitting') : t('agent.taskCreateSubmit') }}
            </button>
          </div>
        </SettingsSection>
      </div>
    </div>
  </section>
</template>

<style scoped>
.mx-task-create__body {
  padding: 14px 12px 28px;
}

.mx-task-create__form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/*
 * 输入框字号必须 ≥ 16px（`mobile/__tests__/ios-hig-p0.test.ts` 守卫）：
 * iOS 上 < 16px 的输入框聚焦会整页放大，这里显式写 1rem，不靠继承。
 */
.mx-task-create__text {
  width: 100%;
  min-height: 28px;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 1rem;
  line-height: 1.45;
  box-sizing: border-box;
}

.mx-task-create__text::placeholder,
.mx-task-create__textarea::placeholder {
  color: var(--text-tertiary);
}

.mx-task-create__textarea {
  font-size: 1rem;
}

.mx-task-create__stages {
  display: flex;
  flex-direction: column;
}

.mx-task-create__no-agents {
  margin: 12px 0;
  padding: 0 14px;
  text-align: left;
}

.mx-task-create__stage {
  border-top: 1px solid var(--border-subtle);
  padding-bottom: 6px;
}

.mx-task-create__stage:first-child {
  border-top: 0;
}

.mx-task-create__stage-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 14px;
}

.mx-task-create__stage-index {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  background: var(--surface-panel-muted);
  color: var(--text-secondary);
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
}

.mx-task-create__stage-fixed {
  flex: 1 1 auto;
  color: var(--text-secondary);
  font-size: 0.9rem;
}

/* 第 2 步起的「步骤类型」：44px 命中高（iOS HIG），文字按钮不做小药丸。 */
.mx-task-create__stage-type {
  flex: 1 1 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 44px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--state-info);
  font-family: inherit;
  font-size: 0.9rem;
  text-align: left;
  -webkit-tap-highlight-color: transparent;
}

.mx-task-create__stage-remove {
  flex: 0 0 auto;
  min-height: 44px;
  padding: 0 4px 0 12px;
  border: 0;
  background: transparent;
  color: var(--state-danger);
  font-family: inherit;
  font-size: 0.86rem;
  -webkit-tap-highlight-color: transparent;
}

.mx-task-create__stage-owner {
  border-top: 0;
}

.mx-task-create__placeholder {
  color: var(--text-tertiary);
  font-weight: 400;
}

.mx-task-create__no-deps {
  margin: 12px 0;
  padding: 0 14px;
  text-align: left;
}
</style>
