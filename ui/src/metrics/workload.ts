import { formatTime, type LineChartSeries, type MeterStripItem } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { useSignalQuery, type HostRecord, type SignalQuery, type SignalResult, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { desiredOf, type WorkloadKind } from '../kinds/detail/rollout';
import { member, text } from '../kinds/object';

import { podAmount, podUnbounded } from './bounds';
import { drawsTwo, emptyChart, HISTORY_NONE, HISTORY_PRIORITY, HISTORY_WORDS, historyChart, historyRows, HOUR, OF_THE_SOURCE, readingHour, USAGE_PRIORITY, useHourSeen, type ChartNeedingSource } from './usage';
import { amount, clockNow, CURRENT_WORDS, currentRead, NOW_INTERVAL_MS, OFF, RESOURCES, SIGNALS, UNREAD } from './words';

// The CPU and memory of a workload. Now: what its running Pods use between them, against what the same Pods ask for, with how many of them answered; a Pod that did not answer is in neither side. The last hour: what a source summed for the workload
// itself, over the Pods it had at each moment. A source that does not know who owned a Pod (no kube-state-metrics) knows nothing of the workload: then the Pods of now are asked, and the chart says that it is of them.

/** The subjects of one query, the most the host takes, and the queries made: the most Pods that are summed. */
const PER_QUERY = 256;
const MAX_PODS = 4 * PER_QUERY;
/** A Pod that was made this recently may not have a point yet. */
const SCRAPED_MS = 120_000;
/** The most Pods whose hours are asked one by one: more points than the host takes of one read are refused. */
const MAX_PODS_OF_NOW = 80;
/** A line that starts this long after the hour does says from when. */
const LATE_MS = 300_000;

const grouped = (value: number): string => value.toLocaleString('en-US');
const createdAt = (pod: HostRecord): number => Date.parse(text(member(member(pod.record.body, 'metadata'), 'creationTimestamp')) ?? '');
const many = (answered: number, all: number): string => ` · ${answered === all ? grouped(all) : `${grouped(answered)} of ${grouped(all)}`} ${all === 1 && answered === 1 ? 'Pod' : 'Pods'}`;

type Asked = { readonly off: boolean; readonly waiting: boolean; readonly result: (at: number, signal: string) => SignalResult | undefined; readonly last: (at: number, signal: string) => SignalResult | undefined };

/** The signals of every subject, in as many queries as the host takes; a fixed number of them, as hooks are. */
function useAsked(subjects: readonly SignalSubjectRequest[], signals: readonly string[], window: typeof HOUR | undefined, intervalMs: number): Asked {
  const [first, second, third, fourth] = useMemo(() => [0, 1, 2, 3].map((part) => subjects.slice(part * PER_QUERY, (part + 1) * PER_QUERY)), [subjects]) as [
    SignalSubjectRequest[], SignalSubjectRequest[], SignalSubjectRequest[], SignalSubjectRequest[],
  ];
  const options = (part: SignalSubjectRequest[]) => ({ subjects: part, signals, ...(window === undefined ? {} : { window: { range: window } }), intervalMs, enabled: part.length > 0 });
  const a = useSignalQuery(options(first));
  const b = useSignalQuery(options(second));
  const c = useSignalQuery(options(third));
  const d = useSignalQuery(options(fourth));
  const queries: readonly SignalQuery[] = [a, b, c, d];
  const of = (at: number) => queries[Math.floor(at / PER_QUERY)];
  return {
    off: subjects.length > 0 && a.off,
    waiting: queries.some((query, part) => part * PER_QUERY < subjects.length && query.phase !== 'ready' && query.phase !== 'error'),
    result: (at, signal) => of(at).resultOf(subjects[at], signal),
    last: (at, signal) => of(at).lastOf(subjects[at], signal)?.result,
  };
}

/** A request or limit of several Pods together: nothing unless each of them says it. */
function together(pods: readonly HostRecord[], field: 'requests' | 'limits', resource: 'cpu' | 'memory'): number | undefined {
  let sum = 0;
  for (const pod of pods) {
    const one = podAmount(pod, field, resource);
    if (one === undefined) {
      return undefined;
    }

    sum += one;
  }

  return pods.length === 0 ? undefined : sum;
}

const kv = (id: string, title: string, label: string, words: string, priority: number): DetailSection => ({ id, kind: 'kv', title, priority, rows: [{ id, label, cell: { kind: 'text', text: words } }] });

const pendingUsage = (): DetailSection => ({ id: 'usage', kind: 'meters', title: 'Usage now', priority: USAGE_PRIORITY, items: RESOURCES.map(({ id, label, unit }) => ({ id, label, format: (value: number) => amount(value, unit), pending: true })) });

/** The card of a workload none of whose Pods runs: what it is while they are read, so that nothing under it moves. */
const idleUsage = (): DetailSection => ({ id: 'usage', kind: 'meters', title: 'Usage now', priority: USAGE_PRIORITY, items: RESOURCES.map(({ id, label, unit }) => ({ id, label, format: (value: number) => amount(value, unit), note: 'No Pod is running.' })) });

/** Why a resource of the counted Pods is read against nothing. */
function unbounded(pods: readonly HostRecord[], resource: 'cpu' | 'memory'): string {
  return pods.every((pod) => podUnbounded(pod, resource) === 'No request or limit.') ? 'No request or limit.' : 'Not every container has a request or limit.';
}

function usageNow(pods: readonly HostRecord[], asked: Asked): DetailSection {
  // Off, the last that was read stands in.
  const resultOf = (at: number, signal: string) => asked.result(at, signal) ?? (asked.off ? asked.last(at, signal) : undefined);
  const results = SIGNALS.map((signal) => pods.map((_, at) => resultOf(at, signal)));
  const answered = new Set<number>();
  const items = RESOURCES.map(({ id, label, unit }, which): MeterStripItem => {
    let used = 0;
    const counted: HostRecord[] = [];
    let why: SignalResult | undefined;
    pods.forEach((pod, at) => {
      const result = results[which][at];
      const read = result === undefined ? undefined : currentRead(result);
      if (read?.kind === 'value') {
        used += read.value;
        counted.push(pod);
        answered.add(at);
      } else {
        why ??= result;
      }
    });
    const format = (value: number) => amount(value, unit);
    if (counted.length === 0) {
      const none = why === undefined ? (asked.off ? OFF : asked.waiting ? undefined : UNREAD) : CURRENT_WORDS[why.status];
      return { id, label, format, ...(none === undefined ? { pending: true } : { note: none }) };
    }

    const request = together(counted, 'requests', id);
    const limit = together(counted, 'limits', id);
    const references = [
      ...(request === undefined ? [] : [{ role: 'target' as const, name: 'Request', value: request }]),
      ...(limit === undefined ? [] : [{ role: 'ceiling' as const, name: 'Limit', value: limit }]),
    ];
    return { id, label, format, value: used, references, ...(references.length === 0 ? { note: unbounded(counted, id) } : {}) };
  });
  const off = asked.off ? ' · live metrics off' : '';
  return { id: 'usage', kind: 'meters', title: `Usage now${answered.size === 0 ? '' : many(answered.size, pods.length)}${off}`, priority: USAGE_PRIORITY, items };
}

type Points = LineChartSeries['points'];
type Hour = ReadonlyMap<number, number | null>;

/** The points of the one series of an answer. A `null` is a gap and stays one; a value whose source said no time has no place on a chart. Nothing where there is no number. */
function hourOf(result: SignalResult | undefined): Hour | undefined {
  const series = result?.status === 'ok' ? result.series[0] : undefined;
  const points = new Map(series?.times.flatMap((time, index) => (time === null ? [] : [[time / 1000, series.values[index] ?? null] as const])) ?? []);
  return [...points.values()].some((value) => value !== null) ? points : undefined;
}

/** The points of the Pods added up, time by time, from when the oldest of them began. A time at which a Pod that ran then has no point is a gap, since a smaller sum would not be theirs; so is one at which no Pod has a point. */
function summed(of: ReadonlyArray<{ readonly pod: HostRecord; readonly points: Hour }>): Points {
  const began = Math.min(...of.map(({ pod }) => createdAt(pod) || 0));
  const times = [...new Set(of.flatMap(({ points }) => [...points.keys()]))].filter((time) => time >= began).sort((a, b) => a - b);
  const since = of.map(({ pod }) => createdAt(pod) + SCRAPED_MS);
  return times.map((timeMs) => {
    let sum: number | null = null;
    for (let at = 0; at < of.length; at += 1) {
      const value = of[at].points.get(timeMs);
      if (value !== undefined && value !== null) {
        sum = (sum ?? 0) + value;
      } else if (!(timeMs < since[at])) {
        return { timeMs, value: null };
      }
    }

    return { timeMs, value: sum };
  });
}

/** `from 14:05`, where a line knows less than the hour it stands for: the source kept no more. */
function from(points: Hour): string {
  const known = [...points].filter(([, value]) => value !== null).map(([time]) => time);
  const start = Math.max(...points.keys()) - HOUR.durationMs;
  const first = Math.min(...known);
  return first - start > LATE_MS ? ` · from ${formatTime(first, 'time').slice(0, 5)}` : '';
}

/** What the source said of the workload's own hour. */
type Whole = 'reading' | 'sourceless' | 'summed' | 'unknown';

function wholeOf(results: ReadonlyArray<SignalResult | undefined>, waiting: boolean): Whole {
  if (results.every((result) => OF_THE_SOURCE.has(result?.status))) {
    return 'sourceless';
  }
  if (results.some((result) => hourOf(result) !== undefined)) {
    return 'summed';
  }

  return waiting && results.every((result) => result === undefined) ? 'reading' : 'unknown';
}

const charted = (charts: readonly DetailSection[], without: ReadonlyArray<{ readonly label: string; readonly words: string }>): readonly DetailSection[] => {
  const [first] = without;
  if (first === undefined) {
    return charts;
  }

  const rows = historyRows(without);
  return [...charts, { id: 'history', kind: 'kv', title: 'Last hour', priority: HISTORY_PRIORITY, rows: rows.map(({ label, words }) => ({ id: label, label, cell: { kind: 'text', text: words } })) }];
};

/**
 * The request and the limit across a workload's hour: of its running Pods, and where it has none, or they are not read yet, of its template for the Pods it is to have. A chart is higher with them than without, so they stand from the first frame.
 */
function linesOf(workload: HostRecord, pods: readonly HostRecord[] | undefined | null, desired: number) {
  const running = pods !== undefined && pods !== null && pods.length > 0;
  const of = running ? pods : [{ ...workload, record: { ...workload.record, body: member(member(workload.record.body, 'spec'), 'template') } } as HostRecord];
  const times = running ? 1 : desired;
  return (field: 'requests' | 'limits', resource: 'cpu' | 'memory'): number | undefined => {
    // Scaled to none there is no Pod to bound: a line of one would stand across the hour of those that were.
    const one = times === 0 ? undefined : together(of, field, resource);
    return one === undefined ? undefined : one * times;
  };
}

/**
 * The charts of the last hour. This is the one place that says whose hour is drawn: what the source summed for the workload where it knows its Pods' owners, else the sum of the Pods of now, which `alone` asked.
 */
function history(whole: Whole, ofWorkload: ReadonlyArray<SignalResult | undefined>, lines: ReturnType<typeof linesOf>, pods: readonly HostRecord[] | undefined | null, alone: Asked, off: boolean, two: boolean): readonly DetailSection[] {
  const mark = off ? ' · live metrics off' : '';
  const bare = (resource: (typeof RESOURCES)[number]) => historyChart(resource, [], lines('requests', resource.id), lines('limits', resource.id), '');
  /** One line in place of the charts, or both of them saying it where two are expected. */
  const said = (words: string, of = words): readonly DetailSection[] =>
    two ? RESOURCES.map((resource) => emptyChart(bare(resource), of)) : [kv('history', 'Last hour', 'History', words, HISTORY_PRIORITY)];
  if (whole === 'reading') {
    return readingHour(two, bare);
  }
  if (whole === 'sourceless') {
    const chart: ChartNeedingSource = { ...bare(RESOURCES[0]), id: 'history', title: `Last hour${mark}`, needsSource: 'metrics' };
    return [chart];
  }
  if (whole === 'summed') {
    const charts: DetailSection[] = [];
    const without: Array<{ readonly label: string; readonly words: string }> = [];
    RESOURCES.forEach((resource, which) => {
      const points = hourOf(ofWorkload[which]);
      if (points === undefined) {
        if (two) {
          charts.push(emptyChart(bare(resource), HISTORY_NONE));
        } else {
          without.push({ label: resource.label, words: HISTORY_NONE });
        }

        return;
      }

      const drawn = [...points].map(([timeMs, value]) => ({ timeMs, value }));
      charts.push(historyChart(resource, drawn, lines('requests', resource.id), lines('limits', resource.id), `${from(points)}${mark}`));
    });
    return charted(charts, without);
  }

  // The source knows nothing of the workload.
  if (pods === null || pods?.length === 0) {
    return said(historyRows(RESOURCES.map(({ label }) => ({ label, words: HISTORY_NONE })))[0].words, HISTORY_NONE);
  }
  if (pods === undefined) {
    return readingHour(two, bare);
  }
  if (pods.length > MAX_PODS_OF_NOW) {
    return said('Needs kube-state-metrics, or this cluster’s name in Data sources.');
  }

  const results = SIGNALS.map((signal) => pods.map((_, at) => alone.result(at, signal)));
  if (alone.waiting && results.every((of) => of.every((result) => result === undefined))) {
    return readingHour(two, bare);
  }

  const charts: DetailSection[] = [];
  const without: Array<{ readonly label: string; readonly words: string }> = [];
  RESOURCES.forEach((resource, which) => {
    const of = results[which];
    const counted = pods.flatMap((pod, at) => {
      const points = hourOf(of[at]);
      return points === undefined ? [] : [{ pod, points }];
    });
    if (counted.length === 0) {
      const read = of.find((result) => result !== undefined && !OF_THE_SOURCE.has(result.status));
      const words = read === undefined ? (off ? OFF : UNREAD) : HISTORY_WORDS[read.status as keyof typeof HISTORY_WORDS] ?? HISTORY_NONE;
      if (two) {
        charts.push(emptyChart(bare(resource), words));
      } else {
        without.push({ label: resource.label, words });
      }

      return;
    }

    const measured = counted.map(({ pod }) => pod);
    charts.push(historyChart(resource, summed(counted), together(measured, 'requests', resource.id), together(measured, 'limits', resource.id), ` · Pods of now${mark}`));
  });
  return charted(charts, without);
}

/** The signals that a source sums for a workload of a kind (`pkg/plugin/signals/recipes.go`): CPU, memory, and the number of Pods in them. */
const WHOLE_SIGNALS: Readonly<Record<WorkloadKind, readonly string[]>> = {
  Deployment: ['cpu.deployment_usage', 'memory.deployment_working_set', 'pods.deployment_count'],
  StatefulSet: ['cpu.statefulset_usage', 'memory.statefulset_working_set', 'pods.statefulset_count'],
  DaemonSet: ['cpu.daemonset_usage', 'memory.daemonset_working_set', 'pods.daemonset_count'],
};

/** How long after the number of Pods changed a source may still count as it was before: a scrape, and a step of the range. */
const SETTLED_MS = 90_000;

/**
 * Whether the source sums more Pods than the cluster has of the workload: another cluster, told apart by a label the sum does not ask for, is in it. Said of the last two moments that are well past the last change of the Pods here, so that a
 * scale-down or a surge that is over is not taken for it.
 */
function foreign(count: SignalResult | undefined, has: number | undefined, changedAt: number): boolean {
  const last = [...(hourOf(count) ?? [])].filter(([time]) => time >= changedAt + SETTLED_MS).slice(-2);
  return has !== undefined && last.length === 2 && last.every(([, value]) => value !== null && value > has);
}

/** The Pods of the workload that the cluster lists, the finished among them, and the newest making or ending that can be seen of them. */
export type Listed = { readonly has: number; readonly changed: number | undefined };

/** When the Pods of the workload last changed, as far as this page knows: when it saw the number change, or first saw it, and never before the newest making or ending it can see. A Pod that was deleted is gone from the list, so what is there cannot say when it went: what the source counted before the page opened tells nothing. */
function useChangedAt(of: string, listed: Listed | undefined): number {
  'use no memo'; // The compiler would keep the first answer of `clockNow()`, which takes no argument, for every later change: the clock is read when a change is seen.
  const has = listed?.has;
  const [held, setHeld] = useState<{ readonly of: string; readonly has: number; readonly at: number }>();
  let now = held?.of === of ? held : undefined;
  if (has !== undefined && now?.has !== has) {
    now = { of, has, at: clockNow() };
    setHeld(now);
  }

  return Math.max(now?.at ?? Number.POSITIVE_INFINITY, listed?.changed ?? 0);
}

/** The charts where the sum holds more than this cluster: they stay, empty, so that nothing under them moves, and their headings say why. */
const overfull = (pods: readonly HostRecord[]): readonly DetailSection[] =>
  RESOURCES.map((resource) => ({
    ...historyChart(resource, [], together(pods, 'requests', resource.id), together(pods, 'limits', resource.id), ''),
    title: `${resource.label}: maybe mixed clusters`,
  }));

const subjectOf = (pluginID: string, record: HostRecord): SignalSubjectRequest => ({ pluginId: pluginID, route: record.route, reference: record.record.reference });
const NONE: readonly SignalSubjectRequest[] = [];
const waitingOnly = (section: DetailSection): boolean => section.kind === 'meters' && section.items.every(({ pending }) => pending === true);

/** What a section last said of a workload: kept while what would replace it is still being asked, so that nothing on the page moves or goes blank. */
function useHeld<T>(of: string, value: T, settled: boolean, same: (a: T, b: T) => boolean): T {
  const [held, setHeld] = useState<{ readonly of: string; readonly value: T }>();
  if (settled && (held?.of !== of || !same(held.value, value))) {
    setHeld({ of, value });
  }

  return !settled && held?.of === of ? held.value : value;
}

const printed = (sections: readonly DetailSection[]): string =>
  JSON.stringify(sections.map((section) => (section.kind === 'chart' ? [section.title, section.thresholds, section.series.map(({ points }) => points)] : section)));
const sameSections = (a: readonly DetailSection[], b: readonly DetailSection[]): boolean => printed(a) === printed(b);

/**
 * What a workload's Pods use, now and over the last hour. `pods` are its running ones: nothing while they are read, null where they cannot be told, and then `untold` says why.
 */
export function useWorkloadUsage(pluginID: string, kind: WorkloadKind, workload: HostRecord | undefined, pods: readonly HostRecord[] | undefined | null, untold = '', listed?: Listed): readonly DetailSection[] {
  const tooMany = pods !== undefined && pods !== null && pods.length > MAX_PODS;
  const ofPods = useMemo(() => (pods === undefined || pods === null || tooMany ? NONE : pods.map((pod) => subjectOf(pluginID, pod))), [pluginID, pods, tooMany]);
  const itself = useMemo(() => (workload === undefined ? NONE : [subjectOf(pluginID, workload)]), [pluginID, workload]);
  const current = useAsked(ofPods, SIGNALS, undefined, NOW_INTERVAL_MS);
  const signals = WHOLE_SIGNALS[kind];
  const range = useSignalQuery({ subjects: itself, signals, window: { range: HOUR }, intervalMs: HOUR.stepMs, enabled: itself.length > 0 });
  const [subject] = itself;
  const answers = signals.map((signal) => (subject === undefined ? undefined : range.resultOf(subject, signal)));
  const ofWorkload = answers.slice(0, RESOURCES.length);
  const whole = wholeOf(ofWorkload, range.phase !== 'ready' && range.phase !== 'error');
  // The Pods are asked for their hours only where the source sums nothing for the workload.
  const alone = useAsked(whole === 'unknown' && ofPods.length <= MAX_PODS_OF_NOW ? ofPods : NONE, SIGNALS, HOUR, HOUR.stepMs);

  const of = workload?.addressKey ?? '';
  // A workload that wants no Pod and has none running has no card, from the first: one that wants some keeps its card.
  const none = (pods === undefined || pods?.length === 0) && (workload === undefined || desiredOf(kind, workload) === 0);
  const now = pods === null ? kv('usage', 'Usage now', 'CPU and memory', untold, USAGE_PRIORITY)
    : none ? undefined
    : pods === undefined ? pendingUsage()
    : tooMany ? kv('usage', 'Usage now', 'CPU and memory', `Not totalled: more than ${grouped(MAX_PODS)} Pods.`, USAGE_PRIORITY)
    : pods.length === 0 ? idleUsage()
    : usageNow(pods, current);
  const shown = useHeld<DetailSection | undefined>(of, now, now === undefined || !waitingOnly(now), (a, b) => sameSections(a === undefined ? [] : [a], b === undefined ? [] : [b]));
  const off = range.off || current.off;
  const changedAt = useChangedAt(of, listed);
  const tooFull = whole === 'summed' && foreign(answers[RESOURCES.length], listed?.has, changedAt);
  const where = workload === undefined ? '' : `${pluginID}\n${workload.route.connection}`;
  const hour = workload === undefined ? [] : tooFull ? overfull(pods ?? []) : history(whole, ofWorkload, linesOf(workload, pods, desiredOf(kind, workload)), pods, alone, off, drawsTwo(where));
  useHourSeen(where, hour);
  // Switched off, or while the Pods of now are asked again, the page keeps the hour it drew.
  const drawn = hour.some((section) => section.kind === 'chart' && section.series.some(({ points }) => points.length > 0));
  // A sum that cannot be trusted takes the place of the hour that was drawn.
  const kept = useHeld(of, hour, (drawn && !off) || tooFull, sameSections);

  return [...(shown === undefined ? [] : [shown]), ...(drawn && !off ? hour : kept.map((section) => (off && !section.title.endsWith('off') ? { ...section, title: `${section.title} · live metrics off` } : section)))];
}
