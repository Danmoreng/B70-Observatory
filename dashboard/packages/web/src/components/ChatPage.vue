<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue';
import type {
  AgentProject,
  AgentRunSnapshot,
  ChatTranscriptPage,
  DurableTaskDetail,
  DurableTaskMessage,
  DurableTaskSummary,
} from '@observatory/contracts';
import {
  cancelAgentRun,
  continueAgentTask,
  fetchAgentChats,
  fetchAgentProjects,
  fetchAgentTask,
  fetchChatTranscript,
  startAgentRun,
  subscribeAgent,
} from '../lib/api.js';
import { appRoute, navigateTo, syncAppRoute } from '../composables/useAppRoute.js';
import { engineMode } from '../composables/useEngineMode.js';
import { reduceAgentSnapshot } from '../composables/useAgentCockpit.js';
import { t } from '../lib/i18n.js';
import { runStatusLabel } from '../lib/labels.js';
import { createUuid } from '../lib/uuid.js';
import AgentDictation from './agent/AgentDictation.vue';
import AppIcon from './AppIcon.vue';
import MarkdownText from './MarkdownText.vue';

const sessions = shallowRef<DurableTaskSummary[]>([]);
const projects = shallowRef<AgentProject[]>([]);
const detail = shallowRef<DurableTaskDetail>();
const snapshot = shallowRef<AgentRunSnapshot>();
const messages = shallowRef<DurableTaskMessage[]>([]);
const createdTasks = shallowRef<ChatTranscriptPage['createdTasks']>([]);
const selectedProject = ref('');
const hasOlder = ref(false);
const loadingOlder = ref(false);
const loading = ref(true);
const sending = ref(false);
const stopping = ref(false);
const dictating = ref(false);
const error = ref('');
const historyOpen = ref(false);
const transcriptElement = ref<HTMLElement>();
const drafts = reactive(new Map<string, string>());
const chatId = computed(() => (appRoute.chatId === 'new' ? undefined : appRoute.chatId));
const draftKey = computed(() => chatId.value ?? 'new');
const draft = computed({
  get: () => drafts.get(draftKey.value) ?? '',
  set: (value: string) => drafts.set(draftKey.value, value),
});
const task = computed(
  () => detail.value?.task ?? sessions.value.find((item) => item.id === chatId.value)
);
const run = computed(() => task.value?.latestRun);
const active = computed(() => ['queued', 'starting', 'running'].includes(run.value?.status ?? ''));
const canSend = computed(
  () =>
    !!draft.value.trim() &&
    engineMode.value.agentsAllowed &&
    !loading.value &&
    !sending.value &&
    !dictating.value &&
    !active.value &&
    (chatId.value === undefined ? !!selectedProject.value : !!detail.value)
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
let refreshing: Promise<void> | undefined;
let refreshAgain = false;
let retry: { content: string; thread: string; id: string } | undefined;

function showError(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : t('chat.unavailable');
}

async function refreshSessions() {
  const { items } = await fetchAgentChats(lifecycle.signal);
  if (lifecycle.signal.aborted) return;
  sessions.value = items;
  if (appRoute.page === 'chat' && appRoute.chatId === undefined && items[0]) {
    history.replaceState(null, '', '#/chat/' + encodeURIComponent(items[0].id));
    syncAppRoute();
  }
}

function atBottom() {
  const el = transcriptElement.value;
  return el === undefined || el.scrollHeight - el.scrollTop - el.clientHeight < 72;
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
  () => appRoute.chatId,
  () => {
    const id = chatId.value;
    selection?.abort();
    selection = new AbortController();
    detail.value = undefined;
    snapshot.value = undefined;
    messages.value = [];
    createdTasks.value = [];
    olderLoaded = false;
    hasOlder.value = false;
    loadingOlder.value = false;
    error.value = '';
    loading.value = !id ? projects.value.length === 0 : true;
    historyOpen.value = false;
    if (id) void refreshConversation();
    else if (appRoute.chatId === undefined) void refreshSessions().catch(showError);
  },
  { immediate: true }
);

watch(streamingText, () => {
  if (atBottom()) void scrollToEnd();
});

async function submit() {
  if (!canSend.value) return;
  const id = chatId.value;
  const key = draftKey.value;
  const content = draft.value.trim();
  const projectId = selectedProject.value;
  const thread = id ?? 'new:' + projectId;
  if (retry?.thread !== thread || retry.content !== content)
    retry = { content, thread, id: createUuid() };
  sending.value = true;
  error.value = '';
  try {
    if (id) {
      await continueAgentTask({ taskId: id, message: content, idempotencyKey: retry.id });
      if (chatId.value === id) await refreshConversation();
    } else {
      const accepted = await startAgentRun({
        purpose: 'chat',
        projectId,
        task: content,
        idempotencyKey: retry.id,
      });
      await refreshSessions();
      const session = sessions.value.find((candidate) => candidate.latestRun.id === accepted.runId);
      if (!session) throw new Error(t('chat.notFound'));
      if (appRoute.page === 'chat' && (appRoute.chatId === undefined || appRoute.chatId === 'new'))
        navigateTo('chat', session.id);
    }
    if (drafts.get(key)?.trim() === content) drafts.delete(key);
    retry = undefined;
  } catch (cause) {
    showError(cause);
  } finally {
    sending.value = false;
  }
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

onMounted(async () => {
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
  try {
    const available = (await fetchAgentProjects()).filter((project) => !project.archived);
    if (lifecycle.signal.aborted) return;
    projects.value = available;
    selectedProject.value =
      available.find((project) => project.name === 'B70 Observatory')?.id ?? available[0]?.id ?? '';
  } catch (cause) {
    if (!lifecycle.signal.aborted) showError(cause);
  } finally {
    if (!chatId.value) loading.value = false;
  }
});
onUnmounted(() => {
  lifecycle.abort();
  selection?.abort();
  unsubscribe?.();
  clearTimeout(timer);
});
</script>

<template>
  <section class="chat-page" :aria-label="t('sidebar.chat')">
    <aside class="chat-history" :class="{ 'history-open': historyOpen }">
      <div class="history-heading">
        <h2>{{ t('chat.history') }}</h2>
        <button
          class="quiet-button history-toggle"
          type="button"
          :aria-expanded="historyOpen"
          @click="historyOpen = !historyOpen"
        >
          {{ t('chat.history') }}
        </button>
        <a class="quiet-button" href="#/chat/new"><AppIcon name="plus" />{{ t('chat.new') }}</a>
      </div>
      <nav :aria-label="t('chat.history')">
        <a
          v-for="session in sessions"
          :key="session.id"
          :href="'#/chat/' + encodeURIComponent(session.id)"
          :aria-current="session.id === chatId ? 'page' : undefined"
          :title="session.title"
        >
          {{ session.title }}
        </a>
      </nav>
    </aside>
    <div class="chat-main">
      <header class="chat-heading">
        <h1 :title="task?.title">{{ task?.title ?? t('chat.new') }}</h1>
        <a
          v-if="task"
          class="chat-project"
          :href="'#/projects/' + encodeURIComponent(task.projectId)"
          :title="task.projectName"
        >
          <AppIcon name="folder" /><span>{{ task.projectName }}</span>
        </a>
        <label v-else class="chat-project">
          {{ t('tasks.project') }}
          <select v-model="selectedProject" :disabled="sending">
            <option v-if="!projects.length" value="">{{ t('chat.noProject') }}</option>
            <option v-for="project in projects" :key="project.id" :value="project.id">
              {{ project.name }}
            </option>
          </select>
        </label>
      </header>
      <div ref="transcriptElement" class="chat-transcript" :aria-label="t('chat.conversation')">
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
        <div
          v-for="message in messages"
          :key="message.id"
          class="chat-message"
          :class="message.role === 'user' ? 'chat-user' : 'chat-assistant'"
        >
          <span class="sr-only">{{ t(message.role === 'user' ? 'chat.you' : 'chat.agent') }}</span>
          <p v-if="message.role === 'user'">{{ message.text }}</p>
          <MarkdownText v-else :text="message.text" />
        </div>
        <div v-if="streamingText" class="chat-message chat-assistant">
          <span class="sr-only">{{ t('chat.agent') }}</span>
          <MarkdownText :text="streamingText" />
        </div>
        <p v-if="active" class="chat-progress" role="status">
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
      <p v-if="error" class="chat-error" role="alert">{{ error }}</p>
      <form class="chat-composer" @submit.prevent="submit">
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
          <AgentDictation
            compact
            :disabled="sending"
            @busy="dictating = $event"
            @transcript="draft = [draft.trim(), $event].filter(Boolean).join(' ')"
          />
          <button
            v-if="active"
            class="quiet-button"
            type="button"
            :disabled="stopping"
            @click="stop"
          >
            <AppIcon name="stop" />{{ t('chat.stop') }}
          </button>
          <button v-else class="primary-button" type="submit" :disabled="!canSend">
            <AppIcon name="send" />{{ t('chat.send') }}
          </button>
        </div>
      </form>
    </div>
  </section>
</template>

<style scoped>
.chat-page {
  display: grid;
  grid-template-columns: minmax(150px, 218px) minmax(0, 1fr);
  width: 100%;
  max-width: 1200px;
  height: clamp(330px, calc(100dvh - 80px), 880px);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  background: var(--panel);
}
.chat-history {
  min-width: 0;
  border-right: 1px solid var(--border);
  padding: 14px 10px;
}
.history-heading,
.chat-heading,
.chat-project,
.chat-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.history-heading {
  flex-wrap: wrap;
  padding: 0 4px 10px;
}
.history-heading h2 {
  margin: 0;
  font-size: 13px;
  flex: 1;
}
.history-heading a,
.chat-actions > button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
.history-heading a {
  text-decoration: none;
}
.history-heading a .app-icon {
  width: 15px;
  height: 15px;
}
.chat-history nav {
  display: grid;
  gap: 4px;
  max-height: 65dvh;
  overflow: auto;
}
.chat-history nav a {
  text-decoration: none;
  color: var(--dim);
  padding: 8px 9px;
  border-radius: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-history nav a:hover,
.chat-history nav a[aria-current] {
  background: var(--raised);
  color: var(--text);
}
.history-toggle {
  display: none;
}
.chat-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.chat-heading {
  flex-wrap: wrap;
  padding: 14px 19px;
  border-bottom: 1px solid var(--border);
}
.chat-heading h1 {
  margin: 0;
  min-width: 0;
  flex: 1 1 160px;
  font-size: 17px;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.chat-project {
  color: var(--dim);
  font-size: 13px;
  max-width: 100%;
}
.chat-project span,
.chat-project select {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-transcript {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 18px clamp(12px, 4vw, 40px);
}
.chat-message {
  max-width: min(100%, 720px);
  margin: 0 auto 17px;
  padding: 5px 0;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.chat-message p {
  margin: 0;
  white-space: pre-wrap;
}
.chat-user {
  max-width: min(90%, 600px);
  width: fit-content;
  margin-right: 0;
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
.chat-error {
  color: var(--error);
  padding: 0 18px;
  font-size: 13px;
}
.chat-composer {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border);
}
.chat-composer textarea {
  width: 100%;
  min-width: 0;
  max-height: 24dvh;
  resize: vertical;
}
.chat-actions .app-icon,
.chat-project .app-icon {
  width: 15px;
  height: 15px;
}
@media (max-width: 650px) {
  .chat-page {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .chat-history {
    border-right: 0;
    border-bottom: 1px solid var(--border);
    padding: 8px;
  }
  .history-heading {
    padding-bottom: 0;
    justify-content: space-between;
  }
  .history-heading h2,
  .chat-history:not(.history-open) nav {
    display: none;
  }
  .history-toggle {
    display: inline-flex;
  }
  .chat-history nav {
    max-height: min(24dvh, 156px);
  }
  .chat-heading,
  .chat-composer {
    padding-inline: 10px;
  }
  .chat-composer {
    grid-template-columns: minmax(0, 1fr);
  }
  .chat-actions {
    justify-content: flex-end;
  }
}
@media (max-width: 580px) {
  .chat-page {
    height: clamp(320px, calc(100dvh - 139px), 780px);
  }
}
</style>
