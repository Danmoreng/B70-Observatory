<script setup lang="ts">
import type { ChatTranscriptPage } from '@observatory/contracts';
import { t } from '../lib/i18n.js';
import AppIcon from './AppIcon.vue';

defineProps<{ message: ChatTranscriptPage['items'][number] }>();

function previewUrl(chatId: string, previewId: string) {
  return `/api/agent/chats/${encodeURIComponent(chatId)}/html/${encodeURIComponent(previewId)}`;
}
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
    <figure v-for="preview in message.htmlPreviews" :key="preview.id" class="html-preview">
      <figcaption>
        <small>{{ t('chat.htmlPreview') }}</small> {{ preview.title }}
      </figcaption>
      <iframe
        :src="previewUrl(message.taskId, preview.id)"
        :title="preview.title"
        :height="preview.height"
        sandbox=""
        referrerpolicy="no-referrer"
        loading="lazy"
      ></iframe>
    </figure>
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
.task-card small,
.html-preview small {
  color: var(--dim);
  font-size: 12px;
}
.html-preview {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel);
}
.html-preview figcaption {
  padding: 8px 12px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.html-preview small {
  margin-inline-end: 8px;
}
.html-preview iframe {
  display: block;
  width: 100%;
  max-width: 100%;
  border: 0;
  background: #fcfdff;
}
</style>
