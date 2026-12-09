<script setup lang="ts">
import type { ChatTranscriptPage } from '@observatory/contracts';
import { t } from '../lib/i18n.js';
import AppIcon from './AppIcon.vue';

defineProps<{ message: ChatTranscriptPage['items'][number] }>();

import ChatHtmlPreview from './ChatHtmlPreview.vue';

const emit = defineEmits<{ resize: [] }>();
</script>

<template>
  <div class="reply-blocks">
    <ul v-if="message.taskCards?.length" class="task-cards">
      <li v-for="task in message.taskCards" :key="task.id">
        <a class="task-card" :href="'#/agent/' + encodeURIComponent(task.id)">
          <AppIcon name="tasks" />
          <span>
            <strong>{{ task.title }}</strong>
            <small>{{ t('chat.openTask') }}</small>
          </span>
          <AppIcon name="right" />
        </a>
      </li>
    </ul>
    <ChatHtmlPreview
      v-for="preview in message.htmlPreviews"
      :key="preview.id"
      :chat-id="message.taskId"
      :preview="preview"
      @resize="emit('resize')"
    />
  </div>
</template>

<style scoped>
.reply-blocks,
.task-cards {
  display: grid;
  gap: 8px;
  margin: 0 0 16px;
  min-width: 0;
}
.task-cards {
  margin: 0;
  padding: 0;
  list-style: none;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr));
}
.task-card {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr) 16px;
  align-items: center;
  gap: 10px;
  min-height: 52px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--raised);
  color: inherit;
  text-decoration: none;
}
.task-card:hover,
.task-card:focus-visible {
  border-color: var(--accent);
}
.task-card .app-icon {
  width: 100%;
  color: var(--accent);
}
.task-card strong,
.task-card small {
  display: block;
  overflow-wrap: anywhere;
}
.task-card small {
  color: var(--dim);
  font-size: 12px;
}
</style>
