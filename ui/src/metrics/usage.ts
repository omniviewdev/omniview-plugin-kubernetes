import { type LineChartSeries, type MeterReference, type MeterStripItem, type SignalStatus } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { useSignalQuery, type HostRecord, type SignalQuery, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import type { KindSections, KindSectionsInput } from '../kinds/definition';

import { nodeReferences, podAmount } from './bounds';
import { amount, currentRead, readWhen, RESOURCES, SIGNALS, UNREAD, type Resource } from './words';

// The CPU and memory of ONE object's page: what it uses now and, for a Pod, the last hour of it. A value that is absent says why, and is never 0.

const NOW_INTERVAL_MS = 15_000;
const HOUR = { durationMs: 3_600_000, stepMs: 60_000 } as const;
/** Where the usage cards stand: under the object's facts and conditions. */
const PRIORITY = 12;

const OFF = 'Live metrics are off.';
const HISTORY_NONE = 'No points in the last hour.';
/** Why a signal has no history. */
const HISTORY_WORDS: Readonly<Record<SignalStatus, string>> = {
  ok: HISTORY_NONE,
  missing: HISTORY_NONE,
  unsupported: 'History needs a Prometheus or Grafana data source (add one in Data sources).',
  denied: 'The data source refused.',
  failed: UNREAD,
  invalid_context: UNREAD,
  invalid_mapping: UNREAD,
  ambiguous: UNREAD,
};

/** The one subject of a page: the host's own record of the object, never one rebuilt from its body. None without it, so nothing is asked. */
function useSubjects(pluginID: string, record: HostRecord | undefined): readonly SignalSubjectRequest[] {
  return useMemo(() => (record === undefined ? [] : [{ pluginId: pluginID, route: record.route, reference: record.record.reference }]), [pluginID, record]);
}

/** What a current value is while its read has no answer: what this window last read of it, with its age once that is old; else still being read, or none because nothing reads. */
function unanswered(query: SignalQuery, subject: SignalSubjectRequest, signal: string): Pick<MeterStripItem, 'value' | 'age' | 'pending' | 'note'> {
  const last = query.lastOf(subject, signal);
  const before = last === undefined ? undefined : currentRead(last.result);
  if (last !== undefined && before?.kind === 'value') {
    return { value: before.value, ...(last.old ? { age: readWhen(last.readAt) } : {}) };
  }

  // A read of subjects that does not run is one the person switched off.
  return query.phase === 'idle' ? { note: OFF } : { pending: true };
}

/** What the object uses now, each value against what bounds it. */
export function useUsageNow(
  pluginID: string,
  record: HostRecord | undefined,
  references: (record: HostRecord, resource: Resource) => readonly MeterReference[],
  unbounded: (record: HostRecord, resource: Resource) => string,
): readonly DetailSection[] {
  const subjects = useSubjects(pluginID, record);
  const query = useSignalQuery({ subjects, signals: SIGNALS, intervalMs: NOW_INTERVAL_MS, enabled: subjects.length > 0 });
  return useMemo(() => {
    const [subject] = subjects;
    if (record === undefined || subject === undefined) {
      return [];
    }

    const items = RESOURCES.map(({ id, label, signal, unit }): MeterStripItem => {
      const item = { id, label, references: references(record, id), format: (value: number) => amount(value, unit) };
      // With nothing to read it against the line under the bar says so, under a value; why there is no value takes its place.
      const alone = item.references.length === 0 ? { note: unbounded(record, id) } : {};
      const result = query.resultOf(subject, signal);
      if (result === undefined) {
        return { ...item, ...alone, ...(query.phase === 'ready' || query.phase === 'error' ? { note: UNREAD } : unanswered(query, subject, signal)) };
      }

      const read = currentRead(result);
      return { ...item, ...alone, ...(read.kind === 'none' ? { note: read.reason } : { value: read.kind === 'value' ? read.value : undefined }) };
    });
    return [{ id: 'usage', kind: 'meters', title: 'Usage now', priority: PRIORITY, items }];
  }, [record, subjects, query, references, unbounded]);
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
    for (const { id, label, signal, unit } of RESOURCES) {
      const result = query.resultOf(subject, signal);
      const series = result?.status === 'ok' ? result.series[0] : undefined;
      // A `null` is a gap and stays one. A value whose source said no time has no place on a chart.
      const points: LineChartSeries['points'] = series?.times.flatMap((time, at) => (time === null ? [] : [{ timeMs: time / 1000, value: series.values[at] ?? null }])) ?? [];
      if (!points.some(({ value }) => value !== null)) {
        without.push({ label, words: result === undefined ? (query.phase === 'ready' || query.phase === 'error' ? UNREAD : 'Still reading history.') : HISTORY_WORDS[result.status] });
        continue;
      }

      const request = podAmount(record, 'requests', id);
      const limit = podAmount(record, 'limits', id);
      const title = `${label}, last hour`;
      charts.push({
        id: `history-${id}`,
        kind: 'chart',
        title,
        priority: PRIORITY + 1,
        series: [{ id, label, tone: 'info', area: true, points }],
        thresholds: [
          ...(request === undefined ? [] : [{ value: request, label: `Request ${amount(request, unit)}`, tone: 'muted' as const }]),
          ...(limit === undefined ? [] : [{ value: limit, label: `Limit ${amount(limit, unit)}`, tone: 'error' as const }]),
        ],
        format: (value) => amount(value, unit),
      });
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

const nodeUnbounded = () => 'Allocatable amount not reported.';

/** A Node's page says what it uses now against its capacity, and no history: no data source has a recipe of a Node. */
export function useNodeUsage({ pluginID, shown }: KindSectionsInput): KindSections {
  return { sections: useUsageNow(pluginID, shown, nodeReferences, nodeUnbounded) };
}
