<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatMemoryUpdatedTime, useAgentMemories } from '../../../composables/useAgentMemories';
import type { AgentMemory } from '../../../types';
import MarkdownContent from '../../../components/ui/MarkdownContent.vue';
import SettingsSection from '../settings/SettingsSection.vue';
import { memoryStarHintKey, memoryStarMark } from './agentCardView';

/**
 * 手机端「记忆」面板（#514）。
 *
 * 数据走 PC 同一接口 `GET /agents/<id>/memories.json`（`getAgentMemories(agentId, true)`，
 * 与 PC `AgentMemoryPanel` 一样把已归档的也取回来——否则「归档过什么」在手机上永远看不到）。
 *
 * 只读：不提供加星/归档/删除。星标与 PC 同款（#763）：单颗 ★，档位靠金/银配色区分，
 * 档位文案走 `aria-label`/`title`；正文默认收起（记忆正文可能上千字，手机上直接铺开会把整屏吃掉）。
 */
const props = defineProps<{ agentId: number }>();

const emit = defineEmits<{
  detailChange: [open: boolean];
}>();

const { t } = useI18n();

const selectedMemory = ref<AgentMemory | null>(null);

const {
  memories,
  loading,
  failed,
  reload: load,
} = useAgentMemories({
  agentId: () => props.agentId,
  onReset: () => {
    selectedMemory.value = null;
  },
});

watch(selectedMemory, (val) => {
  emit('detailChange', Boolean(val));
});

function handleBack(): boolean {
  if (selectedMemory.value) {
    selectedMemory.value = null;
    return true;
  }
  return false;
}

defineExpose({ handleBack });

const updatedTimeOf = formatMemoryUpdatedTime;

function updatedLabel(memory: AgentMemory): string {
  const time = updatedTimeOf(memory);
  return time ? t('agent.memoryUpdatedAt', { time }) : '';
}
</script>

<template>
  <div class="mx-agent-panel">
    <p v-if="loading" class="mx-hint">{{ t('agent.loadingMemories') }}</p>
    <SettingsSection v-else-if="failed">
      <p class="mx-hint mx-hint--error">{{ t('agent.memoryLoadFailed') }}</p>
      <button type="button" class="mx-cell-action mx-cell-action--primary mx-agent-panel__retry" @click="load">
        {{ t('common.refresh') }}
      </button>
    </SettingsSection>
    <p v-else-if="memories.length === 0" class="mx-hint">{{ t('agent.noMemories') }}</p>

    <!-- 记忆详情子页（点击列表行 › 推入） -->
    <template v-else-if="selectedMemory">
      <SettingsSection :title="t('agent.memoryDetail')">
        <div class="mx-memory__detail-title-row">
          <p class="mx-memory__detail-title">{{ selectedMemory.title }}</p>
        </div>
        <div v-if="memoryStarMark(selectedMemory.star_level)" class="mx-kv-row">
          <span class="mx-kv-row__label">{{ t('agent.memoryStarLabel') }}</span>
          <span
            class="mx-kv-row__value mx-memory__star"
            :data-star-level="selectedMemory.star_level"
            role="img"
            :aria-label="t(memoryStarHintKey(selectedMemory.star_level))"
            :title="t(memoryStarHintKey(selectedMemory.star_level))"
          >{{ memoryStarMark(selectedMemory.star_level) }}</span>
        </div>
        <div class="mx-kv-row">
          <span class="mx-kv-row__label">{{ t('agent.memoryStatusLabel') }}</span>
          <span class="mx-kv-row__value">
            {{ selectedMemory.status === 'archived' ? t('agent.memoryArchived') : t('agent.memoryActive') }}
          </span>
        </div>
        <div v-if="updatedTimeOf(selectedMemory)" class="mx-kv-row">
          <span class="mx-kv-row__label">{{ t('agent.memoryUpdatedLabel') }}</span>
          <span class="mx-kv-row__value">{{ updatedTimeOf(selectedMemory) }}</span>
        </div>
        <div v-if="selectedMemory.tags.length" class="mx-kv-row mx-memory__tags-kv">
          <span class="mx-kv-row__label">{{ t('agent.memoryTagsLabel') }}</span>
          <span class="mx-kv-row__value mx-memory__tags-value">{{ selectedMemory.tags.join(' · ') }}</span>
        </div>
      </SettingsSection>

      <SettingsSection v-if="selectedMemory.summary" :title="t('agent.memorySummaryLabel')">
        <p class="mx-memory__detail-text">{{ selectedMemory.summary }}</p>
      </SettingsSection>

      <SettingsSection v-if="selectedMemory.content" :title="t('agent.memoryContentLabel')">
        <div class="mx-memory__detail-body">
          <MarkdownContent :content="selectedMemory.content" class="mx-memory__markdown" />
        </div>
      </SettingsSection>
    </template>

    <!-- 记忆列表（iOS Disclosure Rows，不再内联展开） -->
    <SettingsSection v-else :title="t('agent.memoryCount', { count: memories.length })">
      <ul class="mx-agent-panel__list">
        <li
          v-for="memory in memories"
          :key="memory.id"
          class="mx-memory"
          :data-star="memory.star_level"
          :data-archived="memory.status === 'archived' ? 'true' : 'false'"
        >
          <button type="button" class="mx-menu-row mx-mem-row" @click="selectedMemory = memory">
            <span class="mx-menu-row__main">
              <!-- #758：星标挪到标题前，对齐 PC（PC 的 agent-memory-card__star 在标题左侧同一行） -->
              <!-- #763：单颗星 + 金/银分档（口径同 PC：符号恒为 ★，档位由 data-star-level 上色区分） -->
              <span class="mx-memory__head">
                <span
                  v-if="memoryStarMark(memory.star_level)"
                  class="mx-memory__star"
                  :data-star-level="memory.star_level"
                  role="img"
                  :aria-label="t(memoryStarHintKey(memory.star_level))"
                  :title="t(memoryStarHintKey(memory.star_level))"
                >{{ memoryStarMark(memory.star_level) }}</span>
                <span class="mx-menu-row__label mx-memory__head-label">{{ memory.title }}</span>
              </span>
              <span class="mx-menu-row__sub mx-memory__sub">
                {{ memory.summary || updatedLabel(memory) }}
              </span>
            </span>
            <span class="mx-menu-row__right">
              <span v-if="memory.status === 'archived'" class="mx-memory__archived">{{ t('agent.memoryArchived') }}</span>
              <span class="mx-menu-row__chevron" aria-hidden="true">›</span>
            </span>
          </button>
        </li>
      </ul>
    </SettingsSection>
  </div>
</template>

<style scoped>
.mx-memory {
  border-top: 1px solid var(--border-subtle);
}

.mx-memory:first-child {
  border-top: 0;
}

.mx-mem-row {
  padding-right: 14px;
}

.mx-memory__sub {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.mx-memory__detail-title-row {
  padding: 12px 14px;
}

.mx-memory__detail-title {
  margin: 0;
  font-size: 0.98rem;
  font-weight: 600;
  line-height: 1.45;
  color: var(--text-primary);
  word-break: break-word;
}

.mx-memory__tags-kv {
  align-items: flex-start;
}

.mx-memory__tags-value {
  white-space: normal;
  text-align: right;
  max-width: 70%;
}

.mx-memory__detail-text {
  margin: 0;
  padding: 12px 14px;
  font-size: 0.9rem;
  line-height: 1.55;
  color: var(--text-primary);
  word-break: break-word;
}

.mx-memory__detail-body {
  padding: 12px 14px;
}

.mx-memory__markdown {
  font-size: 0.9rem;
  line-height: 1.6;
  color: var(--text-secondary);
}

.mx-memory[data-archived='true'] {
  opacity: 0.72;
}

.mx-memory__head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  /* #758：星标 + 标题同一行（.mx-memory__head 原本是旧内联卡片的死规则，这里复用） */
  min-width: 0;
}

.mx-memory__head-label {
  /* #758：标题是 flex 子项，默认 min-width:auto 会拒绝收缩；放开后照旧按可用宽度折行 */
  min-width: 0;
}

/*
 * 星标配色（#763）：与 PC `AgentMemoryPanel` 的 `.agent-memory-card__star[data-star-level]` 同一口径
 * —— 单颗星，`summary` 金星、`title` 银星。
 *
 * 金色 = `--state-warning`（PC 同款 token，不再用原来那串 `--warn / #d19a00` 的写死兜底：
 * tokens.css 的深/浅与各预设都定义了 `--state-warning`，兜底是死代码且违反「颜色走 token」）。
 * 银色 = PC 的 `color-mix(in srgb, var(--text-secondary) 55%, #ffffff 45%)`，这里把 PC 写死的
 * `#ffffff` 换成近白 token `--text-on-accent`：四套预设里都≈白（#eef6ff / #fbfbfb / #f4f6f8 / #f8fbff），
 * 与 PC 取色只差几个色阶，但手机端不新增硬编码色值。
 */
.mx-memory__star {
  flex: 0 0 auto;
  color: var(--state-warning);
  font-size: 0.78rem;
}

.mx-memory__star[data-star-level='summary'] {
  color: var(--state-warning);
}

.mx-memory__star[data-star-level='title'] {
  color: color-mix(in srgb, var(--text-secondary) 55%, var(--text-on-accent) 45%);
}

.mx-memory__title {
  margin: 0;
  flex: 1 1 auto;
  min-width: 0;
  font-size: 0.88rem;
  font-weight: 600;
  color: var(--text-primary);
  word-break: break-word;
}

.mx-memory__archived {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 6px;
  font-size: 0.66rem;
  color: var(--text-tertiary, var(--muted));
  background: color-mix(in srgb, var(--surface-pill, var(--surface-soft)) 86%, transparent);
}

.mx-memory__summary,
.mx-memory__content,
.mx-memory__meta {
  margin: 0;
  font-size: 0.76rem;
  color: var(--text-secondary);
  word-break: break-word;
}

.mx-memory__meta {
  font-size: 0.7rem;
  color: var(--text-tertiary, var(--muted));
}

.mx-memory__tags {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.mx-memory__tag {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 0.66rem;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--surface-pill, var(--surface-soft)) 80%, transparent);
}

.mx-memory__toggle {
  font-size: 0.72rem;
  color: var(--state-info, var(--accent));
  cursor: pointer;
}

.mx-memory__content {
  margin-top: 4px;
  white-space: pre-wrap;
}

.mx-agent-panel__retry {
  align-self: center;
  padding: 8px 14px;
  border-radius: 10px;
  border: 1px solid var(--panel-border, var(--border-subtle));
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.8rem;
}
</style>
