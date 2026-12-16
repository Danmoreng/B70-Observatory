<script setup lang="ts">
import './composables/useAppearance.js';
import { defineAsyncComponent } from 'vue';
import type { RequestSummary } from '@observatory/contracts';
import type { RequestWindow } from './lib/chart.js';
const XeStudio = defineAsyncComponent(() => import('./studio/XeStudio.vue'));
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useObservatory } from './composables/useObservatory.js';
import { useAppRoute } from './composables/useAppRoute.js';
import { useMetricHistory } from './composables/useMetricHistory.js';
import {
  formatBytes,
  formatFixed,
  formatInteger,
  formatMsAsSeconds,
  formatPercent,
  formatUptime,
} from './lib/format.js';
import TelemetryCard from './components/TelemetryCard.vue';
import TimeChart from './components/TimeChart.vue';
import CheckRow from './components/CheckRow.vue';
import RequestList from './components/RequestList.vue';
import MemoryPanel from './components/MemoryPanel.vue';
import AgentCockpit from './components/AgentCockpit.vue';
import ChatPage from './components/ChatPage.vue';
import WorkbenchBreadcrumb from './components/WorkbenchBreadcrumb.vue';
import ComputerKpis from './components/ComputerKpis.vue';
import WorkspaceHome from './components/WorkspaceHome.vue';
import AgentProjectBrowser from './components/agent/AgentProjectBrowser.vue';
import AppSidebar from './components/AppSidebar.vue';
import AppFooter from './components/AppFooter.vue';
import CollapsibleSection from './components/CollapsibleSection.vue';
import LoginScreen from './components/LoginScreen.vue';
import RangePicker from './components/RangePicker.vue';
import SettingsPage from './components/SettingsPage.vue';
import EngineMetricsPanel from './components/EngineMetricsPanel.vue';
import { engineMode, useEngineModePolling } from './composables/useEngineMode.js';
import { clearAgentCockpitCache } from './composables/useAgentCockpit.js';
import { t } from './lib/i18n.js';
import NotificationHost from './components/NotificationHost.vue';
import { useNotification } from './composables/useNotifications.js';

const obs = useObservatory();
const {
  auth,
  authError,
  signingOut,
  loginRequired,
  signIn,
  signOut,
  connection,
  sync,
  health,
  telemetry,
  system,
  telemetryCurrent,
  systemCurrent,
  metricRevision,
  requestRevision,
  uptime,
  status,
  startLive,
} = obs;
useNotification(authError, 'auth');
const enabled = computed(() => auth.value === 'signed-in');
useEngineModePolling(enabled);
const { appRoute } = useAppRoute();
const metrics = useMetricHistory({
  enabled: computed(() => enabled.value && ['overview', 'hardware'].includes(appRoute.page)),
  historyGroup: computed(() => (appRoute.page === 'overview' ? 'gpu' : undefined)),
  revision: metricRevision,
  telemetry,
  system,
  connection,
  onError: obs.handleDataError,
});
const { rangeIndex, range, from, end, charts, loading } = metrics;
const minutes = computed(() => range.value.minutes);
const historyHeading = ref<HTMLElement>();
const focusedRequest = ref<RequestSummary | null>(null);
const requestWindow = computed<RequestWindow | undefined>(() => {
  const request = focusedRequest.value;
  if (!request) return undefined;
  const start = Date.parse(request.startedAtUtc);
  const finish = request.completedAtUtc
    ? Date.parse(request.completedAtUtc)
    : request.status === 'in_progress'
      ? end.value
      : start + (request.durationMs ?? 0);
  if (finish <= from.value || start >= end.value || finish <= start) return undefined;
  const firstToken = request.ttftMs === undefined ? undefined : start + request.ttftMs;
  return {
    start,
    end: finish,
    ...(firstToken !== undefined && firstToken <= finish ? { firstToken } : {}),
  };
});
const engineOpen = ref(false);
const cacheOpen = ref(false);
const systemOpen = ref(false);
const taskFocused = computed(() => appRoute.page === 'agent' && appRoute.taskId !== undefined);
const chatFocused = computed(() => appRoute.page === 'chat');
const visibleHeight = ref<number>();
const visibleTop = ref(0);
const chatKeyboardOpen = ref(false);
let viewportFrame = 0;
function measureViewport(): void {
  const viewport = window.visualViewport;
  visibleHeight.value = viewport?.height || window.innerHeight;
  visibleTop.value = viewport?.offsetTop ?? 0;
  chatKeyboardOpen.value = viewport?.scale === 1 && visibleHeight.value < window.innerHeight - 80;
}
function updateViewport(): void {
  if (viewportFrame) return;
  viewportFrame = window.requestAnimationFrame(() => {
    viewportFrame = 0;
    measureViewport();
  });
}
onMounted(() => {
  measureViewport();
  window.addEventListener('resize', updateViewport);
  window.visualViewport?.addEventListener('resize', updateViewport);
  window.visualViewport?.addEventListener('scroll', updateViewport);
});
onUnmounted(() => {
  window.cancelAnimationFrame(viewportFrame);
  window.removeEventListener('resize', updateViewport);
  window.visualViewport?.removeEventListener('resize', updateViewport);
  window.visualViewport?.removeEventListener('scroll', updateViewport);
});

const sidebarMedia = globalThis.matchMedia?.('(max-width: 900px)');
const sidebarCollapsed = ref(sidebarMedia?.matches ?? false);
function collapseSidebarOnNarrowViewport(event: MediaQueryListEvent): void {
  if (event.matches) sidebarCollapsed.value = true;
}
onMounted(() => sidebarMedia?.addEventListener('change', collapseSidebarOnNarrowViewport));
onUnmounted(() => sidebarMedia?.removeEventListener('change', collapseSidebarOnNarrowViewport));
async function submitSignOut(): Promise<void> {
  clearAgentCockpitCache();
  await signOut();
}
const chartGroups = computed(() => {
  return [
    { key: 'requests', title: t('chart.requests'), percent: false },
    { key: 'tokens', title: t('chart.tokens'), percent: false },
    { key: 'gpu', title: t('chart.gpu'), percent: true },
    { key: 'host', title: t('chart.host'), percent: true },
    { key: 'cache', title: t('chart.cache'), percent: true },
  ].map((group) => ({
    ...group,
    series: charts.value.filter((s) => s.group === group.key),
    error: charts.value.find((s) => s.group === group.key && s.error)?.error,
  }));
});
const gpuChart = computed(() => chartGroups.value.find((chart) => chart.key === 'gpu'));
const cacheChart = computed(() => chartGroups.value.find((chart) => chart.key === 'cache'));
const prefixHint = computed(() => {
  const prefix = telemetry.value?.prefixCache;
  return !prefix
    ? t('prefix.notReported')
    : prefix.queriedTokens === 0
      ? t('prefix.none')
      : t('prefix.hint', {
          hits: formatInteger(prefix.hitTokens),
          queries: formatInteger(prefix.queriedTokens),
        });
});
const mtpHint = computed(() => {
  const mtp = telemetry.value?.mtp;
  return !mtp
    ? t('mtp.notReported')
    : mtp.draftTokens === 0
      ? t('mtp.none')
      : t('mtp.hint', {
          accepted: formatInteger(mtp.acceptedTokens),
          draft: formatInteger(mtp.draftTokens),
        });
});
</script>

<template>
  <main
    class="stage"
    :style="
      (taskFocused || chatFocused) && visibleHeight
        ? {
            '--conversation-height': `${visibleHeight}px`,
            ...(chatFocused ? { '--chat-viewport-top': `${visibleTop}px` } : {}),
          }
        : undefined
    "
    :class="{
      'login-stage': !enabled,
      'app-stage': enabled,
      'sidebar-collapsed': enabled && sidebarCollapsed,
      'conversation-stage': enabled && taskFocused,
      'chat-stage': enabled && chatFocused,
      'chat-keyboard-open': enabled && chatFocused && chatKeyboardOpen,
      'studio-stage': enabled && ['studio', 'gallery'].includes(appRoute.page),
    }"
  >
    <AppSidebar
      v-if="enabled"
      :page="appRoute.page"
      :collapsed="sidebarCollapsed"
      :connection="connection"
      :sync="sync"
      :login-required="loginRequired"
      :signing-out="signingOut"
      @toggle="sidebarCollapsed = !sidebarCollapsed"
      @sign-out="submitSignOut"
    />
    <div class="stage-content">
      <header v-if="auth === 'checking'" class="masthead">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">B70</div>
          <div>
            <h1>B70 Observatory</h1>
          </div>
        </div>
      </header>

      <section v-if="auth === 'checking'" class="panel state" aria-busy="true">
        <h2>{{ t('app.checking') }}</h2>
      </section>
      <LoginScreen v-else-if="!enabled" :auth="auth" :error="authError" @submit="signIn" />

      <template v-else>
        <WorkbenchBreadcrumb v-if="appRoute.page !== 'gallery'" />
        <XeStudio
          v-if="appRoute.page === 'studio' || appRoute.page === 'gallery'"
          :gallery="appRoute.page === 'gallery'"
        />
        <WorkspaceHome
          v-else-if="appRoute.page === 'overview'"
          :system="system"
          :current="systemCurrent"
          :text-recipe="engineMode.model"
          :model="telemetryCurrent ? telemetry?.model : undefined"
        >
          <template #kpis>
            <ComputerKpis
              :system="system"
              :telemetry="telemetry"
              :system-current="systemCurrent"
              :telemetry-current="telemetryCurrent"
            />
          </template>
          <template #chart>
            <TimeChart
              v-if="gpuChart"
              :title="gpuChart.title"
              :series="gpuChart.series"
              :from="from"
              :to="end"
              :percent="true"
              :loading="loading"
              :error="gpuChart.error"
              @retry="metrics.refresh"
            >
              <template #controls><RangePicker v-model="rangeIndex" /></template>
            </TimeChart>
          </template>
        </WorkspaceHome>
        <MemoryPanel v-else-if="appRoute.page === 'memory'" />
        <SettingsPage v-else-if="appRoute.page === 'settings'" />
        <template v-else-if="appRoute.page === 'hardware'">
          <EngineMetricsPanel>
            <ComputerKpis
              :system="system"
              :telemetry="telemetry"
              :system-current="systemCurrent"
              :telemetry-current="telemetryCurrent"
            />
          </EngineMetricsPanel>
          <section
            v-if="status.tone !== 'ok' && engineMode.mode === 'text'"
            class="status-bar"
            :class="status.tone"
            :aria-label="t('app.statusAria')"
            role="status"
          >
            <span class="status-dot" aria-hidden="true"></span>
            <div>
              <h2 class="beacon-status">{{ status.title }}</h2>
              <p>{{ status.detail }}</p>
            </div>
            <button
              v-if="connection !== 'connected' && sync === 'none'"
              class="quiet-button retry"
              type="button"
              @click="startLive"
            >
              {{ t('app.retryNow') }}
            </button>
          </section>

          <div ref="historyHeading" class="overview-heading computer-history-range">
            <RangePicker v-model="rangeIndex" />
            <div
              v-if="requestWindow && focusedRequest"
              class="request-chart-selection"
              role="status"
            >
              <b>{{ t('requests.selectedChart', { id: focusedRequest.id.slice(0, 8) }) }}</b>
              <template v-if="requestWindow.firstToken !== undefined">
                <span class="first-token-phase">{{ t('requests.beforeFirstToken') }}</span>
                <span class="response-phase">{{ t('requests.responsePhase') }}</span>
              </template>
              <span v-else>{{ t('requests.duration') }}</span>
            </div>
          </div>
          <div class="chart-grid computer-charts">
            <template
              v-for="chart in chartGroups.filter((group) => group.key !== 'cache')"
              :key="chart.key"
            >
              <RequestList
                v-if="chart.key === 'host'"
                class="request-history-panel"
                :enabled="enabled"
                :minutes="minutes"
                :revision="requestRevision"
                @error="obs.handleDataError"
                @selection="focusedRequest = $event"
                @show-charts="historyHeading?.scrollIntoView({ block: 'start' })"
              />
              <TimeChart
                :class="{ 'request-load-chart': chart.key === 'requests' }"
                :title="chart.title"
                :subtitle="
                  chart.key === 'requests' || chart.key === 'tokens'
                    ? t('chart.peakHistory', { seconds: range.bucket })
                    : undefined
                "
                :series="chart.series"
                :from="from"
                :to="end"
                :percent="chart.percent"
                :loading="loading"
                :error="chart.error"
                :request-window="requestWindow"
                group="observatory-overview"
                @retry="metrics.refresh"
              />
            </template>
          </div>
          <CollapsibleSection v-model:open="engineOpen" :title="t('workbench.engine')">
            <section class="kpi-grid secondary-kpis">
              <TelemetryCard
                :title="t('kpi.activeRequests')"
                :value="formatInteger(telemetry?.requests?.running)"
                :hint="t('kpi.inQueue', { count: formatInteger(telemetry?.requests?.waiting) })"
                :stale="!telemetryCurrent"
              />
              <TelemetryCard
                :title="t('kpi.firstToken')"
                :value="formatFixed(telemetry?.latency?.ttftAvgMs, 0)"
                unit="ms"
                :hint="t('kpi.ttftHint')"
                :stale="!telemetryCurrent"
              />
              <TelemetryCard
                title="KV-Cache"
                :value="formatFixed(telemetry?.kvCacheUsagePercent)"
                unit="%"
                :meter="telemetry?.kvCacheUsagePercent"
                :stale="!telemetryCurrent"
              />
            </section>
          </CollapsibleSection>
          <CollapsibleSection
            v-model:open="cacheOpen"
            class="detail-section"
            :title="t('app.cacheSection')"
            :note="t('app.cacheNote')"
          >
            <template #default>
              <div class="kpi-grid secondary-kpis">
                <TelemetryCard
                  :title="t('kpi.prefixHits')"
                  :value="formatPercent(telemetry?.prefixCache?.hitRate)"
                  :hint="prefixHint"
                  :stale="!telemetryCurrent"
                />
                <TelemetryCard
                  :title="t('kpi.mtpAcceptance')"
                  :value="formatPercent(telemetry?.mtp?.acceptanceRate)"
                  :hint="mtpHint"
                  :stale="!telemetryCurrent"
                />
                <TelemetryCard
                  :title="t('kpi.finishedRequests')"
                  :value="formatInteger(telemetry?.requestsFinished?.total)"
                  :hint="
                    t('kpi.avgDuration', {
                      duration: formatMsAsSeconds(telemetry?.latency?.e2eAvgMs),
                    })
                  "
                  :stale="!telemetryCurrent"
                />
              </div>
              <TimeChart
                v-if="cacheOpen && cacheChart"
                :title="cacheChart.title"
                :series="cacheChart.series"
                :from="from"
                :to="end"
                percent
                :loading="loading"
                :error="cacheChart.error"
                @retry="metrics.refresh"
              />
            </template>
          </CollapsibleSection>
          <CollapsibleSection
            v-model:open="systemOpen"
            class="detail-section"
            :title="t('app.systemSection')"
          >
            <template #default>
              <div class="diagnostics-grid">
                <section>
                  <h3>{{ t('app.services') }}</h3>
                  <p v-if="connection !== 'connected'" class="section-caption">
                    {{ t('app.lastKnown') }}
                  </p>
                  <ul class="check-list">
                    <CheckRow
                      v-for="check in health?.checks ?? []"
                      :key="check.name"
                      :check="check"
                    />
                  </ul>
                </section>
                <section>
                  <h3>{{ t('app.host') }}</h3>
                  <dl class="host-facts">
                    <div>
                      <dt>{{ t('app.disk') }}</dt>
                      <dd>
                        {{ formatBytes(system?.disk?.usedBytes) }} /
                        {{ formatBytes(system?.disk?.totalBytes) }}
                      </dd>
                    </div>
                    <div>
                      <dt>{{ t('app.mountPoint') }}</dt>
                      <dd>{{ system?.disk?.path ?? '–' }}</dd>
                    </div>
                    <div>
                      <dt>{{ t('app.processes') }}</dt>
                      <dd>
                        {{
                          t('app.processesDetail', {
                            total: formatInteger(system?.process?.count),
                            active: formatInteger(system?.process?.running),
                          })
                        }}
                      </dd>
                    </div>
                    <div>
                      <dt>Observatory-RAM</dt>
                      <dd>{{ formatBytes(system?.process?.observatoryRssBytes) }}</dd>
                    </div>
                  </dl>
                </section>
              </div>
            </template>
          </CollapsibleSection>
          <AppFooter :version="health?.version ?? '–'" :uptime="formatUptime(uptime)" />
        </template>
        <ChatPage v-else-if="appRoute.page === 'chat'" />
        <template v-else-if="appRoute.page === 'agent'">
          <AgentCockpit />
          <AppFooter
            v-if="!taskFocused"
            scope="Agent Cockpit"
            :version="health?.version ?? '–'"
            :uptime="formatUptime(uptime)"
          />
        </template>
        <template v-else>
          <AgentProjectBrowser />
          <AppFooter
            scope="Agent Cockpit"
            :version="health?.version ?? '–'"
            :uptime="formatUptime(uptime)"
          />
        </template>
      </template>
    </div>
  </main>
  <NotificationHost />
</template>
