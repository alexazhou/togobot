<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { createTask, type CreateTaskStageInput } from '../../api';
import { getAgentAvatarUrl } from '../../avatar';
import { loadRoleTemplates } from '../../realtime/runtimeActions';
import { getRoleTemplatesState } from '../../realtime/runtimeStore';
import type { AgentInfo, AgentTask, AgentTaskPriority, AgentTaskStageNodeType, TaskFolder } from '../../types';
import { displayName } from '../../utils';
import TaskFolderPickerModal from '../console/tasks/TaskFolderPickerModal.vue';
import TaskAttachmentPicker from './TaskAttachmentPicker.vue';
import { useTaskAttachments } from '../../composables/useTaskAttachments';
import CustomSelect from '../ui/CustomSelect.vue';
import ModalDialog from '../ui/ModalDialog.vue';
import SearchMultiSelect from '../ui/SearchMultiSelect.vue';

interface StageDraft {
  key: number;
  node_type: AgentTaskStageNodeType;
  owner_id: number | null;
  name: string;
}

const props = withDefaults(defineProps<{
  open: boolean;
  teamId: number;
  agents: AgentInfo[];
  folders: TaskFolder[];
  tasks?: AgentTask[];
  initialFolderId?: number | null;
}>(), {
  tasks: () => [],
  initialFolderId: null,
});

const emit = defineEmits<{
  close: [];
  created: [task: AgentTask];
}>();

const { t } = useI18n();

let nextStageKey = 1;
function makeStageDraft(nodeType: AgentTaskStageNodeType, ownerId: number | null = null): StageDraft {
  return {
    key: nextStageKey++,
    node_type: nodeType,
    owner_id: ownerId,
    name: '',
  };
}

const title = ref('');
const description = ref('');
const priority = ref<AgentTaskPriority>('NORMAL');
const folderId = ref<number | null>(null);
const folderPickerOpen = ref(false);
const stages = ref<StageDraft[]>([makeStageDraft('EXECUTION')]);
const advancedOpen = ref(false);
const dependsOn = ref<number[]>([]);
const holdOnCreate = ref(false);
const holdNote = ref('');
const submitting = ref(false);
const errorMessage = ref('');
/** #788：任务附件（选团队已有资源 / 直接上传新文件）。 */
const attachments = reactive(useTaskAttachments());

const activeAgents = computed(() =>
  props.agents.filter(
    (agent) => typeof agent.id === 'number' && Number.isFinite(agent.id) && agent.id > 0
      && agent.employ_status !== 'OFF_BOARD',
  ),
);

const roleTemplates = computed(() => getRoleTemplatesState());

function agentRoleLabel(agent: AgentInfo): string | undefined {
  const tplId = agent.role_template_id;
  if (typeof tplId !== 'number' || tplId <= 0) {
    return undefined;
  }
  const tpl = roleTemplates.value.find((item) => item.id === tplId);
  return tpl ? displayName(tpl) : undefined;
}

const priorityOptions = computed(() => [
  { value: 'NORMAL', label: t('agent.taskPriority.NORMAL') },
  { value: 'HIGH', label: t('agent.taskPriority.HIGH') },
  { value: 'LOW', label: t('agent.taskPriority.LOW') },
]);

const selectedFolderLabel = computed(() => {
  if (folderId.value === null) {
    return t('taskFolder.moveToRoot');
  }
  const hit = props.folders.find((folder) => folder.id === folderId.value);
  return hit ? hit.name : t('taskFolder.moveToRoot');
});

const stageTypeOptions = computed(() => [
  { value: 'REVIEW', label: t('agent.taskStageTypeReview') },
  { value: 'EXECUTION', label: t('agent.taskStageTypeExecution') },
]);

const agentOptions = computed(() =>
  activeAgents.value.map((agent) => ({
    value: String(agent.id),
    label: displayName(agent),
    description: agentRoleLabel(agent),
    avatarUrl: getAgentAvatarUrl(agent.name),
  })),
);

const dependencyOptions = computed(() =>
  props.tasks
    .filter((task) => task.status !== 'CANCELLED')
    .map((task) => ({
      value: String(task.id),
      prefix: `#${task.id}`,
      label: task.title,
      chipLabel: `#${task.id}`,
    })),
);

const canSubmit = computed(() => {
  if (submitting.value || !title.value.trim()) {
    return false;
  }
  return stages.value.length > 0 && stages.value.every((stage) => stage.owner_id !== null && stage.owner_id > 0);
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      return;
    }
    if (roleTemplates.value.length === 0) {
      void loadRoleTemplates().catch(console.error);
    }
    title.value = '';
    description.value = '';
    priority.value = 'NORMAL';
    folderId.value = props.initialFolderId ?? null;
    folderPickerOpen.value = false;
    const defaultOwner = activeAgents.value[0]?.id ?? null;
    stages.value = [makeStageDraft('EXECUTION', defaultOwner)];
    advancedOpen.value = false;
    dependsOn.value = [];
    holdOnCreate.value = false;
    holdNote.value = '';
    submitting.value = false;
    errorMessage.value = '';
    attachments.clear();
  },
  { immediate: true },
);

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

function handleFolderConfirm(nextFolderId: number | null): void {
  folderId.value = nextFolderId;
  folderPickerOpen.value = false;
}

function requestClose(): void {
  if (submitting.value) {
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
  submitting.value = true;
  errorMessage.value = '';
  try {
    const normalizedStages: CreateTaskStageInput[] = stages.value.map((stage, index) => ({
      owner_id: stage.owner_id as number,
      node_type: index === 0 ? 'EXECUTION' : stage.node_type,
      ...(stage.name.trim() ? { name: stage.name.trim() } : {}),
    }));

    const created = await createTask(props.teamId, {
      title: title.value.trim(),
      description: description.value.trim(),
      priority: priority.value,
      stages: normalizedStages,
      folder_id: folderId.value,
      ...(dependsOn.value.length > 0 ? { depends_on: dependsOn.value } : {}),
      ...(holdOnCreate.value ? { hold_on_create: true, note: holdNote.value.trim() } : {}),
      // #788：有附件才带 resource_ids（无附件时请求体与改前完全一致）。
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
  <ModalDialog
    :open="open"
    bare
    overlay-class="task-create-overlay"
    :z-index="70"
    overlay-padding="24px"
    overlay-background="rgba(112, 133, 160, 0.16)"
    overlay-blur="blur(4px)"
    @close="requestClose"
  >
    <section class="task-create-modal" data-testid="task-create-modal">
      <header class="task-create-modal__head">
        <div>
          <p class="task-create-modal__eyebrow">{{ t('agent.taskCreateButton') }}</p>
          <h4>{{ t('agent.taskCreateTitle') }}</h4>
        </div>
        <button
          type="button"
          class="task-create-modal__close"
          :aria-label="t('common.close')"
          :disabled="submitting"
          @click="requestClose"
        >
          ×
        </button>
      </header>

      <form class="task-create-modal__form" @submit.prevent="handleSubmit">
        <div class="task-create-modal__body">
          <label class="task-create-modal__field">
            <span class="task-create-modal__label">{{ t('agent.taskTitleLabel') }} *</span>
            <input
              v-model="title"
              type="text"
              class="task-create-modal__input"
              :placeholder="t('agent.taskCreateTitlePlaceholder')"
              :disabled="submitting"
              data-testid="task-create-title"
            />
          </label>

          <div class="task-create-modal__row">
            <div class="task-create-modal__field">
              <span class="task-create-modal__label">{{ t('agent.taskCreatePriorityLabel') }}</span>
              <CustomSelect
                v-model="priority"
                compact
                :options="priorityOptions"
                :disabled="submitting"
                data-testid="task-create-priority"
              />
            </div>

            <div class="task-create-modal__field">
              <span class="task-create-modal__label">{{ t('agent.taskCreateFolderLabel') }}</span>
              <button
                type="button"
                class="task-create-modal__folder-btn"
                :disabled="submitting"
                data-testid="task-create-folder"
                @click="folderPickerOpen = true"
              >
                <span class="task-create-modal__folder-text">{{ selectedFolderLabel }}</span>
                <svg class="task-create-modal__folder-chevron" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="m4 6 4 4 4-4" />
                </svg>
              </button>
            </div>
          </div>

          <div class="task-create-modal__field">
            <div class="task-create-modal__stages-head">
              <span class="task-create-modal__label">{{ t('agent.taskCreateStagesLabel') }} *</span>
              <button
                type="button"
                class="task-create-modal__add-stage"
                :disabled="submitting || activeAgents.length === 0"
                data-testid="task-create-add-stage"
                @click="addStage"
              >
                + {{ t('agent.taskCreateAddStage') }}
              </button>
            </div>

            <p v-if="activeAgents.length === 0" class="task-create-modal__empty-agents">
              {{ t('agent.taskCreateNoAgents') }}
            </p>

            <div v-else class="task-create-modal__stages">
              <div
                v-for="(stage, index) in stages"
                :key="stage.key"
                class="task-create-modal__stage-row"
                :class="{ 'has-multiple': stages.length > 1 }"
                :data-testid="`task-create-stage-${index}`"
              >
                <span class="task-create-modal__stage-index">{{ index + 1 }}</span>

                <CustomSelect
                  v-if="index > 0"
                  v-model="stage.node_type"
                  compact
                  class="task-create-modal__select--type"
                  :options="stageTypeOptions"
                  :disabled="submitting"
                  :data-testid="`task-create-stage-type-${index}`"
                />
                <span v-else class="task-create-modal__stage-fixed">
                  {{ t('agent.taskStageTypeExecution') }}
                </span>

                <CustomSelect
                  :model-value="stage.owner_id === null ? '' : String(stage.owner_id)"
                  compact
                  class="task-create-modal__select--owner"
                  :options="agentOptions"
                  :placeholder="t('agent.taskCreateStageOwnerPlaceholder')"
                  :disabled="submitting"
                  :data-testid="`task-create-stage-owner-${index}`"
                  @update:model-value="stage.owner_id = $event === '' ? null : Number($event)"
                />

                <input
                  v-model="stage.name"
                  type="text"
                  class="task-create-modal__input task-create-modal__input--stage-name"
                  :placeholder="t('agent.taskCreateStageNamePlaceholder')"
                  :disabled="submitting"
                />

                <button
                  v-if="index > 0"
                  type="button"
                  class="task-create-modal__remove-stage"
                  :aria-label="t('common.delete')"
                  :disabled="submitting"
                  @click="removeStage(index)"
                >
                  ×
                </button>
                <span v-else-if="stages.length > 1" class="task-create-modal__remove-placeholder" aria-hidden="true"></span>
              </div>
            </div>
          </div>

          <label class="task-create-modal__field">
            <span class="task-create-modal__label">{{ t('agent.taskCreateDescLabel') }}</span>
            <textarea
              v-model="description"
              class="task-create-modal__textarea"
              rows="4"
              :placeholder="t('agent.taskCreateDescPlaceholder')"
              :disabled="submitting"
              data-testid="task-create-description"
            ></textarea>
          </label>

          <div class="task-create-modal__field">
            <TaskAttachmentPicker
              :model="attachments"
              :team-id="teamId"
              :disabled="submitting"
              test-id="task-create-attachment"
            />
          </div>

          <div class="task-create-modal__advanced">
            <button
              type="button"
              class="task-create-modal__advanced-toggle"
              @click="advancedOpen = !advancedOpen"
            >
              <span>{{ t('agent.taskCreateAdvancedToggle') }}</span>
              <span>{{ advancedOpen ? '▾' : '▸' }}</span>
            </button>

            <div v-if="advancedOpen" class="task-create-modal__advanced-body">
              <div v-if="dependencyOptions.length > 0" class="task-create-modal__field">
                <span class="task-create-modal__label">{{ t('agent.taskCreateDependsOnLabel') }}</span>
                <SearchMultiSelect
                  :model-value="dependsOn.map(String)"
                  :options="dependencyOptions"
                  :placeholder="t('agent.taskCreateDependsSearchPlaceholder')"
                  :empty-text="t('agent.taskCreateDependsEmpty')"
                  :remove-label="t('common.delete')"
                  :disabled="submitting"
                  data-testid="task-create-dep-select"
                  @update:model-value="dependsOn = $event.map(Number)"
                />
              </div>

              <label class="task-create-modal__hold-toggle">
                <input
                  v-model="holdOnCreate"
                  type="checkbox"
                  :disabled="submitting"
                  data-testid="task-create-hold"
                />
                <span>{{ t('agent.taskCreateHoldOnCreate') }}</span>
              </label>

              <input
                v-if="holdOnCreate"
                v-model="holdNote"
                type="text"
                class="task-create-modal__input"
                :placeholder="t('agent.taskCreateHoldNotePlaceholder')"
                :disabled="submitting"
              />
            </div>
          </div>

          <p v-if="errorMessage" class="task-create-modal__error" data-testid="task-create-error">
            {{ errorMessage }}
          </p>
        </div>

        <footer class="task-create-modal__footer">
          <button
            type="button"
            class="task-create-modal__cancel"
            :disabled="submitting"
            @click="requestClose"
          >
            {{ t('common.cancel') }}
          </button>
          <button
            type="submit"
            class="task-create-modal__submit"
            :disabled="!canSubmit"
            data-testid="task-create-submit"
          >
            {{ submitting ? t('agent.taskCreateSubmitting') : t('agent.taskCreateSubmit') }}
          </button>
        </footer>
      </form>
    </section>

    <TaskFolderPickerModal
      :open="folderPickerOpen"
      :title="t('agent.taskCreateFolderLabel')"
      :folders="folders"
      :root-label="t('taskFolder.moveToRoot')"
      :initial-folder-id="folderId"
      :z-index="95"
      @confirm="handleFolderConfirm"
      @close="folderPickerOpen = false"
    />
  </ModalDialog>
</template>

<style scoped>
.task-create-modal {
  display: flex;
  flex-direction: column;
  width: min(640px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 82%, white 18%);
  background: var(--surface-popup, var(--panel-bg));
  box-shadow:
    0 18px 36px rgba(40, 67, 102, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.65);
}

.task-create-modal__head {
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
}

.task-create-modal__eyebrow {
  margin: 0 0 4px;
  color: var(--accent);
  text-transform: uppercase;
  letter-spacing: 0.12em;
  font-size: 0.66rem;
}

.task-create-modal__head h4 {
  margin: 0;
  color: var(--text-strong);
  font-size: 1rem;
}

.task-create-modal__close {
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  font-size: 1.1rem;
  cursor: pointer;
}

.task-create-modal__close:hover:not(:disabled) {
  background: color-mix(in srgb, var(--surface-soft) 90%, transparent);
  color: var(--text-strong);
}

.task-create-modal__form {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
}

.task-create-modal__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.task-create-modal__field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.task-create-modal__label {
  color: var(--text-secondary);
  font-size: 0.74rem;
  font-weight: 600;
}

.task-create-modal__row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.task-create-modal__input,
.task-create-modal__select,
.task-create-modal__textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  border-radius: 9px;
  border: 1px solid var(--panel-border);
  background: var(--surface-input, var(--surface-quiet));
  color: var(--text-primary);
  font-family: inherit;
  font-size: 0.8rem;
  outline: none;
}

.task-create-modal__input {
  height: 32px;
}

.task-create-modal :deep(.custom-select__button),
.task-create-modal__folder-btn {
  height: 32px;
  min-height: 32px;
  padding: 0 10px;
  border-radius: 9px;
  border-color: var(--panel-border);
  background: var(--surface-input, var(--surface-quiet));
  font-size: 0.8rem;
}

.task-create-modal__folder-btn {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--panel-border);
  color: var(--text-strong);
  font-family: inherit;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  text-align: left;
}

.task-create-modal__folder-btn:hover:not(:disabled) {
  border-color: var(--focus-border);
  color: var(--state-info);
}

.task-create-modal__folder-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.task-create-modal__folder-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-create-modal__folder-chevron {
  flex: 0 0 14px;
  width: 14px;
  height: 14px;
  fill: none;
  stroke: var(--muted);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.task-create-modal__input:focus,
.task-create-modal__select:focus,
.task-create-modal__textarea:focus {
  border-color: var(--accent);
}

.task-create-modal__textarea {
  resize: vertical;
  min-height: 80px;
  line-height: 1.5;
}

.task-create-modal__stages-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.task-create-modal__add-stage {
  padding: 3px 9px;
  border-radius: 7px;
  border: 1px solid var(--state-info);
  background: var(--surface-panel);
  color: var(--state-info);
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease;
}

.task-create-modal__add-stage:hover:not(:disabled) {
  background: color-mix(in srgb, var(--state-info) 10%, var(--surface-panel) 90%);
}

.task-create-modal__stages {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.task-create-modal__stage-row {
  display: grid;
  grid-template-columns: 20px 76px minmax(0, 1.15fr) minmax(0, 1fr);
  align-items: center;
  gap: 6px;
}

.task-create-modal__stage-row.has-multiple {
  grid-template-columns: 20px 76px minmax(0, 1.15fr) minmax(0, 1fr) 24px;
}

.task-create-modal__stage-index {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--surface-soft) 90%, transparent);
  color: var(--text-secondary);
  font-size: 0.7rem;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.task-create-modal__stage-fixed {
  height: 32px;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 8px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--panel-border) 55%, transparent);
  background: color-mix(in srgb, var(--surface-soft) 80%, transparent);
  color: var(--text-secondary);
  font-size: 0.76rem;
  font-weight: 600;
}

.task-create-modal__select--type,
.task-create-modal__select--owner,
.task-create-modal__input--stage-name {
  min-width: 0;
}

.task-create-modal__remove-stage,
.task-create-modal__remove-placeholder {
  width: 24px;
  height: 24px;
}

.task-create-modal__remove-stage {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}

.task-create-modal__remove-stage:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}

.task-create-modal__empty-agents {
  margin: 0;
  color: var(--muted);
  font-size: 0.76rem;
}

.task-create-modal__advanced {
  border-top: 1px dashed color-mix(in srgb, var(--panel-border) 70%, transparent);
  padding-top: 8px;
}

.task-create-modal__advanced-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
}

.task-create-modal__advanced-body {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.task-create-modal__hold-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.76rem;
  color: var(--text-primary);
  cursor: pointer;
}

.task-create-modal__error {
  margin: 0;
  color: var(--state-danger);
  font-size: 0.75rem;
}

.task-create-modal__footer {
  flex: 0 0 auto;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px 14px;
  border-top: 1px solid color-mix(in srgb, var(--panel-border) 72%, transparent);
}

.task-create-modal__cancel,
.task-create-modal__submit {
  padding: 6px 14px;
  border-radius: 9px;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.task-create-modal__cancel {
  border: 1px solid color-mix(in srgb, var(--panel-border) 82%, transparent);
  background: transparent;
  color: var(--text-secondary);
}

.task-create-modal__submit {
  border: 1px solid var(--state-info);
  background: var(--surface-panel);
  color: var(--state-info);
  transition: background 140ms ease, opacity 140ms ease;
}

.task-create-modal__submit:hover:not(:disabled) {
  background: color-mix(in srgb, var(--state-info) 10%, var(--surface-panel) 90%);
}

.task-create-modal__submit:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (max-width: 640px) {
  .task-create-modal__row {
    grid-template-columns: 1fr;
  }

  .task-create-modal__stage-row {
    flex-wrap: wrap;
  }
}
</style>
