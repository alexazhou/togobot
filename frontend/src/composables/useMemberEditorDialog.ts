import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { flattenModelSelectProviders, type ModelSelectFlatOption, type ModelSelectProviderOption } from '../utils/modelPickerOptions';

export type MemberEditorMode = 'view' | 'edit';

export type MemberTemplateOption = {
  id: number;
  name: string;
  displayName: string;
  soul: string;
};

export type MemberDriverOption = {
  value: string;
  label: string;
  description?: string;
};

type UseMemberEditorDialogOptions = {
  templateOptions: ComputedRef<MemberTemplateOption[]>;
  driverCatalog: Ref<MemberDriverOption[]>;
  modelProviders: Ref<ModelSelectProviderOption[]>;
  resolveId: (memberName: string) => number | null;
  resolveName: (memberName: string) => string;
  resolveModel: (memberName: string) => string;
  resolveDriver: (memberName: string) => string;
  resolveAvatar?: (memberName: string) => string | null;
  resolveTemplateId: (memberName: string) => number | null;
  canLoadMemberDetail?: (memberName: string) => boolean;
};

export function useMemberEditorDialog(options: UseMemberEditorDialogOptions) {
  const { t } = useI18n();
  const memberEditorOpen = ref(false);
  const editingMemberName = ref('');
  const memberEditorName = ref('');
  const memberEditorKeyword = ref('');
  const memberEditorTemplateId = ref<number | null>(null);
  const memberEditorModel = ref('');
  const memberEditorDriver = ref('');
  const memberEditorAvatar = ref<string | null>(null);
  const memberEditorMode = ref<MemberEditorMode>('view');

  const memberEditorEditable = computed(() => memberEditorMode.value === 'edit');
  const currentMemberTemplateOption = computed(
    () => options.templateOptions.value.find((item) => item.id === memberEditorTemplateId.value) ?? null,
  );
  const memberModelOptions = computed<ModelSelectFlatOption[]>(() =>
    flattenModelSelectProviders({
      providers: options.modelProviders.value,
      currentValue: memberEditorModel.value,
      t: (key, params) => t(key, params ?? {}),
    }),
  );
  const filteredMemberTemplateOptions = computed(() => {
    const keyword = memberEditorKeyword.value.trim().toLowerCase();
    if (!keyword) {
      return options.templateOptions.value;
    }

    return options.templateOptions.value.filter((item) => (
      `${item.displayName} ${item.name}`.toLowerCase().includes(keyword)
    ));
  });
  const memberDriverOptions = computed<MemberDriverOption[]>(() => {
    const optionsMap = new Map<string, MemberDriverOption>();

    options.driverCatalog.value.forEach((driver) => {
      optionsMap.set(driver.value, driver);
    });

    if (memberEditorDriver.value && !optionsMap.has(memberEditorDriver.value)) {
      optionsMap.set(memberEditorDriver.value, {
        value: memberEditorDriver.value,
        label: memberEditorDriver.value,
      });
    }

    return Array.from(optionsMap.values());
  });

  function resetDialogState(): void {
    memberEditorOpen.value = false;
    editingMemberName.value = '';
    memberEditorName.value = '';
    memberEditorKeyword.value = '';
    memberEditorTemplateId.value = null;
    memberEditorModel.value = '';
    memberEditorDriver.value = '';
    memberEditorAvatar.value = null;
    memberEditorMode.value = 'view';
  }

  function openMemberEditor(agentName: string): void {
    memberEditorOpen.value = true;
    memberEditorMode.value = 'edit';
    editingMemberName.value = agentName;
    memberEditorName.value = options.resolveName(agentName);
    memberEditorKeyword.value = '';
    memberEditorTemplateId.value = options.resolveTemplateId(agentName);
    memberEditorModel.value = options.resolveModel(agentName);
    memberEditorDriver.value = options.resolveDriver(agentName);
    memberEditorAvatar.value = options.resolveAvatar?.(agentName) ?? null;
  }

  function openMemberViewer(agentName: string): void {
    memberEditorOpen.value = true;
    memberEditorMode.value = 'view';
    editingMemberName.value = agentName;
    memberEditorName.value = options.resolveName(agentName);
    memberEditorKeyword.value = '';
    memberEditorTemplateId.value = options.resolveTemplateId(agentName);
    memberEditorModel.value = options.resolveModel(agentName);
    memberEditorDriver.value = options.resolveDriver(agentName);
    memberEditorAvatar.value = options.resolveAvatar?.(agentName) ?? null;
  }

  function openPendingMemberEditor(displayName?: string): void {
    const name = displayName ?? t('member.newMember');
    memberEditorOpen.value = true;
    memberEditorMode.value = 'edit';
    editingMemberName.value = name;
    memberEditorName.value = name;
    memberEditorKeyword.value = '';
    memberEditorTemplateId.value = null;
    memberEditorModel.value = '';
    memberEditorDriver.value = '';
    memberEditorAvatar.value = null;
  }

  function closeMemberEditor(): void {
    resetDialogState();
  }

  function replaceSelectedTemplate(templateId: number | null): void {
    memberEditorTemplateId.value = templateId;
  }

  const memberEditorAgentId = computed(() => options.resolveId(editingMemberName.value));

  return {
    editingMemberName,
    memberEditorName,
    memberEditorKeyword,
    memberEditorTemplateId,
    memberEditorModel,
    memberEditorDriver,
    memberEditorAvatar,
    memberEditorMode,
    memberEditorOpen,
    memberEditorEditable,
    memberEditorAgentId,
    currentMemberTemplateOption,
    memberModelOptions,
    filteredMemberTemplateOptions,
    memberDriverOptions,
    openMemberEditor,
    openMemberViewer,
    openPendingMemberEditor,
    closeMemberEditor,
    resetDialogState,
    replaceSelectedTemplate,
  };
}
