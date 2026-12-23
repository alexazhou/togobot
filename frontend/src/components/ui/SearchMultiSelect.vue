<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';

export interface SearchMultiSelectOption {
  value: string;
  /** 列表展示的主文本。 */
  label: string;
  /** 可选前缀（例如 `#646`），在列表中以弱化等宽字展示在主文本前。 */
  prefix?: string;
  /** 已选标签在输入框内显示的短文案；缺省回退为 `prefix || label`。 */
  chipLabel?: string;
}

const props = withDefaults(defineProps<{
  modelValue: string[];
  options: SearchMultiSelectOption[];
  placeholder?: string;
  emptyText?: string;
  removeLabel?: string;
  disabled?: boolean;
}>(), {
  placeholder: '',
  emptyText: 'No matching items',
  removeLabel: 'Delete',
  disabled: false,
});

const emit = defineEmits<{
  'update:modelValue': [value: string[]];
}>();

const query = ref('');
const menuOpen = ref(false);
const boxRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const menuRef = ref<HTMLElement | null>(null);

const hasQuery = computed(() => query.value.trim().length > 0);
const showMenu = computed(() => menuOpen.value && hasQuery.value);

const selectedSet = computed(() => new Set(props.modelValue));

const selectedItems = computed(() =>
  props.modelValue.map((value) => {
    const matched = props.options.find((opt) => opt.value === value);
    return {
      value,
      chip: matched?.chipLabel ?? matched?.prefix ?? matched?.label ?? value,
      title: matched ? (matched.prefix ? `${matched.prefix} ${matched.label}` : matched.label) : value,
    };
  }),
);

const filteredOptions = computed(() => {
  const q = query.value.trim().toLowerCase().replace(/^#/, '');
  if (!q) {
    return [];
  }
  return props.options.filter((opt) => (
    opt.value.toLowerCase().includes(q)
    || (opt.prefix ?? '').toLowerCase().replace(/^#/, '').includes(q)
    || opt.label.toLowerCase().includes(q)
  ));
});

const menuStyle = computed<CSSProperties>(() => {
  const anchor = boxRef.value ?? inputRef.value;
  if (!anchor) return {};
  const rect = anchor.getBoundingClientRect();
  const maxMenuHeight = 200;
  const gap = 4;
  const spaceBelow = window.innerHeight - rect.bottom - 12;
  const openUpward = spaceBelow < 130 && rect.top > spaceBelow;
  return {
    position: 'fixed',
    left: `${rect.left}px`,
    width: `${rect.width}px`,
    maxHeight: `${maxMenuHeight}px`,
    ...(openUpward
      ? { bottom: `${window.innerHeight - rect.top + gap}px` }
      : { top: `${rect.bottom + gap}px` }),
  };
});

function toggleValue(value: string): void {
  if (props.disabled) return;
  if (selectedSet.value.has(value)) {
    emit('update:modelValue', props.modelValue.filter((item) => item !== value));
  } else {
    emit('update:modelValue', [...props.modelValue, value]);
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Backspace' && !query.value && props.modelValue.length > 0) {
    emit('update:modelValue', props.modelValue.slice(0, -1));
  }
}

function handleDocumentPointerDown(event: PointerEvent): void {
  if (!showMenu.value) return;
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (!boxRef.value?.contains(target) && !menuRef.value?.contains(target)) {
    menuOpen.value = false;
  }
}

function handleEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && showMenu.value) {
    menuOpen.value = false;
  }
}

watch(
  () => props.disabled,
  (disabled) => {
    if (disabled) {
      menuOpen.value = false;
    }
  },
);

onMounted(() => {
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  document.addEventListener('keydown', handleEscape);
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', handleDocumentPointerDown);
  document.removeEventListener('keydown', handleEscape);
});
</script>

<template>
  <div
    ref="boxRef"
    class="search-multi-select"
    :class="{ 'is-disabled': disabled }"
    @click="inputRef?.focus()"
  >
    <span
      v-for="item in selectedItems"
      :key="item.value"
      class="search-multi-select__chip"
      :title="item.title"
    >
      <span>{{ item.chip }}</span>
      <button
        type="button"
        class="search-multi-select__chip-remove"
        :aria-label="removeLabel"
        :disabled="disabled"
        @click.stop="toggleValue(item.value)"
      >
        ×
      </button>
    </span>

    <input
      ref="inputRef"
      v-model="query"
      type="search"
      class="search-multi-select__input"
      :placeholder="selectedItems.length === 0 ? placeholder : ''"
      :disabled="disabled"
      @focus="menuOpen = true"
      @input="menuOpen = true"
      @keydown="handleKeydown"
    />

    <Teleport to="body">
      <div
        v-if="showMenu"
        ref="menuRef"
        class="search-multi-select__menu"
        :style="menuStyle"
      >
        <label
          v-for="option in filteredOptions"
          :key="option.value"
          class="search-multi-select__option"
        >
          <input
            type="checkbox"
            :checked="selectedSet.has(option.value)"
            :disabled="disabled"
            @change="toggleValue(option.value)"
          />
          <span v-if="option.prefix" class="search-multi-select__prefix">{{ option.prefix }}</span>
          <span class="search-multi-select__label">{{ option.label }}</span>
        </label>
        <p v-if="filteredOptions.length === 0" class="search-multi-select__empty">
          {{ emptyText }}
        </p>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.search-multi-select {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  box-sizing: border-box;
  padding: 4px 8px;
  border-radius: 9px;
  border: 1px solid var(--panel-border);
  background: var(--surface-input, var(--surface-quiet));
  cursor: text;
  transition: border-color 140ms ease;
}

.search-multi-select:focus-within {
  border-color: var(--accent);
}

.search-multi-select.is-disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.search-multi-select__chip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1.4;
}

.search-multi-select__chip-remove {
  border: 0;
  background: transparent;
  padding: 0;
  color: inherit;
  font-size: 0.8rem;
  line-height: 1;
  cursor: pointer;
}

.search-multi-select__input {
  flex: 1 1 100px;
  min-width: 80px;
  height: 22px;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 0.8rem;
  outline: none;
}

.search-multi-select__menu {
  z-index: 9999;
  box-sizing: border-box;
  overflow-y: auto;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid var(--panel-border);
  background: var(--surface-popup, var(--panel-bg));
  box-shadow: var(--shadow-popup, 0 12px 28px rgba(0, 0, 0, 0.2));
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.search-multi-select__option {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 0.76rem;
  color: var(--text-primary);
  cursor: pointer;
}

.search-multi-select__prefix {
  flex: 0 0 auto;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.search-multi-select__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.search-multi-select__empty {
  margin: 4px 0;
  color: var(--muted);
  font-size: 0.74rem;
  text-align: center;
}
</style>
