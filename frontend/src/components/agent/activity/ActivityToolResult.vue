<template>
  <ActivityImageResult v-if="image" :image="image" />
  <div
    v-else-if="markdown"
    class="agent-activity-item__tool-result agent-activity-item__tool-result--markdown"
    :class="{
      'agent-activity-item__tool-result--expanded': expanded,
      'agent-activity-item__tool-result--dedicated': dedicated,
      'agent-activity-item__tool-result--collapsed': !expanded && collapsible,
    }"
  >
    <MarkdownContent :content="content" />
  </div>
  <p
    v-else
    class="agent-activity-item__tool-result"
    :class="{
      'agent-activity-item__tool-result--expanded': expanded,
      'agent-activity-item__tool-result--dedicated': dedicated,
    }"
  >{{ content }}</p>
</template>

<script setup lang="ts">
import MarkdownContent from '../../ui/MarkdownContent.vue';
import ActivityImageResult from './ActivityImageResult.vue';
import type { ActivityImage } from './activityViewModel';

withDefaults(defineProps<{
  content: string;
  image?: ActivityImage | null;
  expanded?: boolean;
  dedicated?: boolean;
  markdown?: boolean;
  collapsible?: boolean;
}>(), {
  image: null,
  expanded: false,
  dedicated: false,
  markdown: false,
  collapsible: false,
});
</script>
