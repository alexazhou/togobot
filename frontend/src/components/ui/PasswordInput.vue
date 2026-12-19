<script setup lang="ts">
import { ref } from 'vue';

const modelValue = defineModel<string>({ default: '' });

withDefaults(defineProps<{
  id?: string;
  inputDataTest?: string;
  placeholder?: string;
  disabled?: boolean;
  readonly?: boolean;
  inputClass?: string;
  showTitle?: string;
  hideTitle?: string;
  autocomplete?: string;
  autocapitalize?: string;
}>(), {
  id: undefined,
  inputDataTest: undefined,
  placeholder: '',
  disabled: false,
  readonly: false,
  inputClass: 'gu-input',
  showTitle: 'Show',
  hideTitle: 'Hide',
  autocomplete: 'off',
  autocapitalize: 'off',
});

const visible = ref(false);
</script>

<template>
  <div class="ui-password-input">
    <input
      :id="id"
      v-model="modelValue"
      :type="visible ? 'text' : 'password'"
      :class="inputClass"
      class="ui-password-input__field"
      :data-test="inputDataTest"
      :placeholder="placeholder"
      :disabled="disabled"
      :readonly="readonly"
      :autocomplete="autocomplete"
      :autocapitalize="autocapitalize"
      spellcheck="false"
    />
    <button
      type="button"
      class="ui-password-input__toggle"
      :disabled="disabled"
      :title="visible ? hideTitle : showTitle"
      :aria-label="visible ? hideTitle : showTitle"
      @click="visible = !visible"
    >
      <svg v-if="visible" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
        <circle cx="12" cy="12" r="3"></circle>
      </svg>
      <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
        <line x1="1" y1="1" x2="23" y2="23"></line>
      </svg>
    </button>
  </div>
</template>

<style scoped>
.ui-password-input {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
}

.ui-password-input__field {
  width: 100%;
  padding-right: 40px !important;
}

.ui-password-input__toggle {
  position: absolute;
  right: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--muted, var(--text-secondary));
  cursor: pointer;
}

.ui-password-input__toggle:hover:not(:disabled) {
  color: var(--text-strong, var(--text-primary));
}
</style>
