import type { ChipTone, TimelineMark, TimelineRow, TimelineSpan } from '@omniviewdev/kit';

import type { Asked, Member, ObjectId, ObjectRef, ReleaseFacts } from './facts';
import { valueOf } from './facts';
import { awayOf, glyphOf, isPast, liveFace } from './objects';
import { amount, clock, makerWord, plural, rev, writerWord } from './words';

/** The last write of one program to one object. The name is what the program says of itself. Without `at` the time that the cluster has cannot be true. */
export type Write = { readonly id: ObjectId; readonly ref: ObjectRef; readonly by: string; readonly at?: string | undefined; readonly fields: readonly string[]; readonly more: number; /** A part of Kubernetes itself wrote it. */ readonly cluster?: boolean };
export type Outside = { /** When the plugin looked. What came later is not in it. */ readonly read?: string | undefined; readonly writes: readonly Write[]; readonly more: number; readonly missing: number; readonly unread: number; readonly needs: readonly string[]; /** When the cluster stored the record of a revision. */ readonly stored: ReadonlyMap<number, number> };
/** A stretch of time in which a workload had the same Pods ready. Times are in milliseconds. Without `ready` nobody recorded how many. */
export type Stretch = { readonly from: number; readonly to: number; readonly ready?: number | undefined; readonly desired?: number | undefined; /** What its controller says of it, where that is more than that all is well. */ readonly status?: { readonly word: string; readonly tone: 'info' | 'warning' | 'error' } | undefined };
/** What the host recorded of a workload. `since`: before it nothing was recorded or read. `proven`: the host says itself what it recorded, and what not. */
export type Recorded = { readonly state: 'ready'; readonly stretches: readonly Stretch[]; readonly since: number; readonly gaps: readonly Stretch[]; readonly proven: boolean; /** When the release began, where that is recorded. */ readonly began?: number | undefined } | { readonly state: 'reading' | 'failed' };
export type Life = { readonly outside: Asked<Outside>; /** Absent where the host keeps no history. While that is asked it is on its way. */ readonly recorded?: ReadonlyMap<ObjectId, Recorded> | 'reading' | undefined; readonly again: () => void };

const answerOf = <T>(asked: Asked<T>) => asked.state === 'reading' ? undefined : valueOf(asked);

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const BEFORE = 10 * MINUTE;
export const MOST = 10;
export const ranges = [{ value: '1h', label: '1 h', size: HOUR }, { value: '6h', label: '6 h', size: 6 * HOUR }, { value: '1d', label: '24 h', size: DAY }, { value: '7d', label: '7 d', size: 7 * DAY }, { value: '30d', label: '30 d', size: 30 * DAY }, { value: 'all', label: 'All', size: Infinity }] as const;
export type Range = typeof ranges[number]['value'];

/** Something that happened. Without a time that can be true `at` is before everything. */
export type Happened = {
  readonly id: string; readonly row: string; readonly at: number; readonly tone?: ChipTone | undefined;
  /** The program that did it. Absent where the cluster did, or nobody says who. */
  readonly by?: string | undefined;
  /** The object. A revision is of the release. */
  readonly ref?: ObjectRef | undefined; readonly object?: ObjectId | undefined;
  /** What it was, in words: `r7`, `1 of 3 ready`, and what is to add to them. */
  readonly what: string; readonly detail?: string | undefined;
  /** The places that were written. `more`: so many others are only counted. */
  readonly fields?: readonly string[] | undefined; readonly more?: number | undefined;
  readonly revision?: number | undefined; readonly write?: ObjectId | undefined; readonly drop?: boolean | undefined;
};

const kinds = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);
const isDown = ({ live }: Member) => { const replicas = valueOf(live)?.replicas; return replicas ? replicas.ready < replicas.desired : false; };
/** The workloads of a release. Where not all of them are drawn the ones with missing Pods come first. Else each stays where it is, whatever becomes of it. */
export function workloadsOf({ members }: Pick<ReleaseFacts, 'members'>) {
  const found = members.filter(({ relation, ref }) => relation === 'manifest' && ref.group === 'apps' && kinds.has(ref.kind));
  return found.length > MOST ? found.sort((a, b) => Number(isDown(b)) - Number(isDown(a))) : found;
}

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

const recordedOf = ({ recorded }: Life, id: ObjectId) => recorded === 'reading' ? undefined : recorded?.get(id);
/** Whether something is still on its way that adds to what happened. */
export const isAsking = (facts: ReleaseFacts, life: Life) => life.outside.state === 'reading' || life.recorded === 'reading' || (life.recorded !== undefined && workloadsOf(facts).slice(0, MOST).some(({ id }) => { const recorded = recordedOf(life, id); return !recorded || recorded.state === 'reading'; }));

/** Everything that is known to have happened, the newest first. */
export function happenedOf(facts: ReleaseFacts, life: Life): readonly Happened[] {
  const out: Happened[] = [], stored = answerOf(life.outside)?.stored;
  // A revision has its time from the machine that ran Helm, and its record has one from the cluster. One that is far later is that of a backup.
  const timeOf = (number: number, at: string) => { const said = Date.parse(at), made = stored?.get(number); return made !== undefined && Math.abs(made - said) < HOUR ? made : said; };
  for (const { number, at, status, note, by } of facts.revisions.items) {
    if (at) out.push({ id: `r${number}`, row: 'revisions', at: timeOf(number, at), what: rev(number), by: by ? makerWord(by) : 'Helm', detail: status === 'Failed' ? note ?? status : status, tone: status === 'Failed' ? 'error' : undefined, revision: number });
  }
  for (const [index, { id, ref, by, at, fields, more, cluster }] of (answerOf(life.outside)?.writes ?? []).entries()) {
    out.push({ id: `w${index}`, row: cluster ? 'cluster' : 'outside', at: at ? Date.parse(at) : -Infinity, by: cluster ? undefined : writerWord(by), ref, object: id, what: cluster ? 'Cluster' : writerWord(by), fields, more, tone: cluster ? 'muted' : 'warning', write: cluster ? undefined : id });
  }
  for (const member of workloadsOf(facts).slice(0, MOST)) {
    const recorded = recordedOf(life, member.id);
    if (recorded?.state !== 'ready') continue;
    const seen = seenOf(recorded), now = Date.parse(facts.now);
    seen.forEach((stretch, index) => {
      const last = seen[index - 1];
      if (stretch.up || (last?.up && toneOf(stretch) === 'success') || stretch.from > now) return;
      if (stretch.late) {
        out.push({ id: `${member.id}@${stretch.from}`, row: member.id, at: stretch.from, what: count(stretch), ref: member.ref, object: member.id, detail: 'Not ready after 10 min', tone: toneOf(stretch), drop: true });
        return;
      }
      if (!last || last.to < stretch.from) { // When it changed is not known, and only that Pods are missing now is an event.
        const same = last && last.ready === stretch.ready && last.desired === stretch.desired;
        if (!same && tones.indexOf(toneOf(stretch)) > tones.indexOf('info')) out.push({ id: `${member.id}@${stretch.from}`, row: member.id, at: stretch.from, what: count(stretch), ref: member.ref, object: member.id, detail: 'Not recorded before', tone: toneOf(stretch), drop: podTone(stretch) !== 'success' });
        return;
      }
      // A rollout that goes as it should is drawn, and is nothing that happened.
      if (Math.max(tones.indexOf(toneOf(stretch)), tones.indexOf(toneOf(last))) <= tones.indexOf('info')) return;
      const less = tones.indexOf(toneOf(stretch)) > Math.max(2, tones.indexOf(toneOf(last))) || (stretch.ready ?? 0) - (stretch.desired ?? 0) < (last.ready ?? 0) - (last.desired ?? 0);
      out.push({ id: `${member.id}@${stretch.from}`, row: member.id, at: stretch.from, what: count(stretch), ref: member.ref, object: member.id, detail: `Before ${count(last)}`, tone: toneOf(stretch), drop: less && stretch.ready !== undefined });
    });
  }
  // The cluster keeps a time in whole seconds. Where a revision is of the same one, nobody knows which came first, and they have one time.
  const seconds = new Set(out.flatMap(item => item.row === 'outside' || item.row === 'cluster' ? [item.at] : []));
  return out.map(item => item.revision && seconds.has(second(item.at)) ? { ...item, at: second(item.at) } : item).sort((a, b) => a.at === b.at ? 0 : b.at - a.at);
}

/** The smallest range that has the newest revision. It is known before any answer, so the axis stays where it is when they come. */
export function rangeFor({ head }: Pick<ReleaseFacts, 'head'>, now: number): Range {
  const oldest = head.at ? Date.parse(head.at) : now;
  return ranges.find(({ size }) => now - oldest <= size * 0.95)!.value;
}

/** All Pods of all workloads are ready and no controller says otherwise. What nobody sees now is not ready now. */
export function isReady(facts: ReleaseFacts): boolean {
  const workloads = workloadsOf(facts);
  return workloads.length > 0 && !isPast(workloads) && workloads.every(({ live }) => { const seen = valueOf(live); return seen?.replicas !== undefined && seen.replicas.ready >= seen.replicas.desired && seen.state.role === 'healthy'; });
}

/** What to look at first: the last time that Pods went missing, else what happened last. With `ready` all are here again, and what happened last comes first. */
export function firstOf(happened: readonly Happened[], from: number, ready = false): Happened | undefined {
  const seen = happened.filter(({ at, row }) => isFinite(at) && at >= from && row !== 'cluster');
  return !ready && seen.find(({ drop }) => drop) || seen[0];
}

/** What is not known of the changes from outside, in half a line each. */
export function notesOf({ outside }: Life): readonly string[] {
  if (outside.state !== 'known') return [outside.state === 'reading' ? 'Loading' : outside.state === 'denied' ? 'No access' : 'Not read'];
  const { more, missing, unread, writes } = outside.value, untimed = writes.filter(({ at, cluster }) => !at && !cluster).length;
  return ([[unread, 'not read'], [missing, 'missing'], [untimed, 'no time'], [more, 'more']] as const).flatMap(([count, word]) => count ? [`${amount(count)} ${word}`] : []);
}

/** What the lane and the list know a row by that is no object. */
export const leads = { revisions: {}, outside: { icon: 'pencil', tone: 'warning' }, cluster: { icon: 'circle', tone: 'muted' } } as const satisfies Record<string, TimelineRow['lead']>;

export type Drawn = { readonly domain: readonly [number, number]; readonly format: (value: number) => string; readonly rows: readonly TimelineRow[]; /** The mark or the stretch that stands for something that happened. */ readonly marks: ReadonlyMap<string, string>; readonly more: number };

const text = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
/** The axis counts from a midnight in minutes, hours or days, so that its ticks fall on round times. */
function axisOf(from: number, to: number) {
  const midnight = new Date(from); midnight.setHours(0, 0, 0, 0);
  const unit = to - from <= 2 * HOUR ? MINUTE : to - from <= 2 * DAY ? HOUR : DAY, base = midnight.getTime();
  return { place: (at: number) => (at - base) / unit, format: (value: number) => { const at = base + value * unit; return unit === DAY ? text.format(at) : clock(new Date(at).toISOString()); } };
}

export function drawnOf(facts: ReleaseFacts, life: Life, happened: readonly Happened[], range: Range, now: number): Drawn {
  const size = ranges.find(({ value }) => value === range)!.size, oldest = happened.findLast(({ row }) => row === 'revisions')?.at ?? now - HOUR;
  // Time before the release was there says nothing of it, so the axis begins with it.
  const first = facts.record.firstDeployed ? Date.parse(facts.record.firstDeployed) : oldest;
  const from = Math.max(now - size, Math.min(first, now - 10 * MINUTE) - (now - first) * 0.02), start = Math.max(from, first), { place, format } = axisOf(from, now);
  const time = (at: number) => clock(new Date(at).toISOString(), now - from <= 6 * HOUR), marks = new Map<string, string>();
  // What stands too close to be told apart is one mark, which is where its newest one is.
  const marksOf = (row: keyof typeof leads): TimelineMark[] => {
    const groups: Happened[][] = [];
    for (const item of happened) {
      if (item.row !== row || item.at < from) continue;
      const last = groups.at(-1);
      if (last && last[0].at - item.at < (now - from) * 0.01) last.push(item); else groups.push([item]);
    }
    return groups.map(group => {
      const [newest] = group, end = group.at(-1)!;
      for (const item of group) marks.set(item.id, newest.id);
      return { id: newest.id, at: place(newest.at), ...leads[row], tone: group.some(({ tone }) => tone === 'error') ? 'error' : newest.tone,
        label: group.length > 1 ? `${plural(group.length, 'change')} ${time(end.at)} – ${time(newest.at)}` : [newest.what, newest.detail ?? newest.fields?.[0], time(newest.at)].filter(Boolean).join(' · ') };
    });
  };
  const outside = answerOf(life.outside), notes = notesOf(life), reading = life.outside.state === 'reading', workloads = workloadsOf(facts), stem = `${facts.release.name}-`;
  // Every lane is here before the answers are, so nothing moves when they come.
  const rows: TimelineRow[] = [
    { id: 'revisions', label: 'Revisions', lead: leads.revisions, marks: marksOf('revisions'), value: rev(facts.head.number) },
    ...workloads.slice(0, MOST).map((member): TimelineRow => {
      const { id, ref, live } = member;
      const recorded = recordedOf(life, id), seen = valueOf(live), replicas = seen?.replicas, past = live.state === 'stale';
      const row: TimelineRow = { id, label: ref.name, meta: awayOf(member, facts), stem, visual: glyphOf(facts.connection, ref), value: replicas ? `${past ? 'Was ' : ''}${amount(replicas.ready)}/${amount(replicas.desired)}` : undefined, status: past ? liveFace(live).role : seen?.state.role };
      const gap = (label: string, start: number, end = now): TimelineSpan => ({ from: place(start), to: place(end), label, shape: 'gap', tone: 'muted' });
      if (recorded?.state !== 'ready') return life.recorded === undefined || recorded?.state === 'failed' ? { ...row, spans: [gap(recorded ? 'Not read' : 'Not recorded', start)] } : { ...row, pending: true };
      const spans: TimelineSpan[] = recorded.since > start ? [gap('Not recorded', start, Math.min(recorded.since, now))] : [];
      for (const stretch of seenOf(recorded)) {
        if (stretch.to < from || stretch.from > now) continue;
        const key = `${id}@${stretch.from}`; marks.set(key, key);
        spans.push({ id: key, from: place(Math.max(stretch.from, from)), to: place(Math.min(stretch.to, now)), tone: stretch.up ? 'info' : toneOf(stretch), shape: recorded.proven ? 'bar' : 'hatch', label: `${count(stretch)} · ${time(stretch.from)}${recorded.proven ? '' : ' · Not recorded throughout'}` });
      }
      for (const { from: begins, to: ends } of recorded.gaps) if (ends > from) spans.push(gap('Not recorded', Math.max(begins, from), Math.min(ends, now)));
      return { ...row, spans: spans.sort((a, b) => a.from - b.from) };
    }),
    { id: 'outside', label: 'Changed outside', lead: leads.outside, pending: reading, marks: marksOf('outside'), value: reading ? undefined : notes[0] ?? (outside?.writes.every(({ cluster }) => cluster) ? 'No trace' : undefined), valueTip: reading || notes[0] ? undefined : 'Upgrades erase traces' },
    { id: 'cluster', label: 'Cluster', lead: leads.cluster, pending: reading, marks: marksOf('cluster') },
  ];
  return { domain: [place(from), place(now)], format, rows, marks, more: Math.max(0, workloads.length - MOST) };
}
