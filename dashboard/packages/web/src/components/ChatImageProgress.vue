<script setup lang="ts">
import { computed } from 'vue';
import type { ChatImageProgress } from '@observatory/contracts';
import { t } from '../lib/i18n.js';
import type { TranslationKey } from '../lib/translations.js';

const props = defineProps<{ progress?: ChatImageProgress }>();
const phases = new Map<string, TranslationKey>([
  ['Waiting for running text turns', 'chat.imageWaitingText'],
  ['Switching to image engine', 'chat.imageSwitching'],
  ['Starting XE Imagen job', 'chat.imageComfyStart'],
  ['Starting ComfyUI job', 'chat.imageComfyStart'],
  ['Waiting in image queue', 'chat.imageQueued'],
  ['Loading image decoder', 'chat.imageLoadingDecoder'],
  ['Encoding prompt', 'chat.imageEncoding'],
  ['Loading INT8 model', 'chat.imageLoadingModel'],
  ['Generating image', 'chat.generatingImage'],
  ['Decoding image', 'chat.imageDecoding'],
  ['Creating preview', 'chat.imageSaving'],
  ['Saving original', 'chat.imageSaving'],
  ['Saving preview', 'chat.imageSaving'],
  ['Saving image', 'chat.imageSaving'],
  ['Waiting for image batch and text restoration', 'chat.imageBatchWait'],
  ['Restoring text engine', 'chat.imageRestoring'],
  ['Completed', 'chat.imageSavingInChat'],
  ['Failed', 'chat.imageFailed'],
  ['Cancelled', 'chat.imageCancelled'],
]);
const phase = computed(() => t(phases.get(props.progress?.phase ?? '') ?? 'chat.generatingImage'));
const sampling = computed(() => {
  const { step, steps } = props.progress ?? {};
  if (step === undefined || steps === undefined || step > steps) return;
  return { step, steps, percent: Math.round((step / steps) * 100) };
});
const estimate = computed(() => {
  const seconds = props.progress?.remainingSeconds;
  if (seconds === undefined) return '';
  const time =
    seconds < 60
      ? t('chat.imageTimeSeconds', { seconds })
      : t('chat.imageTimeMinutes', {
          minutes: Math.floor(seconds / 60),
          seconds: String(seconds % 60).padStart(2, '0'),
        });
  return t('chat.imageEstimate', { time });
});
</script>

<template>
  <div class="chat-image-progress">
    <div class="image-progress-heading">
      <span role="status">
        <template v-if="progress?.position && progress.count && progress.status !== 'generated'">
          {{ t('chat.imagePosition', { position: progress.position, count: progress.count }) }} ·
        </template>
        {{ phase }}
      </span>
      <span v-if="estimate" :title="t('chat.imageEstimateHelp')">{{ estimate }}</span>
    </div>
    <progress
      v-if="sampling"
      :value="sampling.step"
      :max="sampling.steps"
      :aria-label="t('chat.imageSteps', sampling)"
    />
    <progress v-else :aria-label="phase" />
    <div v-if="sampling" class="image-progress-steps">{{ t('chat.imageSteps', sampling) }}</div>
  </div>
</template>

<style scoped>
.chat-image-progress {
  width: min(100%, 440px);
  margin: 0 0 17px;
  font-size: 13px;
  color: var(--dim);
}
.image-progress-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 12px;
}
.chat-image-progress progress {
  display: block;
  width: 100%;
  height: 6px;
  margin: 5px 0 4px;
  accent-color: var(--accent);
}
.image-progress-steps {
  font-variant-numeric: tabular-nums;
}
</style>
