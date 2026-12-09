<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import type { ChatTranscriptPage } from '@observatory/contracts';

const props = defineProps<{
  chatId: string;
  preview: NonNullable<ChatTranscriptPage['items'][number]['htmlPreviews']>[number];
}>();
const emit = defineEmits<{ resize: [] }>();
const iframe = ref<HTMLIFrameElement>();
const measuredHeight = ref<number>();
// Bound the space one preview can allocate. Content beyond this guard still
// has its native scrollbar rather than being clipped or made inaccessible.
const MAX_HEIGHT = 24_000;

function onHeight(event: MessageEvent) {
  if (!iframe.value || event.source !== iframe.value.contentWindow || event.origin !== 'null')
    return;
  if (event.data?.type !== 'observatory:chat-preview-height') return;
  const height = event.data.height;
  if (!Number.isSafeInteger(height) || height < 0) return;
  const next = Math.max(1, Math.min(MAX_HEIGHT, height));
  if (next === measuredHeight.value) return;
  measuredHeight.value = next;
  emit('resize');
}

onMounted(() => window.addEventListener('message', onHeight));
onUnmounted(() => window.removeEventListener('message', onHeight));
</script>

<template>
  <iframe
    ref="iframe"
    class="html-preview"
    :src="`/api/agent/chats/${encodeURIComponent(props.chatId)}/html/${encodeURIComponent(props.preview.id)}`"
    :title="props.preview.title"
    :height="measuredHeight ?? props.preview.height"
    sandbox="allow-scripts"
    referrerpolicy="no-referrer"
    loading="lazy"
  ></iframe>
</template>

<style scoped>
.html-preview {
  display: block;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  border: 0;
  background: transparent;
  color-scheme: dark;
}
</style>
