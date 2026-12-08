<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import {
  AgentInputFilesSchema,
  ChatImageProgressSchema,
  IMAGE_PROGRESS_PREFIX,
  MAX_AGENT_FILES,
  MAX_AGENT_FILE_BYTES,
} from '@observatory/contracts';
import type {
  AgentInputFile,
  AgentInputImage,
  AgentRunSnapshot,
  ChatTranscriptPage,
  DurableTaskDetail,
  DurableTaskSummary,
} from '@observatory/contracts';
import {
  agentImageUrl,
  cancelAgentRun,
  fetchAgentChats,
  fetchAgentTask,
  fetchChatTranscript,
  startAgentRun,
  subscribeAgent,
} from '../lib/api.js';
import { appRoute } from '../composables/useAppRoute.js';
import { engineMode } from '../composables/useEngineMode.js';
import { reduceAgentSnapshot } from '../composables/useAgentCockpit.js';
import { t } from '../lib/i18n.js';
import { runStatusLabel } from '../lib/labels.js';
import { createUuid } from '../lib/uuid.js';
import { prepareInputImage, readDataUrl } from '../lib/input-images.js';
import AgentDictation from './agent/AgentDictation.vue';
import AgentImageAttachments from './agent/AgentImageAttachments.vue';
import AppIcon from './AppIcon.vue';
import ChatImageProgress from './ChatImageProgress.vue';
import MarkdownText from './MarkdownText.vue';

const sessions = shallowRef<DurableTaskSummary[]>([]);
const sessionsLoaded = ref(false);
const detail = shallowRef<DurableTaskDetail>();
const snapshot = shallowRef<AgentRunSnapshot>();
const messages = shallowRef<ChatTranscriptPage['items']>([]);
const createdTasks = shallowRef<ChatTranscriptPage['createdTasks']>([]);
const hasOlder = ref(false);
const loadingOlder = ref(false);
const loading = ref(true);
const sending = ref(false);
const stopping = ref(false);
const dictating = ref(false);
const dictationPreview = ref('');
const dictationPreviewElement = ref<HTMLElement>();
const choosingAttachments = ref(false);
const error = ref('');
const transcriptElement = ref<HTMLElement>();
const composerElement = ref<HTMLElement>();
const composerHeight = ref(0);
const draft = ref('');
const inputImages = shallowRef<AgentInputImage[]>([]);
const inputFiles = shallowRef<AgentInputFile[]>([]);
watch(dictationPreview, async () => {
  await nextTick();
  const element = dictationPreviewElement.value;
  if (element) element.scrollTop = element.scrollHeight;
});
const workspace = computed(() => sessions.value.find((item) => item.chatScope === 'workspace'));
const archives = computed(() => sessions.value.filter((item) => item.chatScope !== 'workspace'));
const chatId = computed(() =>
  !appRoute.chatId || appRoute.chatId === 'new' ? workspace.value?.id : appRoute.chatId
);
const task = computed(
  () => detail.value?.task ?? sessions.value.find((item) => item.id === chatId.value)
);
const archived = computed(
  () => !!appRoute.chatId && appRoute.chatId !== 'new' && task.value?.chatScope !== 'workspace'
);
const run = computed(() => task.value?.latestRun);
const active = computed(() => ['queued', 'starting', 'running'].includes(run.value?.status ?? ''));
const activeImageTool = computed(() => {
  const snapshotForRun = snapshot.value;
  if (!snapshotForRun || snapshotForRun.runId !== run.value?.id) return;
  const images = snapshotForRun.timeline.filter((item) => item.toolName === 'generate_image');
  return (
    images.find((item) => item.state === 'running') ??
    images.find((item) => item.state === 'queued')
  );
});
const imageProgress = computed(() => {
  const output = activeImageTool.value?.outputText;
  if (!output) return;
  const line = output
    .split('\n')
    .reverse()
    .find((part) => part.startsWith(IMAGE_PROGRESS_PREFIX));
  if (!line) return;
  try {
    const parsed = ChatImageProgressSchema.safeParse(
      JSON.parse(line.slice(IMAGE_PROGRESS_PREFIX.length))
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Older runs have plain text output.
  }
});
const canSend = computed(
  () =>
    (!!draft.value.trim() || inputImages.value.length > 0 || inputFiles.value.length > 0) &&
    engineMode.value.agentsAllowed &&
    !loading.value &&
    !sending.value &&
    !dictating.value &&
    !choosingAttachments.value &&
    !active.value &&
    !archived.value &&
    (chatId.value === undefined || !!detail.value)
);
const streamingText = computed(() => {
  const current = run.value;
  const live = snapshot.value;
  const startedAt = current?.startedAt;
  if (
    !active.value ||
    !current ||
    !startedAt ||
    live?.runId !== current.id ||
    messages.value.some((message) => message.runId === current.id && message.role === 'assistant')
  )
    return '';
  for (let index = live.timeline.length - 1; index >= 0; index--) {
    const item = live.timeline[index];
    if (item?.kind === 'assistant' && item.at >= startedAt && item.text) return item.text;
  }
  return '';
});

const lifecycle = new AbortController();
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout>;
let selection: AbortController | undefined;
let olderLoaded = false;
let followingLatest = true;
let refreshing: Promise<void> | undefined;
let refreshAgain = false;
let retry:
  { content: string; images: AgentInputImage[]; files: AgentInputFile[]; id: string } | undefined;

function showError(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : t('chat.unavailable');
}

async function refreshSessions() {
  const { items } = await fetchAgentChats(lifecycle.signal);
  if (lifecycle.signal.aborted) return;
  sessions.value = items;
  sessionsLoaded.value = true;
  if (!chatId.value) loading.value = false;
}

function atBottom() {
  const el = transcriptElement.value;
  return el === undefined || el.scrollHeight - el.scrollTop - el.clientHeight < 72;
}

function updateFollowing() {
  followingLatest = atBottom();
}

async function scrollToEnd() {
  await nextTick();
  const el = transcriptElement.value;
  if (el) el.scrollTop = el.scrollHeight;
}

function refreshConversation(): Promise<void> {
  const id = chatId.value;
  const signal = selection?.signal;
  if (!id || !signal || signal.aborted) return Promise.resolve();
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      const [next, page] = await Promise.all([
        fetchAgentTask(id),
        fetchChatTranscript(id, undefined, signal),
      ]);
      if (signal.aborted || chatId.value !== id) return;
      if (next.task.purpose !== 'chat') throw new Error(t('chat.notFound'));
      const follow = loading.value || atBottom();
      detail.value = next;
      const incoming = next.latestSnapshot;
      const current = snapshot.value;
      if (
        incoming &&
        (!current || incoming.runId !== current.runId || incoming.sequence >= current.sequence)
      )
        snapshot.value = incoming;
      const recentIds = new Set(page.items.map((item) => item.id));
      messages.value = [...messages.value.filter((item) => !recentIds.has(item.id)), ...page.items];
      createdTasks.value = page.createdTasks;
      if (!olderLoaded) hasOlder.value = page.hasMore;
      if (follow) void scrollToEnd();
    } catch (cause) {
      if (!signal.aborted && chatId.value === id) showError(cause);
    } finally {
      if (!signal.aborted && chatId.value === id) loading.value = false;
      refreshing = undefined;
      if (refreshAgain) {
        refreshAgain = false;
        void refreshConversation();
      }
    }
  })();
  return refreshing;
}

async function loadOlder() {
  const id = chatId.value;
  const first = messages.value[0];
  const signal = selection?.signal;
  if (!id || !first || loadingOlder.value) return;
  loadingOlder.value = true;
  const previousHeight = transcriptElement.value?.scrollHeight ?? 0;
  try {
    const page = await fetchChatTranscript(id, first.id, signal);
    if (signal?.aborted || chatId.value !== id) return;
    const known = new Set(messages.value.map((message) => message.id));
    messages.value = [...page.items.filter((item) => !known.has(item.id)), ...messages.value];
    olderLoaded = true;
    hasOlder.value = page.hasMore;
    await nextTick();
    if (transcriptElement.value)
      transcriptElement.value.scrollTop += transcriptElement.value.scrollHeight - previousHeight;
  } catch (cause) {
    if (!signal?.aborted) showError(cause);
  } finally {
    if (!signal?.aborted) loadingOlder.value = false;
  }
}

watch(
  chatId,
  (id) => {
    selection?.abort();
    selection = new AbortController();
    detail.value = undefined;
    snapshot.value = undefined;
    messages.value = [];
    createdTasks.value = [];
    olderLoaded = false;
    followingLatest = true;
    hasOlder.value = false;
    loadingOlder.value = false;
    error.value = '';
    loading.value = !!id || !sessionsLoaded.value;
    if (id) void refreshConversation();
  },
  { immediate: true }
);

watch(streamingText, () => {
  if (atBottom()) void scrollToEnd();
});

watch([activeImageTool, imageProgress], () => {
  if (followingLatest) void scrollToEnd();
});

watch(composerElement, (element, _, onCleanup) => {
  if (!element || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    const follow = atBottom();
    composerHeight.value = element.offsetHeight;
    if (follow) void scrollToEnd();
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});

watch(transcriptElement, (element, _, onCleanup) => {
  if (!element || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    if (followingLatest) void scrollToEnd();
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});

async function submit() {
  if (!canSend.value) return;
  const typed = draft.value.trim();
  const content = typed || t('chat.seeAttachments');
  const images = inputImages.value;
  const files = inputFiles.value;
  if (retry?.content !== content || retry.images !== images || retry.files !== files)
    retry = { content, images, files, id: createUuid() };
  sending.value = true;
  error.value = '';
  try {
    await startAgentRun({
      purpose: 'chat',
      task: content,
      idempotencyKey: retry.id,
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
    });
    if (draft.value.trim() === typed) draft.value = '';
    if (inputImages.value === images) inputImages.value = [];
    if (inputFiles.value === files) inputFiles.value = [];
    retry = undefined;
    await refreshSessions();
    await refreshConversation();
  } catch (cause) {
    showError(cause);
  } finally {
    sending.value = false;
  }
}

function removeImage(index: number) {
  inputImages.value = inputImages.value.filter((_, position) => position !== index);
}

async function selectAttachments(event: Event) {
  const input = event.target as HTMLInputElement;
  const selected = Array.from(input.files ?? []);
  input.value = '';
  if (selected.length === 0 || choosingAttachments.value) return;
  const pictureTypes = ['image/png', 'image/jpeg', 'image/webp'];
  const pictures = selected.filter((file) => pictureTypes.includes(file.type));
  const files = selected.filter((file) => !pictureTypes.includes(file.type));
  if (pictures.length + inputImages.value.length > 4) {
    error.value = t('agent.images.limit');
    return;
  }
  if (
    files.length + inputFiles.value.length > MAX_AGENT_FILES ||
    files.reduce((total, file) => total + file.size, 0) > MAX_AGENT_FILE_BYTES
  ) {
    error.value = t('chat.fileLimit');
    return;
  }
  error.value = '';
  choosingAttachments.value = true;
  try {
    const newFiles = [...inputFiles.value];
    for (const file of files) {
      const url = await readDataUrl(file);
      newFiles.push({ name: file.name, data: url.slice(url.indexOf(',') + 1) });
    }
    if (files.length && !AgentInputFilesSchema.safeParse(newFiles).success) {
      error.value = t('chat.fileInvalid');
      return;
    }
    const newImages = [...inputImages.value];
    for (const file of pictures) newImages.push(await prepareInputImage(file));
    inputFiles.value = newFiles;
    inputImages.value = newImages;
  } catch (cause) {
    showError(cause);
  } finally {
    choosingAttachments.value = false;
  }
}

function removeFile(index: number) {
  inputFiles.value = inputFiles.value.filter((_, position) => position !== index);
}

async function stop() {
  const current = run.value;
  const selected = task.value;
  if (!current || !selected || !active.value || stopping.value) return;
  stopping.value = true;
  error.value = '';
  try {
    await cancelAgentRun({
      runId: current.id,
      expectedRunVersion: current.version,
      expectedTaskVersion: selected.version,
      idempotencyKey: createUuid(),
    });
    await refreshConversation();
  } catch (cause) {
    showError(cause);
  } finally {
    stopping.value = false;
  }
}

onMounted(() => {
  unsubscribe = subscribeAgent({
    onSnapshot: () => {
      void refreshConversation();
    },
    onEvent(event) {
      if (event.runId !== run.value?.id) return;
      const current = snapshot.value;
      if (current && current.runId === event.runId)
        snapshot.value = reduceAgentSnapshot(current, event);
      if (
        event.operation === 'state' &&
        event.state.status === 'running' &&
        run.value?.status !== 'running'
      )
        void refreshConversation();
      if (
        event.operation === 'state' &&
        ['settled', 'failed', 'cancelled', 'paused'].includes(event.state.status)
      ) {
        void refreshConversation();
        void refreshSessions().catch(showError);
      }
    },
  });
  async function poll() {
    try {
      if (!document.hidden) {
        await refreshSessions();
        await refreshConversation();
      }
    } catch (cause) {
      if (!lifecycle.signal.aborted) showError(cause);
    } finally {
      if (!lifecycle.signal.aborted) timer = setTimeout(poll, active.value ? 4000 : 12000);
    }
  }
  void poll();
});
onUnmounted(() => {
  lifecycle.abort();
  selection?.abort();
  unsubscribe?.();
  clearTimeout(timer);
});
</script>

<template>
  <section
    class="chat-page"
    :aria-label="t('sidebar.chat')"
    :style="{ '--composer-height': composerHeight + 'px' }"
    :class="{ 'has-composer': !archived }"
  >
    <header v-if="archived || archives.length" class="chat-archive-bar">
      <span v-if="archived" class="chat-archive-title">{{ task?.title }}</span>
      <a v-if="archived" class="text-button" href="#/chat">{{ t('chat.back') }}</a>
      <details v-else-if="archives.length" class="chat-archives">
        <summary>{{ t('chat.archives') }}</summary>
        <nav :aria-label="t('chat.archives')">
          <a
            v-for="session in archives"
            :key="session.id"
            :href="'#/chat/' + encodeURIComponent(session.id)"
            :title="session.title"
          >
            {{ session.title }} <small>{{ session.projectName }}</small>
          </a>
        </nav>
      </details>
    </header>
    <div
      ref="transcriptElement"
      class="chat-transcript"
      :aria-label="t('chat.conversation')"
      @scroll.passive="updateFollowing"
    >
      <div class="chat-thread">
        <button
          v-if="hasOlder"
          class="text-button chat-older"
          type="button"
          :disabled="loadingOlder"
          @click="loadOlder"
        >
          {{ t('chat.older') }}
        </button>
        <p v-if="loading && !messages.length" class="chat-empty">{{ t('label.loading') }}</p>
        <p v-else-if="!chatId && !messages.length" class="chat-empty">{{ t('chat.empty') }}</p>
        <p v-if="archived && error" class="chat-error" role="alert">{{ error }}</p>
        <template v-for="message in messages" :key="message.id">
          <div
            class="chat-message"
            :class="message.role === 'user' ? 'chat-user' : 'chat-assistant'"
          >
            <span class="sr-only">{{
              t(message.role === 'user' ? 'chat.you' : 'chat.agent')
            }}</span>
            <p v-if="message.role === 'user'">{{ message.text }}</p>
            <MarkdownText v-else :text="message.text" />
            <div v-if="message.inputImages?.length" class="chat-input-images">
              <a
                v-for="image in message.inputImages"
                :key="image.id"
                :href="agentImageUrl(image.runId, image.id)"
                target="_blank"
                rel="noopener"
                :title="t('chat.openImage')"
              >
                <img
                  :src="agentImageUrl(image.runId, image.id)"
                  :alt="image.label ?? t('chat.attachedImage')"
                  loading="lazy"
                  :width="image.width"
                  :height="image.height"
                />
              </a>
            </div>
            <ul v-if="message.files?.length" class="chat-files">
              <li v-for="file in message.files" :key="file.id">
                <AppIcon name="paperclip" />{{ file.name }}
              </li>
            </ul>
          </div>
          <div v-if="message.images?.length" class="chat-images">
            <a
              v-for="image in message.images"
              :key="image.id"
              :href="agentImageUrl(image.runId, image.id)"
              :style="{
                '--image-width': image.width + 'px',
                '--image-ratio': image.width / image.height,
              }"
              target="_blank"
              rel="noopener"
              :title="t('chat.openImage')"
            >
              <img
                :src="agentImageUrl(image.runId, image.id)"
                :alt="image.label ?? t('chat.generatedImage')"
                :width="image.width"
                :height="image.height"
                loading="lazy"
                decoding="async"
              />
            </a>
          </div>
        </template>
        <div v-if="streamingText" class="chat-message chat-assistant">
          <span class="sr-only">{{ t('chat.agent') }}</span>
          <MarkdownText :text="streamingText" />
        </div>
        <ChatImageProgress v-if="active && activeImageTool" :progress="imageProgress" />
        <p v-else-if="active" class="chat-progress" role="status">
          {{ run?.status === 'queued' ? t('chat.queued') : t('chat.replying') }}
        </p>
        <p
          v-else-if="run && ['failed', 'interrupted', 'cancelled'].includes(run.status)"
          class="chat-progress"
          role="status"
        >
          {{ runStatusLabel(run.status, snapshot?.status) }}
          <span v-if="run.reason"> · {{ run.reason }}</span>
        </p>
        <details v-if="createdTasks.length" class="chat-created">
          <summary>{{ t('chat.createdTasks', { count: createdTasks.length }) }}</summary>
          <ul>
            <li v-for="created in createdTasks" :key="created.id">
              <a :href="'#/agent/' + encodeURIComponent(created.id)">{{ created.title }}</a>
            </li>
          </ul>
        </details>
      </div>
    </div>
    <form v-if="!archived" ref="composerElement" class="chat-composer" @submit.prevent="submit">
      <p v-if="error" class="chat-error" role="alert">{{ error }}</p>
      <div v-if="dictationPreview" class="chat-dictation-preview">
        <small>{{ t('speech.livePreview') }}</small>
        <p ref="dictationPreviewElement" role="status">{{ dictationPreview }}</p>
      </div>
      <AgentImageAttachments
        v-if="inputImages.length"
        :images="inputImages"
        compact
        :disabled="sending || choosingAttachments"
        @remove="removeImage"
      />
      <ul v-if="inputFiles.length" class="chat-files chat-draft-files">
        <li v-for="(file, index) in inputFiles" :key="index">
          <AppIcon name="paperclip" />{{ file.name }}
          <button
            type="button"
            class="quiet-button"
            :disabled="sending || choosingAttachments"
            @click="removeFile(index)"
          >
            {{ t('chat.removeFile') }}
          </button>
        </li>
      </ul>
      <label class="sr-only" for="chat-message">{{ t('chat.message') }}</label>
      <textarea
        id="chat-message"
        v-model="draft"
        rows="2"
        maxlength="65536"
        :placeholder="t('chat.message')"
        @keydown.ctrl.enter.prevent="submit"
        @keydown.meta.enter.prevent="submit"
      ></textarea>
      <div class="chat-actions">
        <label class="chat-attachment-picker quiet-button" :title="t('chat.addAttachments')">
          <AppIcon name="paperclip" />
          <input
            type="file"
            class="sr-only"
            :aria-label="t('chat.addAttachments')"
            multiple
            :disabled="sending || choosingAttachments || !engineMode.agentsAllowed"
            @change="selectAttachments"
          />
        </label>
        <AgentDictation
          compact
          live-preview
          :disabled="sending"
          @busy="dictating = $event"
          @preview="dictationPreview = $event"
          @transcript="draft = [draft.trim(), $event].filter(Boolean).join(' ')"
        />
        <button v-if="active" class="quiet-button" type="button" :disabled="stopping" @click="stop">
          <AppIcon name="stop" />{{ t('chat.stop') }}
        </button>
        <button v-else class="primary-button" type="submit" :disabled="!canSend">
          <AppIcon name="send" />{{ t('chat.send') }}
        </button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.chat-page {
  --chat-content-width: 700px;
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.chat-archive-bar,
.chat-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.chat-archive-bar {
  position: relative;
  max-width: var(--chat-content-width);
  margin-inline: var(--chat-gutter);
  justify-content: flex-end;
  padding-top: 8px;
}
.chat-archive-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--dim);
}
.chat-archives {
  color: var(--dim);
  font-size: 13px;
}
.chat-archives summary {
  cursor: pointer;
}
.chat-archives nav {
  position: absolute;
  z-index: 3;
  top: 100%;
  inset-inline-end: 0;
  width: min(320px, 100%);
  max-height: 35dvh;
  overflow: auto;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--raised);
  box-shadow: 0 6px 16px rgb(0 0 0 / 25%);
}
.chat-archives nav a {
  display: block;
  padding: 8px;
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-archives nav a:hover,
.chat-archives nav a:focus-visible {
  background: var(--accent-soft);
}
.chat-archives nav small {
  display: block;
  color: var(--dim);
}
.chat-transcript {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 18px var(--chat-gutter) 12px;
}
.has-composer .chat-transcript {
  padding-bottom: calc(max(var(--composer-height), 72px) + 32px);
  scroll-padding-bottom: calc(max(var(--composer-height), 72px) + 32px);
}
.chat-thread {
  max-width: var(--chat-content-width);
}
.chat-message {
  margin: 0 0 17px;
  padding: 5px 0;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.chat-message p {
  margin: 0;
  white-space: pre-wrap;
}
.chat-images {
  display: grid;
  justify-items: start;
  gap: 12px;
  margin: 0 0 17px;
}
.chat-images a {
  display: block;
  width: min(100%, var(--image-width), calc(min(58dvh, 550px) * var(--image-ratio)));
}
.chat-images img {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: var(--image-ratio);
  border: 1px solid var(--border);
  border-radius: 10px;
}
.chat-user {
  max-width: min(90%, 600px);
  width: fit-content;
  margin-left: auto;
  border: 1px solid var(--border);
  background: var(--raised);
  border-radius: 12px 12px 3px 12px;
  padding: 9px 13px;
}
.chat-progress,
.chat-empty,
.chat-created,
.chat-older {
  color: var(--dim);
  font-size: 13px;
}
.chat-created {
  margin-top: 20px;
}
.chat-created a {
  color: var(--accent);
}
.chat-input-images {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
.chat-input-images img {
  display: block;
  width: auto;
  height: 72px;
  max-width: min(144px, 100%);
  object-fit: contain;
  border-radius: 6px;
}
.chat-error {
  margin: 0;
  color: var(--error);
  font-size: 13px;
}
.chat-composer {
  position: absolute;
  z-index: 2;
  inset-inline: var(--chat-gutter);
  bottom: max(12px, env(safe-area-inset-bottom));
  max-width: var(--chat-content-width);
  margin-inline: 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: 0 6px 26px rgb(0 0 0 / 40%);
}
.chat-composer > .chat-error,
.chat-composer > .image-attachments {
  grid-column: 1 / -1;
}
.chat-composer > .image-attachments {
  min-width: 0;
  overflow-x: auto;
}
.chat-composer :deep(.image-previews) {
  flex-wrap: nowrap;
  margin-top: 0;
}
.chat-composer :deep(.image-previews li) {
  flex: 0 0 88px;
}
.chat-composer textarea {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  max-height: calc(var(--conversation-height, 100dvh) * 0.24);
  resize: vertical;
  font-size: 16px;
}
.chat-actions > button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  white-space: nowrap;
}
.chat-actions .app-icon {
  width: 15px;
  height: 15px;
}
.chat-dictation-preview {
  grid-column: 1 / -1;
  min-width: 0;
  padding: 0.4rem 0.65rem;
  border-inline-start: 2px solid var(--ok);
  color: var(--text-muted);
}
.chat-dictation-preview p {
  max-height: 6rem;
  overflow: auto;
  overflow-wrap: anywhere;
  margin: 0.15rem 0 0;
  color: var(--text);
}
.chat-attachment-picker {
  display: grid;
  place-items: center;
  min-width: 44px;
  min-height: 44px;
  cursor: pointer;
}
.chat-attachment-picker:focus-within {
  outline: 2px solid var(--ok);
}
.chat-files {
  list-style: none;
  padding: 0;
  margin: 0.3rem 0;
}
.chat-draft-files {
  grid-column: 1 / -1;
}
.chat-files li {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  overflow-wrap: anywhere;
}
@media (max-width: 440px) {
  .chat-composer {
    grid-template-columns: minmax(0, 1fr);
  }
  .chat-actions {
    justify-content: flex-end;
  }
}
</style>
