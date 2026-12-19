<script setup lang="ts">
import { useI18n } from 'vue-i18n';

withDefaults(defineProps<{
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
  busy?: boolean;
  dataTest?: string;
  confirmDataTest?: string;
  confirmHref?: string;
}>(), {
  confirmLabel: undefined,
  cancelLabel: undefined,
  tone: 'primary',
  busy: false,
  dataTest: undefined,
  confirmDataTest: undefined,
  confirmHref: undefined,
});

const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="mx-confirm" :data-test="dataTest">
    <p class="mx-panel-note">{{ message }}</p>
    <a
      v-if="confirmHref"
      :href="confirmHref"
      class="mx-cell-action"
      :class="tone === 'danger' ? 'mx-cell-action--danger' : 'mx-cell-action--primary'"
      :data-test="confirmDataTest"
      @click="emit('confirm')"
    >
      {{ confirmLabel ?? t('common.confirm') }}
    </a>
    <button
      v-else
      type="button"
      class="mx-cell-action"
      :class="tone === 'danger' ? 'mx-cell-action--danger' : 'mx-cell-action--primary'"
      :data-test="confirmDataTest"
      :disabled="busy"
      @click="emit('confirm')"
    >
      {{ confirmLabel ?? t('common.confirm') }}
    </button>
    <button
      type="button"
      class="mx-cell-action"
      :disabled="busy"
      @click="emit('cancel')"
    >
      {{ cancelLabel ?? t('common.cancel') }}
    </button>
  </div>
</template>
