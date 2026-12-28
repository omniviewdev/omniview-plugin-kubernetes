import type { ChipTone, TimelineMark, TimelineRow, TimelineSpan } from '@omniviewdev/kit';

import type { Asked, Member, ObjectId, ObjectRef, ReleaseFacts } from './facts';
import { valueOf } from './facts';
import { isPast, liveFace, titleOf } from './objects';
import { amount, clock, plural, rev, writerWord } from './words';

/** The last write of one program to one object. The name is what the program says of itself. Without `at` the time that the cluster has cannot be true. */
export type Write = { readonly id: ObjectId; readonly ref: ObjectRef; readonly by: string; readonly at?: string | undefined; readonly fields: readonly string[]; readonly more: number; /** A part of Kubernetes itself wrote it. */ readonly cluster?: boolean };
export type Outside = { /** When the plugin looked. What came later is not in it. */ readonly read?: string | undefined; readonly writes: readonly Write[]; readonly more: number; readonly missing: number; readonly unread: number; readonly needs: readonly string[]; /** When the cluster stored the record of a revision. */ readonly stored: ReadonlyMap<number, number> };
/** A stretch of time in which a workload had the same Pods ready. Times are in milliseconds. Without `ready` nobody recorded how many. */
export type Stretch = { readonly from: number; readonly to: number; readonly ready?: number | undefined; readonly desired?: number | undefined; /** What its controller says of it, where that is more than that all is well. */ readonly status?: { readonly word: string; readonly tone: 'info' | 'warning' | 'error' } | undefined };
/** What the host recorded of a workload. `since`: before it nothing was recorded or read. `proven`: the host says itself what it recorded, and what not. */
export type Recorded = { readonly state: 'ready'; readonly stretches: readonly Stretch[]; readonly since: number; readonly gaps: readonly Stretch[]; readonly proven: boolean; /** When the release began, where that is recorded. */ readonly began?: number | undefined } | { readonly state: 'reading' | 'failed' };
export type Life = { readonly outside: Asked<Outside>; /** Absent where the host keeps no history. */ readonly recorded?: ReadonlyMap<ObjectId, Recorded> | undefined; readonly again: () => void };

const answerOf = <T>(asked: Asked<T>) => asked.state === 'reading' ? undefined : valueOf(asked);

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const BEFORE = 10 * MINUTE, OUTSIDE = 20;
export const MOST = 10;
export const ranges = [{ value: '1h', label: '1 h', size: HOUR }, { value: '6h', label: '6 h', size: 6 * HOUR }, { value: '1d', label: '24 h', size: DAY }, { value: '7d', label: '7 d', size: 7 * DAY }, { value: '30d', label: '30 d', size: 30 * DAY }, { value: 'all', label: 'All', size: Infinity }] as const;
export type Range = typeof ranges[number]['value'];

/** Something that happened. Without a time that can be true `at` is before everything. */
export type Happened = {
  readonly id: string; readonly row: string; readonly at: number; readonly what: string; readonly object: string; readonly detail: string; readonly tone?: ChipTone | undefined;
  readonly revision?: number | undefined; readonly write?: ObjectId | undefined; readonly drop?: boolean | undefined;
  /** The cluster set a number of Pods. */
  readonly scales?: boolean | undefined;
};

const kinds = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);
const isDown = ({ live }: Member) => { const replicas = valueOf(live)?.replicas; return replicas ? replicas.ready < replicas.desired : false; };
/** The workloads of a release, the ones with missing Pods first. */
export const workloadsOf = ({ members }: ReleaseFacts) => members.filter(({ relation, ref }) => relation === 'manifest' && ref.group === 'apps' && kinds.has(ref.kind)).sort((a, b) => Number(isDown(b)) - Number(isDown(a)));

const count = ({ ready, desired, status }: Stretch) => [ready === undefined || desired === undefined ? 'Unknown' : `${amount(ready)} of ${amount(desired)} ready`, status?.word].filter(Boolean).join(' · ');
const podTone = ({ ready, desired }: Stretch): ChipTone => ready === undefined || desired === undefined || desired === 0 ? 'muted' : ready >= desired ? 'success' : ready === 0 ? 'error' : 'warning';
const tones: readonly ChipTone[] = ['muted', 'success', 'info', 'warning', 'error'];
/** The worse of what its Pods and its controller say. */
const toneOf = (stretch: Stretch): ChipTone => tones[Math.max(tones.indexOf(podTone(stretch)), tones.indexOf(stretch.status?.tone ?? 'muted'))];

const second = (at: number) => Math.floor(at / 1000) * 1000;

type Seen = Stretch & { /** The way up of an install, which is no break. */ readonly up?: boolean; /** The install took longer than that. */ readonly late?: boolean };
/** What was recorded, where the way up of an install is told apart: until the Pods are ready for the first time, and no longer than Helm waits, as nobody stores how long that was. */
function seenOf({ began, stretches }: Extract<Recorded, { state: 'ready' }>): readonly Seen[] {
  if (began === undefined) return stretches;
  const ends = began + BEFORE, first = stretches.findIndex(stretch => stretch.desired === 0 || toneOf(stretch) === 'success'), way = first < 0 ? stretches.length : first;
  return stretches.flatMap((stretch, index): readonly Seen[] => index >= way ? [stretch] : [
    ...(stretch.from < ends ? [{ ...stretch, to: Math.min(stretch.to, ends), up: true }] : []),
    ...(stretch.to > ends ? [{ ...stretch, from: Math.max(stretch.from, ends), late: stretch.from <= ends }] : []),
  ]);
}

/** Everything that is known to have happened, the newest first. */
export function happenedOf(facts: ReleaseFacts, life: Life): readonly Happened[] {
  const out: Happened[] = [], stored = answerOf(life.outside)?.stored;
  // A revision has its time from the machine that ran Helm, and its record has one from the cluster. One that is far later is that of a backup.
  const timeOf = (number: number, at: string) => { const said = Date.parse(at), made = stored?.get(number); return made !== undefined && Math.abs(made - said) < HOUR ? made : said; };
  for (const { number, at, status, chart, version, note } of facts.revisions.items) {
    if (at) out.push({ id: `r${number}`, row: 'revisions', at: timeOf(number, at), what: rev(number), object: [chart, version].filter(Boolean).join(' '), detail: status === 'Failed' ? note ?? status : status, tone: status === 'Failed' ? 'error' : undefined, revision: number });
  }
  for (const [index, { id, ref, by, at, fields, more, cluster }] of (answerOf(life.outside)?.writes ?? []).entries()) {
    out.push({ id: `w${index}`, row: cluster ? 'cluster' : 'outside', at: at ? Date.parse(at) : -Infinity, scales: cluster && fields.includes('spec.replicas'), what: cluster ? 'Cluster' : writerWord(by), object: titleOf(ref), detail: [fields[0], fields.length + more > 1 && `+${fields.length + more - 1}`].filter(Boolean).join(' '), tone: cluster ? 'muted' : 'warning', write: cluster ? undefined : id });
  }
  for (const member of workloadsOf(facts).slice(0, MOST)) {
    const recorded = life.recorded?.get(member.id);
    if (recorded?.state !== 'ready') continue;
    const seen = seenOf(recorded), now = Date.parse(facts.now);
    seen.forEach((stretch, index) => {
      const last = seen[index - 1];
      if (stretch.up || (last?.up && toneOf(stretch) === 'success') || stretch.from > now) return;
      if (stretch.late) {
        out.push({ id: `${member.id}@${stretch.from}`, row: member.id, at: stretch.from, what: count(stretch), object: titleOf(member.ref), detail: 'Not ready after 10 min', tone: toneOf(stretch), drop: true });
        return;
      }
      if (!last || last.to < stretch.from) { // When it changed is not known, and only that Pods are missing now is an event.
        const same = last && last.ready === stretch.ready && last.desired === stretch.desired;
        if (!same && tones.indexOf(toneOf(stretch)) > tones.indexOf('info')) out.push({ id: `${member.id}@${stretch.from}`, row: member.id, at: stretch.from, what: count(stretch), object: titleOf(member.ref), detail: 'Not recorded before', tone: toneOf(stretch), drop: podTone(stretch) !== 'success' });
        return;
      }
      // A rollout that goes as it should is drawn, and is nothing that happened.
      if (Math.max(tones.indexOf(toneOf(stretch)), tones.indexOf(toneOf(last))) <= tones.indexOf('info')) return;
      const less = tones.indexOf(toneOf(stretch)) > Math.max(2, tones.indexOf(toneOf(last))) || (stretch.ready ?? 0) - (stretch.desired ?? 0) < (last.ready ?? 0) - (last.desired ?? 0);
      out.push({ id: `${member.id}@${stretch.from}`, row: member.id, at: stretch.from, what: count(stretch), object: titleOf(member.ref), detail: `Before ${count(last)}`, tone: toneOf(stretch), drop: less && stretch.ready !== undefined });
    });
  }
  // The cluster keeps a time in whole seconds. Where a revision is of the same one, nobody knows which came first, and they have one time.
  const seconds = new Set(out.flatMap(item => item.row === 'outside' || item.row === 'cluster' ? [item.at] : []));
  return out.map(item => item.revision && seconds.has(second(item.at)) ? { ...item, at: second(item.at) } : item).sort((a, b) => a.at === b.at ? 0 : b.at - a.at);
}

/** The smallest range that has the newest revision and what was written beside it. */
export function rangeFor(happened: readonly Happened[], now: number): Range {
  const newest = (row: string) => happened.find(item => item.row === row && isFinite(item.at))?.at ?? now, oldest = Math.min(newest('revisions'), newest('outside'));
  return ranges.find(({ size }) => now - oldest <= size * 0.95)!.value;
}

/** Since when all Pods of all workloads are ready and no controller says otherwise, as far as it is known now. Without a time that is recorded only that they are. */
export function readyOf(facts: ReleaseFacts, life: Life): { readonly since?: number | undefined } | undefined {
  const workloads = workloadsOf(facts);
  // What nobody sees now is not ready now.
  if (!workloads.length || isPast(workloads) || !workloads.every(({ live }) => { const seen = valueOf(live); return seen?.replicas && seen.replicas.ready >= seen.replicas.desired && seen.state.role === 'healthy'; })) return undefined;
  const times = workloads.map(({ id }) => {
    const recorded = life.recorded?.get(id);
    if (recorded?.state !== 'ready' || !recorded.proven) return undefined;
    let begins: number | undefined, next = Infinity;
    for (const stretch of recorded.stretches.toReversed()) {
      if (stretch.to < next) return undefined; // Before that nothing is recorded, so nobody knows since when.
      if (toneOf(stretch) !== 'success' && podTone(stretch) !== 'muted') return begins;
      begins = next = stretch.from;
    }
    return recorded.began === undefined ? undefined : begins;
  });
  return { since: times.every(time => time !== undefined) ? Math.max(...times) : undefined };
}

/** What to look at first: the last time that Pods went missing, else what happened last. With `ready` all are here again, and what happened last comes first. */
export function firstOf(happened: readonly Happened[], from: number, ready = false): Happened | undefined {
  const seen = happened.filter(({ at, row }) => isFinite(at) && at >= from && row !== 'cluster');
  return !ready && seen.find(({ drop }) => drop) || seen[0];
}

/**
 * What came before a time: all of the ten minutes before it, the last revision, the last time that Pods went missing, the last number of Pods that the cluster set since `from`, and every change
 * from outside, however long ago: its trace is there, so it still holds, and often it works only when a later upgrade starts the Pods again. Nothing says that one thing led to another.
 */
export function beforeOf(happened: readonly Happened[], at: number, from = at): { readonly items: readonly Happened[]; /** The older changes from outside that are left out. */ readonly older: number } {
  const past = happened.filter(item => item.at <= at), outside = past.filter(({ row }) => row === 'outside');
  const kept = new Set([past.find(({ row }) => row === 'revisions'), past.find(({ drop }) => drop), past.find(({ scales, at }) => scales && at >= from), ...outside.slice(0, OUTSIDE)]);
  return { items: past.filter(item => kept.has(item) || item.row !== 'outside' && item.at >= at - BEFORE), older: Math.max(0, outside.length - OUTSIDE) };
}

/** What is not known of the changes from outside, in half a line each. */
export function notesOf({ outside }: Life): readonly string[] {
  if (outside.state !== 'known') return [outside.state === 'reading' ? 'Loading' : outside.state === 'denied' ? 'No access' : 'Not read'];
  const { more, missing, unread, writes } = outside.value, untimed = writes.filter(({ at, cluster }) => !at && !cluster).length;
  return ([[unread, 'not read'], [missing, 'missing'], [untimed, 'no time'], [more, 'more']] as const).flatMap(([count, word]) => count ? [`${amount(count)} ${word}`] : []);
}

export type Drawn = { readonly domain: readonly [number, number]; readonly format: (value: number) => string; readonly rows: readonly TimelineRow[]; readonly at: ReadonlyMap<string, number>; readonly more: number };

const text = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
/** The axis counts from a midnight in minutes, hours or days, so that its ticks fall on round times. */
function axisOf(from: number, to: number) {
  const midnight = new Date(from); midnight.setHours(0, 0, 0, 0);
  const unit = to - from <= 2 * HOUR ? MINUTE : to - from <= 2 * DAY ? HOUR : DAY, base = midnight.getTime();
  return { place: (at: number) => (at - base) / unit, format: (value: number) => { const at = base + value * unit; return unit === DAY ? text.format(at) : clock(new Date(at).toISOString()); } };
}

export function drawnOf(facts: ReleaseFacts, life: Life, happened: readonly Happened[], range: Range, now: number): Drawn {
  const size = ranges.find(({ value }) => value === range)!.size, oldest = happened.findLast(({ at }) => isFinite(at))?.at ?? now - HOUR;
  // Time before the release was there says nothing of it, so the axis begins with it.
  const first = facts.record.firstDeployed ? Math.min(Date.parse(facts.record.firstDeployed), happened.findLast(({ row, at }) => row === 'outside' && isFinite(at))?.at ?? now) : oldest;
  const from = Math.max(now - size, Math.min(first, now - 10 * MINUTE) - (now - first) * 0.02), start = Math.max(from, first), { place, format } = axisOf(from, now);
  const time = (at: number) => clock(new Date(at).toISOString(), now - from <= 6 * HOUR), at = new Map<string, number>();
  // What stands too close to be told apart is one mark, which is where its newest one is.
  const marksOf = (row: string, icon?: TimelineMark['icon']): TimelineMark[] => {
    const groups: Happened[][] = [];
    for (const item of happened) {
      if (item.row !== row || item.at < from) continue;
      const last = groups.at(-1);
      if (last && last[0].at - item.at < (now - from) * 0.01) last.push(item); else groups.push([item]);
    }
    return groups.map(group => {
      const [newest] = group, end = group.at(-1)!;
      at.set(`${row} ${newest.id}`, newest.at);
      return { id: newest.id, at: place(newest.at), icon, tone: group.some(({ tone }) => tone === 'error') ? 'error' : newest.tone,
        label: group.length > 1 ? `${plural(group.length, 'change')} ${time(end.at)} – ${time(newest.at)}` : [newest.what, newest.detail, time(newest.at)].filter(Boolean).join(' · ') };
    });
  };
  const rows: TimelineRow[] = [{ id: 'revisions', label: 'Revisions', marks: marksOf('revisions'), value: rev(facts.head.number) }];
  const workloads = life.recorded ? workloadsOf(facts) : [];
  for (const { id, ref, live } of workloads.slice(0, MOST)) {
    const recorded = life.recorded!.get(id), seen = valueOf(live), replicas = seen?.replicas, past = live.state === 'stale', status = past ? liveFace(live).role : seen?.state.role, value = replicas ? `${past ? 'Was ' : ''}${amount(replicas.ready)}/${amount(replicas.desired)}` : undefined;
    if (recorded?.state !== 'ready') { rows.push({ id, label: ref.name, spans: [{ from: place(from), to: place(now), label: recorded?.state === 'failed' ? 'Not read' : 'Loading', shape: 'hatch', tone: 'muted' }], value, status }); continue; }
    const spans: TimelineSpan[] = [];
    if (recorded.since > start) spans.push({ from: place(start), to: place(Math.min(recorded.since, now)), label: 'Not recorded', shape: 'hatch', tone: 'muted' });
    for (const stretch of seenOf(recorded)) {
      if (stretch.to < from || stretch.from > now) continue;
      const key = `${id}@${stretch.from}`; at.set(`${id} ${key}`, Math.max(stretch.from, from));
      spans.push({ id: key, from: place(Math.max(stretch.from, from)), to: place(Math.min(stretch.to, now)), tone: stretch.up ? 'info' : toneOf(stretch), shape: recorded.proven ? 'bar' : 'hatch', label: `${count(stretch)} · ${time(stretch.from)}${recorded.proven ? '' : ' · Not recorded throughout'}` });
    }
    for (const gap of recorded.gaps) if (gap.to > from) spans.push({ from: place(Math.max(gap.from, from)), to: place(Math.min(gap.to, now)), label: 'Not recorded', shape: 'hatch', tone: 'muted' });
    rows.push({ id, label: ref.name, spans: spans.sort((a, b) => a.from - b.from), value, status });
  }
  const outside = answerOf(life.outside), notes = notesOf(life);
  rows.push({ id: 'outside', label: 'Changed outside', marks: marksOf('outside', 'pencil'), value: notes[0] ?? (outside && outside.writes.every(({ cluster }) => cluster) ? ['No trace', outside.read && clock(outside.read, true)].filter(Boolean).join(' · ') : undefined) });
  if (outside?.writes.some(({ cluster }) => cluster)) rows.push({ id: 'cluster', label: 'Cluster', marks: marksOf('cluster') });
  return { domain: [place(from), place(now)], format, rows, at, more: Math.max(0, workloads.length - MOST) };
}
