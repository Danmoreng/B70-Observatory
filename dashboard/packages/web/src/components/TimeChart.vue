<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { use, connect, disconnect } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { LineChart } from 'echarts/charts';
import {
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
} from 'echarts/components';
import VChart from 'vue-echarts';
import 'vue-echarts/style.css';
import { chartOption, seriesUnit, type ChartSeries, type RequestWindow } from '../lib/chart.js';
import { t } from '../lib/i18n.js';
import { formatNumber } from '../lib/format.js';
use([
  CanvasRenderer,
  LineChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
]);
const props = defineProps<{
  title: string;
  subtitle?: string;
  series: ChartSeries[];
  from: number;
  to: number;
  percent?: boolean;
  loading?: boolean;
  error?: string;
  group?: string;
  requestWindow?: RequestWindow;
}>();
defineEmits<{ retry: [] }>();
const ready = ref(false);
const hover = { inside: false };
const units = computed(() =>
  [...new Set(props.series.map((item) => seriesUnit(item, props.percent ?? false)))].join(' / ')
);
const option = computed(() =>
  chartOption(
    props.series,
    props.from,
    props.to,
    props.percent ?? false,
    props.requestWindow,
    () => !props.group || hover.inside
  )
);
const hasData = computed(() =>
  props.series.some((series) => series.points.some((point) => point[1] !== null))
);
const accessibleSeries = computed(() =>
  props.series.map((series) => {
    let latest: number | undefined;
    let min = Infinity;
    let max = -Infinity;
    for (const [, value] of series.points) {
      if (value === null) continue;
      latest = value;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    if (latest === undefined)
      return { key: series.key, label: t('chart.summaryEmpty', { series: series.label }) };
    const unit = seriesUnit(series, props.percent ?? false);
    return {
      key: series.key,
      label: t('chart.summary', {
        series: series.label,
        latest: formatNumber(latest) + ' ' + unit,
        min: formatNumber(min) + ' ' + unit,
        max: formatNumber(max) + ' ' + unit,
      }),
    };
  })
);
onMounted(() => {
  ready.value = true;
  if (props.group) connect(props.group);
});
onUnmounted(() => {
  if (props.group) disconnect(props.group);
});
</script>

<template>
  <section class="chart-panel" :aria-label="title" :aria-busy="loading">
    <div class="section-heading">
      <div>
        <h2>{{ title }}</h2>
        <p v-if="subtitle" class="section-caption">{{ subtitle }}</p>
      </div>
      <slot name="controls"
        ><span class="chart-unit">{{ units }}</span></slot
      >
    </div>
    <div
      class="chart-canvas"
      @pointerenter="hover.inside = true"
      @pointerleave="hover.inside = false"
    >
      <VChart
        v-if="ready"
        :option="option"
        :group="group"
        autoresize
        :update-options="{ replaceMerge: ['series'] }"
        class="echart"
        aria-hidden="true"
      />
      <p v-if="!hasData" class="chart-empty">
        {{ loading ? t('chart.loading') : t('chart.empty') }}
      </p>
    </div>
    <p v-if="error" class="inline-error" role="status">
      {{ error }}
      <button type="button" class="text-button" @click="$emit('retry')">
        {{ t('chart.retry') }}
      </button>
    </p>
    <ul v-if="accessibleSeries.length && !loading" class="sr-only">
      <li v-for="summary in accessibleSeries" :key="summary.key">{{ summary.label }}</li>
    </ul>
  </section>
</template>
