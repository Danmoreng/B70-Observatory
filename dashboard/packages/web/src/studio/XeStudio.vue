<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { engineMode } from '../composables/useEngineMode.js';
const props = defineProps<{ gallery: boolean }>();
const frame = ref<HTMLIFrameElement>();
const page = () => (props.gallery ? '/gallery' : '/');
const src = '/api/studio' + page();
function navigate() {
  frame.value?.contentWindow?.postMessage({ studioPage: page() }, location.origin);
}
function route(event: MessageEvent) {
  if (event.origin !== location.origin || event.source !== frame.value?.contentWindow) return;
  const path = event.data?.studioPage;
  if ((path === '/' || path === '/gallery') && path !== page()) {
    location.replace(path === '/' ? '#/studio' : '#/gallery');
  }
}
watch(() => props.gallery, navigate);
onMounted(() => window.addEventListener('message', route));
onUnmounted(() => window.removeEventListener('message', route));
</script>
<template>
  <div class="xe-studio">
    <div v-if="engineMode.mode === 'text'" class="xe-note">
      Select Hybrid or Studio in Settings to generate images.
    </div>
    <iframe ref="frame" title="XE Imagen Studio" :src="src" @load="navigate" />
  </div>
</template>
<style>
.app-stage.studio-stage .stage-content {
  max-width: none;
  padding: 0 6px 6px;
  gap: 4px;
  display: flex;
  flex-direction: column;
  height: 100dvh;
  min-height: 0;
}
.xe-studio {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.xe-studio iframe {
  border: 0;
  width: 100%;
  flex: 1;
  min-height: 0;
}
.xe-note {
  padding: 6px 12px;
  font-size: 13px;
}
</style>
