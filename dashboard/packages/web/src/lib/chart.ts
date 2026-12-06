import type { EChartsOption } from 'echarts';
import { formatClock, formatFixed } from './format.js';
import { t } from './i18n.js';
import type { TimePoint } from './series.js';

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  points: TimePoint[];
  unit?: 'percent' | 'ratio' | 'watts' | 'tokens_per_second';
  axis?: 'left' | 'right';
  dashed?: boolean;
}

export function seriesUnit(series: ChartSeries, percent: boolean): string {
  if (series.unit === 'watts') return 'W';
  if (series.unit === 'percent' || series.unit === 'ratio') return '%';
  return percent ? '%' : 'tok/s';
}

function areaGradient(hexColor: string) {
  if (!/^#[0-9a-fA-F]{6}$/.test(hexColor)) {
    return { color: hexColor, opacity: 0.14 };
  }
  return {
    color: {
      type: 'linear' as const,
      x: 0,
      y: 0,
      x2: 0,
      y2: 1,
      colorStops: [
        { offset: 0, color: `${hexColor}38` },
        { offset: 1, color: `${hexColor}03` },
      ],
    },
  };
}

export function chartOption(
  series: ChartSeries[],
  from: number,
  to: number,
  percent: boolean
): EChartsOption {
  const hasPower = series.some((item) => item.unit === 'watts');
  const hasTokens = series.some((item) => item.unit === 'tokens_per_second');
  const dualAxis = hasPower || hasTokens;
  const leftColor = hasTokens
    ? (series.find((item) => item.unit === 'tokens_per_second' && item.axis !== 'right')?.color ??
      '#38bdf8')
    : '#9aa4b2';
  const rightColor = hasPower
    ? '#f59e0b'
    : (series.find((item) => item.axis === 'right')?.color ?? '#14b8a6');

  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: 'system-ui, sans-serif', color: '#9aa4b2' },
    grid: { left: 48, right: dualAxis ? 56 : 14, top: 34, bottom: 26 },
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#181a1d',
      borderColor: '#30343a',
      borderWidth: 1,
      textStyle: { color: '#edf2f7', fontSize: 12 },
      axisPointer: {
        type: 'line',
        lineStyle: {
          color: '#475569',
          width: 1,
          type: 'dashed',
        },
      },
      valueFormatter: (value) =>
        value === null || value === undefined
          ? t('chart.noMeasurement')
          : `${formatFixed(Number(value))} ${percent ? '%' : 'tok/s'}`,
    },
    legend: {
      top: 2,
      right: dualAxis ? 52 : 8,
      textStyle: { color: '#9aa4b2', fontSize: 11 },
      icon: 'roundRect',
      itemWidth: 10,
      itemHeight: 3,
      itemGap: 12,
    },
    xAxis: {
      type: 'time',
      min: from,
      max: to,
      splitNumber: 4,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: '#252a30' } },
      axisLabel: {
        color: '#9aa4b2',
        fontSize: 10,
        hideOverlap: true,
        formatter: (value) => formatClock(new Date(value).toISOString()).slice(0, 5),
      },
      axisPointer: {
        label: { formatter: (params) => formatClock(new Date(Number(params.value)).toISOString()) },
      },
    },
    yAxis: [
      {
        type: 'value',
        min: 0,
        ...(percent ? { max: 100 } : {}),
        name: percent ? '%' : hasTokens ? 'Prefill (tok/s)' : 'tok/s',
        nameGap: 10,
        splitNumber: 4,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: '#252a30' } },
        axisLabel: {
          fontSize: 10,
          color: hasTokens ? leftColor : '#9aa4b2',
          formatter: (value: number) => formatFixed(value, 0),
        },
        nameTextStyle: {
          fontSize: 10,
          color: hasTokens ? leftColor : '#9aa4b2',
        },
      },
      ...(dualAxis
        ? [
            {
              type: 'value' as const,
              position: 'right' as const,
              min: 0,
              name: hasPower ? 'W' : 'Decode (tok/s)',
              nameGap: 10,
              splitNumber: 4,
              axisLine: { show: false },
              axisTick: { show: false },
              splitLine: { show: false },
              axisLabel: {
                fontSize: 10,
                color: rightColor,
                formatter: (value: number) => formatFixed(value, 0),
              },
              nameTextStyle: {
                fontSize: 10,
                color: rightColor,
              },
            },
          ]
        : []),
    ],
    dataZoom: [{ type: 'inside', filterMode: 'none' }],
    series: series.map((s, idx) => ({
      id: s.key,
      name: s.label,
      type: 'line',
      data: s.points,
      yAxisIndex: s.axis === 'right' ? 1 : s.unit === 'watts' ? 1 : 0,
      tooltip: {
        valueFormatter: (value) =>
          value === null || value === undefined
            ? t('chart.noMeasurement')
            : `${formatFixed(Number(value))} ${seriesUnit(s, percent)}`,
      },
      smooth: 0.25,
      connectNulls: false,
      showSymbol: false,
      lineStyle: {
        width: 1.75,
        color: s.color,
        type: s.dashed ? 'dashed' : 'solid',
      },
      itemStyle: { color: s.color },
      ...(idx === 0 ? { areaStyle: areaGradient(s.color) } : {}),
      emphasis: { focus: 'series' },
    })),
  };
}
