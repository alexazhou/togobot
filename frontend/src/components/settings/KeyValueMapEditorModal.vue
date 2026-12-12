<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalDialog from '../ui/ModalDialog.vue';

export type KeyValueMaskStrategy = 'sensitive-headers' | 'prefix-token' | 'none';

interface KeyValueRow {
  id: number;
  key: string;
  value: string;
}

const props = withDefaults(defineProps<{
  entries: Record<string, string> | null;
  title: string;
  eyebrow: string;
  emptyText: string;
  keyLabel: string;
  valueLabel: string;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel: string;
  maskStrategy?: KeyValueMaskStrategy;
  zIndex?: number;
}>(), {
  keyPlaceholder: undefined,
  valuePlaceholder: undefined,
  maskStrategy: 'sensitive-headers',
  zIndex: undefined,
});

const emit = defineEmits<{
  save: [entries: Record<string, string>];
}>();

const { t } = useI18n();

const visible = ref(false);
const nextRowId = ref(1);
const rows = ref<KeyValueRow[]>([]);

const entryItems = computed(() => Object.entries(props.entries ?? {})
  .filter(([key, value]) => key.trim() && value.trim()));

function createRow(key = '', value = ''): KeyValueRow {
  const row = { id: nextRowId.value, key, value };
  nextRowId.value += 1;
  return row;
}

function openDialog(): void {
  rows.value = entryItems.value.map(([key, value]) => createRow(key, value));
  visible.value = true;
}

function closeDialog(): void {
  visible.value = false;
}

function addRow(): void {
  rows.value.push(createRow());
}

function removeRow(id: number): void {
  rows.value = rows.value.filter((row) => row.id !== id);
}

function clearRows(): void {
  rows.value = [];
}

function handleSave(): void {
  const next: Record<string, string> = {};
  for (const row of rows.value) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (key && value) {
      next[key] = value;
    }
  }
  emit('save', next);
  closeDialog();
}

function isSensitiveHeader(key: string): boolean {
  const lowerKey = key.toLowerCase();
  return lowerKey.includes('authorization')
    || lowerKey.includes('api-key')
    || lowerKey.includes('apikey')
    || lowerKey.includes('token')
    || lowerKey.includes('secret');
}

function maskPrefixToken(value: string): string {
  if (!value) {
    return '***';
  }
  const token = value.split(/[\s:]/, 1)[0] || '';
  const prefix = token.slice(0, 8);
  if (value.length <= prefix.length) {
    return '***';
  }
  return `${prefix}***`;
}

function formatDisplayValue(key: string, value: string): string {
  if (props.maskStrategy === 'prefix-token') {
    return maskPrefixToken(value);
  }
  if (props.maskStrategy === 'sensitive-headers' && isSensitiveHeader(key)) {
    return '••••••';
  }
  return value.length <= 28 ? value : `${value.slice(0, 25)}...`;
}
</script>

<template>
  <section class="kv-map-section">
    <div class="kv-map-head">
      <h4>{{ title }}</h4>
      <button type="button" class="ghost-button" @click="openDialog">
        {{ t('common.edit') }}
      </button>
    </div>

    <div class="kv-map-tags">
      <span v-if="entryItems.length === 0" class="kv-tag kv-tag--empty">
        {{ emptyText }}
      </span>
      <template v-else>
        <span
          v-for="[key, value] in entryItems"
          :key="key"
          class="kv-tag"
        >
          <span class="kv-tag-label">{{ key }}</span>
          <span class="kv-tag-value">{{ formatDisplayValue(key, value) }}</span>
        </span>
      </template>
    </div>

    <ModalDialog
      :open="visible"
      :title="title"
      :eyebrow="eyebrow"
      :width="620"
      :z-index="zIndex"
      @close="closeDialog"
    >
      <div class="kv-map-editor">
        <div v-if="rows.length > 0" class="kv-map-editor-head">
          <span>{{ keyLabel }}</span>
          <span>{{ valueLabel }}</span>
          <span></span>
        </div>

        <div v-else class="kv-map-editor-empty">
          {{ emptyText }}
        </div>

        <div
          v-for="row in rows"
          :key="row.id"
          class="kv-map-editor-row"
        >
          <input
            v-model="row.key"
            type="text"
            class="gu-input"
            :placeholder="keyPlaceholder ?? keyLabel"
            spellcheck="false"
          />
          <input
            v-model="row.value"
            type="text"
            class="gu-input"
            :placeholder="valuePlaceholder ?? valueLabel"
            spellcheck="false"
          />
          <button type="button" class="ghost-button row-remove" @click="removeRow(row.id)">
            {{ t('common.remove') }}
          </button>
        </div>

        <button type="button" class="secondary-button add-row-button" @click="addRow">
          {{ addLabel }}
        </button>
      </div>

      <template #footer-leading>
        <button type="button" class="ghost-button" @click="clearRows">
          {{ t('common.reset') }}
        </button>
      </template>
      <template #footer-trailing>
        <button type="button" class="secondary-button" @click="closeDialog">{{ t('common.cancel') }}</button>
        <button type="button" class="secondary-button" @click="handleSave">{{ t('common.confirm') }}</button>
      </template>
    </ModalDialog>
  </section>
</template>

<style scoped>
.kv-map-section {
  padding: 0;
}

.kv-map-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.kv-map-head h4 {
  margin: 0;
  color: var(--muted);
  font-size: 0.76rem;
  font-weight: 400;
  line-height: 1.35;
}

.kv-map-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.kv-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  padding: 6px 12px;
  border-radius: 8px;
  background: var(--panel-bg);
  border: 1px solid var(--panel-border);
  font-size: 0.84rem;
}

.kv-tag--empty {
  color: var(--muted);
}

.kv-tag-label {
  min-width: 0;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kv-tag-value {
  min-width: 0;
  color: var(--text-strong);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kv-map-editor {
  display: grid;
  gap: 10px;
}

.kv-map-editor-head,
.kv-map-editor-row {
  display: grid;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.2fr) auto;
  gap: 8px;
  align-items: center;
}

.kv-map-editor-head {
  color: var(--muted);
  font-size: 0.76rem;
}

.kv-map-editor-empty {
  min-height: 44px;
  display: grid;
  place-items: center;
  border: 1px dashed var(--panel-border);
  border-radius: 12px;
  color: var(--muted);
  font-size: 0.82rem;
}

.row-remove {
  height: 34px;
  padding: 0 10px;
  white-space: nowrap;
}

.add-row-button {
  width: 100%;
  border-style: dashed;
}

@media (max-width: 640px) {
  .kv-map-editor-head {
    display: none;
  }

  .kv-map-editor-row {
    grid-template-columns: 1fr;
    padding: 10px;
    border: 1px solid var(--panel-border);
    border-radius: 12px;
  }

  .row-remove {
    width: 100%;
  }
}
</style>
