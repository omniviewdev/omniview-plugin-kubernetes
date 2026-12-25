import { type LineChartSeries, type MeterReference, type SignalStatus, type StatItem } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { useSignalQuery, type HostRecord, type SignalQuery, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { KindSections, KindSectionsInput } from '../kinds/definition';

import { nodeReferences, podAmount } from './bounds';
import { amount, currentRead, RESOURCES, shareOf, SIGNALS, UNREAD, type MetricRead, type Resource } from './words';

// The CPU and memory of ONE object's page: what it uses now and, for a Pod, the last hour of it. A value that is absent says why, and is never 0.

const NOW_INTERVAL_MS = 15_000;
const HOUR = { durationMs: 3_600_000, stepMs: 60_000 } as const;
/** Where the usage cards stand: under the object's facts and conditions. */
const PRIORITY = 12;

const HISTORY_NONE = 'No points in the last hour.';
/** The statuses of a history that are the source's: none reads it, or the one that does refused or did not answer. They are not said in words: the chart says that it needs a source, and the host says what it knows of one. */
const OF_THE_SOURCE: ReadonlySet<SignalStatus | undefined> = new Set(['unsupported', 'denied', 'failed']);
/** Why a signal has no history, otherwise. */
const HISTORY_WORDS: Readonly<Record<Exclude<SignalStatus, 'unsupported' | 'denied' | 'failed'>, string>> = {
  ok: HISTORY_NONE,
  missing: HISTORY_NONE,
  invalid_context: UNREAD,
  invalid_mapping: UNREAD,
  ambiguous: UNREAD,
};

/** A chart that says it has no history from a source: the connection has none, or the one it has refused or did not answer. A host draws over it the way to add one, or the source's state; one that does not know the member draws it empty. */
type ChartNeedingSource = Extract<DetailSection, { readonly kind: 'chart' }> & { readonly needsSource: 'metrics' };
/** A chart whose readings are on their way: a host shows its loading placeholder in the plot's place; one that does not know the member draws the chart empty. */
type ChartBeingRead = Extract<DetailSection, { readonly kind: 'chart' }> & { readonly loading: true };

/** The one subject of a page: the host's own record of the object, never one rebuilt from its body. None without it, so nothing is asked. */
function useSubjects(pluginID: string, record: HostRecord | undefined): readonly SignalSubjectRequest[] {
  return useMemo(() => (record === undefined ? [] : [{ pluginId: pluginID, route: record.route, reference: record.record.reference }]), [pluginID, record]);
}

function nowRead(query: SignalQuery, subject: SignalSubjectRequest, signal: string): MetricRead {
  const result = query.resultOf(subject, signal);
  if (result !== undefined) {
    return currentRead(result);
  }

  return query.phase === 'ready' || query.phase === 'error' ? { kind: 'none', reason: UNREAD } : { kind: 'pending' };
}

/** What the object uses now, each value against what bounds it. */
export function useUsageNow(pluginID: string, record: HostRecord | undefined, references: (record: HostRecord, resource: Resource) => readonly MeterReference[]): readonly DetailSection[] {
  const subjects = useSubjects(pluginID, record);
  const query = useSignalQuery({ subjects, signals: SIGNALS, intervalMs: NOW_INTERVAL_MS, enabled: subjects.length > 0 });
  return useMemo(() => {
    const [subject] = subjects;
    if (record === undefined || subject === undefined) {
      return [];
    }

    const items = RESOURCES.map(({ id, label, signal, unit }): StatItem => {
      const read = nowRead(query, subject, signal);
      if (read.kind !== 'value') {
        return { label, note: read.kind === 'pending' ? 'Still reading.' : read.reason };
      }

      // The limit where there is one, else the request.
      const bounds = references(record, id);
      const of = bounds.find(({ role }) => role === 'ceiling') ?? bounds[0];
      if (of === undefined) {
        return { label, value: amount(read.value, unit) };
      }

      const { words, tone } = shareOf(read.value, of, unit);
      return { label, value: amount(read.value, unit), note: words, ...(tone === undefined ? {} : { tone }) };
    });
    return [{ id: 'usage', kind: 'stats', title: 'Usage now', priority: PRIORITY, columns: 2, items }];
  }, [record, subjects, query, references]);
}

/** The last hour of a Pod's CPU and memory with its request and limit across them, and in place of a chart that cannot be drawn, why. */
export function usePodHistory(pluginID: string, record: HostRecord | undefined): readonly DetailSection[] {
  const subjects = useSubjects(pluginID, record);
  const query = useSignalQuery({ subjects, signals: SIGNALS, window: { range: HOUR }, intervalMs: HOUR.stepMs, enabled: subjects.length > 0 });
  return useMemo(() => {
    const [subject] = subjects;
    if (record === undefined || subject === undefined) {
      return [];
    }

    const charts: DetailSection[] = [];
    const without: Array<{ readonly label: string; readonly words: string }> = [];
    const chartOf = ({ id, label, unit }: (typeof RESOURCES)[number], points: LineChartSeries['points']) => {
      const request = podAmount(record, 'requests', id);
      const limit = podAmount(record, 'limits', id);
      return {
        id: `history-${id}`,
        kind: 'chart' as const,
        title: `${label}, last hour`,
        priority: PRIORITY + 1,
        series: [{ id, label, tone: 'info' as const, area: true, points }],
        thresholds: [
          ...(request === undefined ? [] : [{ value: request, label: `Request ${amount(request, unit)}`, tone: 'muted' as const }]),
          ...(limit === undefined ? [] : [{ value: limit, label: `Limit ${amount(limit, unit)}`, tone: 'error' as const }]),
        ],
        format: (value: number) => amount(value, unit),
      };
    };
    // With nothing from a source for any of them the page says so in one place.
    const sourceless = RESOURCES.every(({ signal }) => OF_THE_SOURCE.has(query.resultOf(subject, signal)?.status));
    // While neither is answered yet, as when a source was just shared, the card stands at its height and says nothing of either.
    if (query.phase !== 'ready' && query.phase !== 'error' && RESOURCES.every(({ signal }) => query.resultOf(subject, signal) === undefined)) {
      const reading: ChartBeingRead = { ...chartOf(RESOURCES[0], []), id: 'history', title: 'Last hour', loading: true };
      return [reading];
    }

    for (const resource of RESOURCES) {
      const { label, signal } = resource;
      const result = query.resultOf(subject, signal);
      if (result !== undefined && OF_THE_SOURCE.has(result.status)) {
        if (!sourceless || resource === RESOURCES[0]) {
          const chart: ChartNeedingSource = { ...chartOf(resource, []), ...(sourceless ? { id: 'history', title: 'Last hour' } : {}), needsSource: 'metrics' };
          charts.push(chart);
        }

        continue;
      }

      const series = result?.status === 'ok' ? result.series[0] : undefined;
      // A `null` is a gap and stays one. A value whose source said no time has no place on a chart.
      const points: LineChartSeries['points'] = series?.times.flatMap((time, at) => (time === null ? [] : [{ timeMs: time / 1000, value: series.values[at] ?? null }])) ?? [];
      if (!points.some(({ value }) => value !== null)) {
        without.push({ label, words: result === undefined ? (query.phase === 'ready' || query.phase === 'error' ? UNREAD : 'Still reading history.') : HISTORY_WORDS[result.status as keyof typeof HISTORY_WORDS] });
        continue;
      }

      charts.push(chartOf(resource, points));
    }

    const [first] = without;
    if (first === undefined) {
      return charts;
    }

    // One line where CPU and memory have the same reason.
    const rows = without.length === RESOURCES.length && without.every(({ words }) => words === first.words) ? [{ label: 'History', words: first.words }] : without;
    return [
      ...charts,
      {
        id: 'history',
        kind: 'kv',
        title: 'Last hour',
        priority: PRIORITY + 1,
        rows: rows.map(({ label, words }) => ({ id: label, label, cell: { kind: 'text', text: words } })),
      },
    ];
  }, [record, subjects, query]);
}

/** A Node's page says what it uses now against its capacity, and no history: no data source has a recipe of a Node. */
export function useNodeUsage({ pluginID, shown }: KindSectionsInput): KindSections {
  return { sections: useUsageNow(pluginID, shown, nodeReferences) };
}
