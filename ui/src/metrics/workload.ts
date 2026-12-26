import { type LineChartSeries, type MeterStripItem } from '@omniviewdev/kit';
import type { DetailSection } from '@omniviewdev/runtime/ui/pages/v1';
import { useSignalQuery, type HostRecord, type SignalQuery, type SignalResult, type SignalSubjectRequest } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { member, text } from '../kinds/object';

import { podAmount } from './bounds';
import { HISTORY_NONE, HISTORY_PRIORITY, HISTORY_WORDS, historyChart, HOUR, OF_THE_SOURCE, USAGE_PRIORITY, type ChartBeingRead, type ChartNeedingSource } from './usage';
import { amount, CURRENT_WORDS, currentRead, NOW_INTERVAL_MS, OFF, RESOURCES, SIGNALS, UNREAD } from './words';

// The CPU and memory of a workload: what its running Pods use between them, now and over the last hour, each against what the same Pods ask for. A sum says how many Pods are in it, and a Pod that did not answer is in neither side.

/** The subjects of one query, the most the host takes, and the queries made: the most Pods that are summed. */
const PER_QUERY = 256;
const MAX_PODS = 4 * PER_QUERY;
/** A Pod that was made this recently may not have a point yet. */
const SCRAPED_MS = 120_000;

const grouped = (value: number): string => value.toLocaleString('en-US');
const many = (answered: number, all: number): string => ` · ${answered === all ? grouped(all) : `${grouped(answered)} of ${grouped(all)}`} ${all === 1 && answered === 1 ? 'Pod' : 'Pods'}`;

type Asked = { readonly off: boolean; readonly waiting: boolean; readonly result: (at: number, signal: string) => SignalResult | undefined; readonly last: (at: number, signal: string) => SignalResult | undefined };

/** The signals of every subject, in as many queries as the host takes; a fixed number of them, as hooks are. */
function useAsked(subjects: readonly SignalSubjectRequest[], window: typeof HOUR | undefined, intervalMs: number): Asked {
  const [first, second, third, fourth] = useMemo(() => [0, 1, 2, 3].map((part) => subjects.slice(part * PER_QUERY, (part + 1) * PER_QUERY)), [subjects]) as [
    SignalSubjectRequest[], SignalSubjectRequest[], SignalSubjectRequest[], SignalSubjectRequest[],
  ];
  const options = (part: SignalSubjectRequest[]) => ({ subjects: part, signals: SIGNALS, ...(window === undefined ? {} : { window: { range: window } }), intervalMs, enabled: part.length > 0 });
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

function usageNow(pods: readonly HostRecord[], asked: Asked): DetailSection {
  // Off, the last that was read stands in.
  const resultOf = (at: number, signal: string) => asked.result(at, signal) ?? (asked.off ? asked.last(at, signal) : undefined);
  const results = SIGNALS.map((signal) => pods.map((_, at) => resultOf(at, signal)));
  if (results.every((of) => of.every((result) => result?.status === 'unsupported'))) {
    return kv('usage', 'Usage now', 'CPU and memory', CURRENT_WORDS.unsupported, USAGE_PRIORITY);
  }
  if (results.every((of) => of.every((result) => result?.status === 'denied'))) {
    return kv('usage', 'Usage now', 'CPU and memory', CURRENT_WORDS.denied, USAGE_PRIORITY);
  }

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
    return { id, label, format, value: used, references, ...(references.length === 0 ? { note: 'Not every Pod has a request or limit.' } : {}) };
  });
  return { id: 'usage', kind: 'meters', title: `Usage now${answered.size === 0 ? '' : many(answered.size, pods.length)}`, priority: USAGE_PRIORITY, items };
}

type Points = LineChartSeries['points'];

/** The points of the Pods added up, time by time. A time at which a Pod that ran then has no point is a gap, since a smaller sum would not be the workload's; so is one at which no Pod has a point. */
function summed(of: ReadonlyArray<{ readonly pod: HostRecord; readonly points: ReadonlyMap<number, number | null> }>): Points {
  const times = [...new Set(of.flatMap(({ points }) => [...points.keys()]))].sort((a, b) => a - b);
  const since = of.map(({ pod }) => Date.parse(text(member(member(pod.record.body, 'metadata'), 'creationTimestamp')) ?? '') + SCRAPED_MS);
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

function history(pods: readonly HostRecord[], asked: Asked): readonly DetailSection[] {
  const mark = asked.off ? ' · live metrics off' : '';
  const results = SIGNALS.map((signal) => pods.map((_, at) => asked.result(at, signal)));
  if (!asked.off && asked.waiting && results.every((of) => of.every((result) => result === undefined))) {
    const reading: ChartBeingRead = { ...historyChart(RESOURCES[0], [], undefined, undefined, ''), id: 'history', title: 'Last hour', loading: true };
    return [reading];
  }

  const charts: DetailSection[] = [];
  const without: Array<{ readonly label: string; readonly words: string }> = [];
  const sourceless = results.every((of) => of.every((result) => OF_THE_SOURCE.has(result?.status)));
  RESOURCES.forEach((resource, which) => {
    const of = results[which];
    if (of.every((result) => OF_THE_SOURCE.has(result?.status))) {
      if (!sourceless || which === 0) {
        const chart: ChartNeedingSource = { ...historyChart(resource, [], undefined, undefined, mark), ...(sourceless ? { id: 'history', title: `Last hour${mark}` } : {}), needsSource: 'metrics' };
        charts.push(chart);
      }

      return;
    }

    const counted = pods.flatMap((pod, at) => {
      const series = of[at]?.status === 'ok' ? of[at].series[0] : undefined;
      // A `null` is a gap and stays one. A value whose source said no time has no place on a chart.
      const points = new Map(series?.times.flatMap((time, index) => (time === null ? [] : [[time / 1000, series.values[index] ?? null] as const])) ?? []);
      return [...points.values()].some((value) => value !== null) ? [{ pod, points }] : [];
    });
    if (counted.length === 0) {
      const read = of.find((result) => result !== undefined && !OF_THE_SOURCE.has(result.status));
      const words = read === undefined ? (asked.off ? OFF : asked.waiting ? 'Still reading history.' : UNREAD) : HISTORY_WORDS[read.status as keyof typeof HISTORY_WORDS] ?? HISTORY_NONE;
      without.push({ label: resource.label, words });
      return;
    }

    const measured = counted.map(({ pod }) => pod);
    charts.push(historyChart(resource, summed(counted), together(measured, 'requests', resource.id), together(measured, 'limits', resource.id), `${many(counted.length, pods.length)}${mark}`));
  });

  const [first] = without;
  if (first === undefined) {
    return charts;
  }

  // One line where CPU and memory have the same reason.
  const rows = without.length === RESOURCES.length && without.every(({ words }) => words === first.words) ? [{ label: 'History', words: first.words }] : without;
  return [...charts, { id: 'history', kind: 'kv', title: 'Last hour', priority: HISTORY_PRIORITY, rows: rows.map(({ label, words }) => ({ id: label, label, cell: { kind: 'text', text: words } })) }];
}

/** What the running Pods of a workload use. `pods` is nothing while they are read. */
export function useWorkloadUsage(pluginID: string, pods: readonly HostRecord[] | undefined): readonly DetailSection[] {
  const tooMany = pods !== undefined && pods.length > MAX_PODS;
  const subjects = useMemo(
    () => (pods === undefined || tooMany ? [] : pods.map((pod): SignalSubjectRequest => ({ pluginId: pluginID, route: pod.route, reference: pod.record.reference }))),
    [pluginID, pods, tooMany],
  );
  const current = useAsked(subjects, undefined, NOW_INTERVAL_MS);
  const range = useAsked(subjects, HOUR, HOUR.stepMs);
  // Switched off, the page keeps drawing the hour it drew, so that nothing under it moves.
  const [drawn, setDrawn] = useState<{ readonly of: readonly SignalSubjectRequest[]; readonly sections: readonly DetailSection[] }>({ of: subjects, sections: [] });
  const hour = pods === undefined || pods.length === 0 || tooMany ? [] : history(pods, range);
  const charted = hour.some((section) => section.kind === 'chart' && section.series.some(({ points }) => points.length > 0));
  if (charted && !range.off && (drawn.of !== subjects || !sameCharts(drawn.sections, hour))) {
    setDrawn({ of: subjects, sections: hour });
  }

  if (pods === undefined) {
    return [pendingUsage()];
  }
  if (tooMany) {
    return [kv('usage', 'Usage now', 'CPU and memory', `Not totalled: more than ${grouped(MAX_PODS)} Pods.`, USAGE_PRIORITY)];
  }
  if (pods.length === 0) {
    return [];
  }

  const kept = range.off && drawn.of === subjects && drawn.sections.length > 0 ? drawn.sections.map((section) => ({ ...section, title: `${section.title} · live metrics off` })) : hour;
  return [usageNow(pods, current), ...kept];
}

/** Whether two hours drawn say the same: a chart is taken again only for new points. */
function sameCharts(a: readonly DetailSection[], b: readonly DetailSection[]): boolean {
  const said = (sections: readonly DetailSection[]) => JSON.stringify(sections.map((section) => (section.kind === 'chart' ? [section.title, section.series.map(({ points }) => points)] : section.id)));
  return said(a) === said(b);
}
