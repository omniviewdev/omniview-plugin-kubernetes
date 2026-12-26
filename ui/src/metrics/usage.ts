import { type LineChartSeries, type MeterReference, type MeterStripItem, type SignalStatus } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { useSignalQuery, type HostRecord, type SignalQuery, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo, useState } from 'react';

import type { KindSections, KindSectionsInput } from '../kinds/definition';

import { member, objects } from '../kinds/object';

import { nodeReferences, podAmount } from './bounds';
import { amount, CURRENT_WORDS, currentRead, lastRead, NOW_INTERVAL_MS, OFF, RESOURCES, SIGNALS, UNREAD, type Resource } from './words';

// The CPU and memory of ONE object's page: what it uses now and, for a Pod, the last hour of it. A value that is absent says why, and is never 0.

export const HOUR = { durationMs: 3_600_000, stepMs: 60_000 } as const;
/** Where the usage cards stand: under the object's facts and conditions. */
export const USAGE_PRIORITY = 12;
/** The history stands under the object's containers and volumes: it can take another height when it comes, and nothing above it moves. */
export const HISTORY_PRIORITY = 80;

/** The connections this window has found no metrics server in: their pages say so from the first frame, not only once a read has answered. */
const withoutMetrics = new Set<string>();
/** The connections that have drawn both charts of an hour in this window: their next pages hold two from the first frame, and keep two where a source has nothing of one. */
const drewBoth = new Set<string>();
export const forgetWhatConnectionsSaid = (): void => {
  withoutMetrics.clear();
  drewBoth.clear();
};
export const drawsTwo = (where: string): boolean => drewBoth.has(where);

export const HISTORY_NONE = 'No points in the last hour.';
/** Nothing at all of the object: a source that labels clusters answers so until this one's name is said, on the source's page. */
const HISTORY_NOTHING = 'No points. Where the source labels clusters, name this one in Data sources.';

/** The rows that stand in place of the charts that cannot be drawn: one where CPU and memory have the same reason. */
export function historyRows(without: ReadonlyArray<{ readonly label: string; readonly words: string }>): ReadonlyArray<{ readonly label: string; readonly words: string }> {
  const [first] = without;
  if (first === undefined || without.length < RESOURCES.length || !without.every(({ words }) => words === first.words)) {
    return without;
  }

  return [{ label: 'History', words: first.words === HISTORY_NONE ? HISTORY_NOTHING : first.words }];
}
/** The statuses of a history that are the source's: none reads it, or the one that does refused or did not answer. They are not said in words: the chart says that it needs a source, and the host says what it knows of one. */
export const OF_THE_SOURCE: ReadonlySet<SignalStatus | undefined> = new Set(['unsupported', 'denied', 'failed']);
/** Why a signal has no history, otherwise. */
export const HISTORY_WORDS: Readonly<Record<Exclude<SignalStatus, 'unsupported' | 'denied' | 'failed'>, string>> = {
  ok: HISTORY_NONE,
  missing: HISTORY_NONE,
  invalid_context: UNREAD,
  invalid_mapping: UNREAD,
  ambiguous: UNREAD,
};

/** A chart that says it has no history from a source: the connection has none, or the one it has refused or did not answer. A host draws over it the way to add one, or the source's state; one that does not know the member draws it empty. */
export type ChartNeedingSource = Extract<DetailSection, { readonly kind: 'chart' }> & { readonly needsSource: 'metrics' };
/** A chart whose readings are on their way: a host shows its loading placeholder in the plot's place; one that does not know the member draws the chart empty. */
export type ChartBeingRead = Extract<DetailSection, { readonly kind: 'chart' }> & { readonly loading: true };

/** The one subject of a page: the host's own record of the object, never one rebuilt from its body. None without it, so nothing is asked. */
function useSubjects(pluginID: string, record: HostRecord | undefined): readonly SignalSubjectRequest[] {
  return useMemo(() => (record === undefined ? [] : [{ pluginId: pluginID, route: record.route, reference: record.record.reference }]), [pluginID, record]);
}

/** What a current value is while no read answers it: what this window last read of it, else still being read, or none because the person switched reading off. */
function unanswered(query: SignalQuery, subject: SignalSubjectRequest, signal: string): Pick<MeterStripItem, 'value' | 'age' | 'pending' | 'note'> {
  return lastRead(query.lastOf(subject, signal)) ?? (query.off ? { note: OFF } : { pending: true });
}

/** What the object uses now, each value against what bounds it. */
export function useUsageNow(
  pluginID: string,
  record: HostRecord | undefined,
  references: (record: HostRecord, resource: Resource) => readonly MeterReference[],
  unbounded: (record: HostRecord, resource: Resource) => string,
  measured = true,
): readonly DetailSection[] {
  const subjects = useSubjects(pluginID, measured ? record : undefined);
  const query = useSignalQuery({ subjects, signals: SIGNALS, intervalMs: NOW_INTERVAL_MS, enabled: subjects.length > 0 });
  const where = record === undefined ? '' : `${pluginID}\n${record.route.connection}`;
  const [first] = subjects;
  const statuses = first === undefined ? [] : SIGNALS.map((signal) => query.resultOf(first, signal)?.status);
  const absent = statuses.length > 0 && statuses.every((status) => status === 'unsupported');
  const present = statuses.includes('ok');
  useEffect(() => {
    if (absent) {
      withoutMetrics.add(where);
    } else if (present) {
      withoutMetrics.delete(where);
    }
  }, [where, absent, present]);
  return useMemo(() => {
    const [subject] = subjects;
    if (record === undefined || subject === undefined) {
      return [];
    }

    // Where nothing will be read, each meter says why under its bar: the card keeps the height it has while they are read.
    const answers = RESOURCES.map(({ signal }) => query.resultOf(subject, signal)?.status);
    const lasting = answers.every((status) => status === 'unsupported') ? CURRENT_WORDS.unsupported
      : answers.every((status) => status === 'denied') ? CURRENT_WORDS.denied
      : answers.every((status) => status === undefined) && withoutMetrics.has(where) ? CURRENT_WORDS.unsupported
      : undefined;
    const items = RESOURCES.map(({ id, label, signal, unit }): MeterStripItem => {
      const item = { id, label, references: references(record, id), format: (value: number) => amount(value, unit) };
      // With nothing to read it against the line under the bar says so, under a value; why there is no value takes its place.
      const alone = item.references.length === 0 ? { note: unbounded(record, id) } : {};
      if (lasting !== undefined) {
        return { ...item, note: lasting };
      }

      const result = query.resultOf(subject, signal);
      if (result === undefined) {
        return { ...item, ...alone, ...(query.phase === 'ready' || query.phase === 'error' ? { note: UNREAD } : unanswered(query, subject, signal)) };
      }

      const read = currentRead(result);
      return { ...item, ...alone, ...(read.kind === 'none' ? { note: read.reason } : { value: read.kind === 'value' ? read.value : undefined }) };
    });
    return [{ id: 'usage', kind: 'meters', title: 'Usage now', priority: USAGE_PRIORITY, items }];
  }, [record, subjects, query, references, unbounded, where]);
}

/** Notes what the hour of a connection came to, for its next pages. */
export function useHourSeen(where: string, hour: readonly DetailSection[]): void {
  const both = hour.filter((section) => section.kind === 'chart' && section.series.some(({ points }) => points.length > 0)).length === RESOURCES.length;
  const sourceless = hour.some((section) => 'needsSource' in section);
  useEffect(() => {
    if (both) {
      drewBoth.add(where);
    } else if (sourceless) {
      drewBoth.delete(where);
    }
  }, [where, both, sourceless]);
}

type HourChart = ReturnType<typeof historyChart>;

/** An hour while it is read: a chart each where two are expected, else one card. */
export function readingHour(two: boolean, chartOf: (resource: (typeof RESOURCES)[number]) => HourChart): readonly DetailSection[] {
  if (two) {
    return RESOURCES.map((resource): ChartBeingRead => ({ ...chartOf(resource), loading: true }));
  }

  const card: ChartBeingRead = { ...chartOf(RESOURCES[0]), id: 'history', title: 'Last hour', loading: true };
  return [card];
}

/** A chart that stands with nothing to draw, and says why in its heading. */
export const emptyChart = (chart: HourChart, words: string): HourChart => ({ ...chart, title: `${chart.title} · ${words.replace(/\.$/, '')}` });

/** A chart of one resource's last hour with the request and the limit across it; `mark` follows the title. */
export function historyChart({ id, label, unit }: (typeof RESOURCES)[number], points: LineChartSeries['points'], request: number | undefined, limit: number | undefined, mark: string) {
  return {
    id: `history-${id}`,
    kind: 'chart' as const,
    title: `${label}, last hour${mark}`,
    priority: HISTORY_PRIORITY,
    series: [{ id, label, tone: 'info' as const, area: true, points }],
    thresholds: [
      ...(request === undefined ? [] : [{ value: request, label: `Request ${amount(request, unit)}`, tone: 'muted' as const }]),
      ...(limit === undefined ? [] : [{ value: limit, label: `Limit ${amount(limit, unit)}`, tone: 'error' as const }]),
    ],
    format: (value: number) => amount(value, unit),
  };
}

/** The last hour of a Pod's CPU and memory with its request and limit across them, and in place of a chart that cannot be drawn, why. */
export function usePodHistory(pluginID: string, record: HostRecord | undefined): readonly DetailSection[] {
  const subjects = useSubjects(pluginID, record);
  const query = useSignalQuery({ subjects, signals: SIGNALS, window: { range: HOUR }, intervalMs: HOUR.stepMs, enabled: subjects.length > 0 });
  // What the charts were last drawn from, of this very object: switched off, the page keeps drawing them, so that nothing under them moves.
  const [first] = subjects;
  const of = record === undefined ? '' : `${record.addressKey}/${record.record.reference.incarnation ?? ''}`;
  const now = first === undefined || query.off ? [] : SIGNALS.map((signal) => query.resultOf(first, signal));
  const [drawn, setDrawn] = useState<{ readonly of: string; readonly results: typeof now }>();
  if (now.some((result) => result !== undefined) && (drawn?.of !== of || now.some((result, at) => result !== drawn.results[at]))) {
    setDrawn({ of, results: now });
  }
  const kept = query.off && drawn?.of === of ? drawn.results : undefined;
  const where = record === undefined ? '' : `${pluginID}\n${record.route.connection}`;
  const hour = useMemo((): readonly DetailSection[] => {
    const [subject] = subjects;
    if (record === undefined || subject === undefined) {
      return [];
    }

    const charts: DetailSection[] = [];
    const without: Array<{ readonly label: string; readonly words: string }> = [];
    const mark = kept === undefined ? '' : ' · live metrics off';
    const resultOf = (signal: string) => (kept === undefined ? query.resultOf(subject, signal) : kept[SIGNALS.indexOf(signal)]);
    const chartOf = (resource: (typeof RESOURCES)[number], points: LineChartSeries['points']) =>
      historyChart(resource, points, podAmount(record, 'requests', resource.id), podAmount(record, 'limits', resource.id), mark);
    // With nothing from a source for any of them the page says so in one place.
    const sourceless = RESOURCES.every(({ signal }) => OF_THE_SOURCE.has(resultOf(signal)?.status));
    // While neither is answered yet, as when a source was just shared, the card stands at its height and says nothing of either. Off, nothing is being read.
    if (!query.off && query.phase !== 'ready' && query.phase !== 'error' && RESOURCES.every(({ signal }) => query.resultOf(subject, signal) === undefined)) {
      return readingHour(drawsTwo(where), (resource) => chartOf(resource, []));
    }

    for (const resource of RESOURCES) {
      const { label, signal } = resource;
      const result = resultOf(signal);
      if (result !== undefined && OF_THE_SOURCE.has(result.status)) {
        if (!sourceless || resource === RESOURCES[0]) {
          const chart: ChartNeedingSource = { ...chartOf(resource, []), ...(sourceless ? { id: 'history', title: `Last hour${mark}` } : {}), needsSource: 'metrics' };
          charts.push(chart);
        }

        continue;
      }

      const series = result?.status === 'ok' ? result.series[0] : undefined;
      // A `null` is a gap and stays one. A value whose source said no time has no place on a chart.
      const points: LineChartSeries['points'] = series?.times.flatMap((time, at) => (time === null ? [] : [{ timeMs: time / 1000, value: series.values[at] ?? null }])) ?? [];
      if (!points.some(({ value }) => value !== null)) {
        const unread = query.off ? OFF : query.phase === 'ready' || query.phase === 'error' ? UNREAD : 'Still reading history.';
        const words = result === undefined ? unread : HISTORY_WORDS[result.status as keyof typeof HISTORY_WORDS];
        if (drawsTwo(where)) {
          charts.push(emptyChart(chartOf(resource, []), words));
        } else {
          without.push({ label, words });
        }
        continue;
      }

      charts.push(chartOf(resource, points));
    }

    const [first] = without;
    if (first === undefined) {
      return charts;
    }

    const rows = historyRows(without);
    return [
      ...charts,
      {
        id: 'history',
        kind: 'kv',
        title: 'Last hour',
        priority: HISTORY_PRIORITY,
        rows: rows.map(({ label, words }) => ({ id: label, label, cell: { kind: 'text', text: words } })),
      },
    ];
  }, [record, subjects, query, kept, where]);
  useHourSeen(where, hour);
  return hour;
}

const nodeUnbounded = () => 'Allocatable amount not reported.';

/** A Node's page says what it uses now against its capacity, and no history: no data source has a recipe of a Node. */
export function useNodeUsage({ pluginID, shown }: KindSectionsInput): KindSections {
  // A Node that is not ready reports nothing to measure.
  const ready = objects(member(member(shown?.record.body, 'status'), 'conditions'))?.find((condition) => condition.type === 'Ready');
  return { sections: useUsageNow(pluginID, shown, nodeReferences, nodeUnbounded, ready === undefined || ready.status === 'True') };
}
