import type { EChartsOption } from 'echarts';
import { format as chartFormat } from 'echarts/core';
import { formatClock, formatFixed, formatInteger, formatTimestamp } from './format.js';
import { t } from './i18n.js';
import type { TimePoint } from './series.js';

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  points: TimePoint[];
  unit?: 'percent' | 'ratio' | 'watts' | 'tokens_per_second' | 'count';
  axis?: 'left' | 'right';
  dashed?: boolean;
}

export interface RequestWindow {
  start: number;
  firstToken?: number;
  end: number;
}

export function seriesUnit(series: ChartSeries, percent: boolean): string {
  if (series.unit === 'count') return t('chart.countUnit');
  if (series.unit === 'watts') return 'W';
  if (series.unit === 'percent' || series.unit === 'ratio') return '%';
  return percent ? '%' : 'tok/s';
}

function valueLabel(value: number | null | undefined, series: ChartSeries, percent: boolean) {
  if (value === null || value === undefined) return t('chart.noMeasurement');
  if (series.unit === 'count') return formatInteger(value);
  return `${formatFixed(value)} ${seriesUnit(series, percent)}`;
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
  percent: boolean,
  requestWindow?: RequestWindow,
  showTooltip = () => true
): EChartsOption {
  const isCount = series.some((item) => item.unit === 'count');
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
  const requestPhases =
    requestWindow === undefined
      ? []
      : requestWindow.firstToken === undefined
        ? [{ from: requestWindow.start, to: requestWindow.end, color: 'rgba(148, 163, 184, 0.18)' }]
        : [
            {
              from: requestWindow.start,
              to: requestWindow.firstToken,
              color: 'rgba(245, 158, 11, 0.21)',
            },
            {
              from: requestWindow.firstToken,
              to: requestWindow.end,
              color: 'rgba(56, 189, 248, 0.18)',
            },
          ];

  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: 'system-ui, sans-serif', color: '#9aa4b2' },
    grid: { left: 48, right: dualAxis ? 56 : 14, top: 47, bottom: 26 },
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#181a1d',
      borderColor: '#30343a',
      borderWidth: 1,
      className: 'chart-tooltip',
      confine: true,
      textStyle: { color: '#edf2f7', fontSize: 12 },
      axisPointer: {
        type: 'line',
        lineStyle: {
          color: '#475569',
          width: 1,
          type: 'dashed',
        },
      },
      formatter(params) {
        if (!showTooltip()) return '';
        const points = Array.isArray(params) ? params : [params];
        const data = points[0]?.value;
        if (!Array.isArray(data) || typeof data[0] !== 'number') return '';
        if (!points.some(({ value }) => Array.isArray(value) && typeof value[1] === 'number'))
          return '';
        const time = to - from > 60 * 60_000 ? formatTimestamp(data[0]) : formatClock(data[0]);
        const rows = points.flatMap((point) => {
          const item = series.find((entry) => entry.key === point.seriesId);
          if (!item || !Array.isArray(point.value)) return [];
          const value = typeof point.value[1] === 'number' ? point.value[1] : null;
          const color = /^#[\da-f]{6}$/i.test(item.color) ? item.color : '#9aa4b2';
          const label = chartFormat.encodeHTML(item.label);
          const formatted = chartFormat.encodeHTML(valueLabel(value, item, percent));
          return `<div class="chart-tooltip-row"><span class="chart-tooltip-name"><i style="background:${color}"></i>${label}</span><strong>${formatted}</strong></div>`;
        });
        return `<div class="chart-tooltip-time">${chartFormat.encodeHTML(time)}</div>${rows.join('')}`;
      },
    },
    legend: {
      top: 2,
      right: 8,
      data: series.map((item) => item.label),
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
        formatter: (value) => formatClock(value).slice(0, 5),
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
        name: isCount ? undefined : percent ? '%' : hasTokens ? 'Prefill (tok/s)' : 'tok/s',
        ...(isCount ? { minInterval: 1 } : {}),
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
    series: [
      ...series.map((s, idx) => ({
        id: s.key,
        name: s.label,
        type: 'line' as const,
        data: s.points,
        yAxisIndex: s.axis === 'right' ? 1 : s.unit === 'watts' ? 1 : 0,
        tooltip: {
          valueFormatter: (value: unknown) =>
            valueLabel(value == null ? null : Number(value), s, percent),
        },
        ...(s.unit === 'count' ? { step: 'end' as const } : { smooth: 0.25 }),
        connectNulls: false,
        showSymbol: true,
        symbolSize: 5,
        symbol: (_value: unknown, { dataIndex }: { dataIndex: number }) =>
          s.points[dataIndex - 1]?.[1] == null && s.points[dataIndex + 1]?.[1] == null
            ? 'circle'
            : 'none',
        lineStyle: {
          width: 1.75,
          color: s.color,
          type: s.dashed ? ('dashed' as const) : ('solid' as const),
        },
        itemStyle: { color: s.color },
        ...(idx === 0 ? { areaStyle: areaGradient(s.color) } : {}),
        emphasis: { focus: 'series' as const },
      })),
      ...(requestWindow
        ? [
            {
              id: 'selected-request',
              type: 'line' as const,
              silent: true,
              data: [],
              tooltip: { show: false },
              markLine: {
                silent: true,
                label: { show: false },
                symbol: 'none' as const,
                lineStyle: {
                  color: 'rgba(125, 211, 252, 0.72)',
                  width: 1.5,
                  type: 'dashed' as const,
                },
                data:
                  requestWindow.start >= from && requestWindow.start <= to
                    ? [{ xAxis: requestWindow.start }]
                    : [],
              },
              markArea: {
                silent: true,
                label: { show: false },
                data: requestPhases
                  .filter((phase) => phase.from < phase.to && phase.from < to && phase.to > from)
                  .map(
                    ({
                      from: start,
                      to: end,
                      color,
                    }): [{ xAxis: number; itemStyle: { color: string } }, { xAxis: number }] => [
                      { xAxis: Math.max(start, from), itemStyle: { color } },
                      { xAxis: Math.min(end, to) },
                    ]
                  ),
              },
            },
          ]
        : []),
    ],
  };
}
