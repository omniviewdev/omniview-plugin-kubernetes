import { LoadingBody } from '@omniviewdev/kit';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useRecordOpen } from './host';
import { send, useSent, type Planning, type Subject } from './operate';
import { runOfRelease, withStart } from './operations';
import type { ReleaseProps } from './pages';
import { RECOVERY_PAGE, RELEASE_PAGE, releasesNamed, ROLLBACK_PAGE, RUN_PAGE, UPGRADE_PAGE } from './releases';
import { isLoginGone, missingOf } from './snapshot';
import { useNow, useRun, type Reach } from './source';
import { copy, listTarget, useRelease, written } from './useRelease';
import type { AskedText } from './views/compared';
import { homeOf, known, type Asked, type ObjectId, type Params, type ReleaseFacts, type StoredObject, type StoredText } from './views/facts';
import { heardOf, isActive, isOver, movedBetween, NOTE_LIMIT, refIn, usual, type ChangePlan, type Check, type LiveRun, type Mark, type News, type Operation, type Options, type PlannedHook, type PlannedObject, type Run, type Sent, type Standing } from './views/operations';
import { MissingRelease } from './views/release';
import { rev } from './views/words';

// What the pages of a change of a release share: what they read, the ways out of them, and how a plan stands on its page.

/** What all of these pages read, and the ways out that they share. */
export function useChange(props: ReleaseProps, counting = false, looks = true) {
  useRecordOpen(props.context);
  return useChangeOf(props, counting, looks);
}
/** The same for a dialog, which is no page that was opened. */
export function useChangeOf({ context, objectTarget, objectGlyph, objectLogo, isNamespaced }: ReleaseProps, counting = false, looks = true) {
  const { plugin, route: { params }, openPage, setParams } = context;
  const { namespace = '', name = '' } = params;
  const read = useRelease(context, { objectGlyph, objectLogo, isNamespaced }, counting, looks), { id, facts: stored, snapshot, needs, refresh, readAgain, reach } = read;
  const followed = useRun(useMemo(() => runOfRelease(plugin, id, { namespace, name }), [plugin, id, namespace, name]), reach);
  const release = useMemo(() => ({ namespace, name }), [namespace, name]), { run } = followed, facts = useMemo(() => stored && heardOf(stored, run), [stored, run]);
  const act = {
    // Where the page of an object of the release is, by its id.
    linkOf: (object: ObjectId | undefined) => { const ref = object === undefined ? undefined : refIn(object); return ref && objectTarget({ ...ref, namespace: ref.namespace ?? homeOf(release) }); },
    copy, openReleases: () => { openPage?.(listTarget(id)); }, openRelease: () => { openPage?.({ page: RELEASE_PAGE, params: release }); },
    openRun: (plan?: string) => { openPage?.({ page: RUN_PAGE, params: written({ ...release, plan }) }); }, review: (to: number) => { openPage?.({ page: ROLLBACK_PAGE, params: { ...release, to: rev(to) } }); },
    upgrade: () => { openPage?.({ page: UPGRADE_PAGE, params: release }); }, openNotes: () => { openPage?.({ page: RELEASE_PAGE, params: { ...release, sheet: 'notes' } }); },
    // What storage says of an operation of another client is no reason yet: it can be at work.
    recover: (facts?.pending ? facts.pending.stuck : run?.source === 'live' && run.recoverable) && !isActive(run) ? () => { openPage?.({ page: RECOVERY_PAGE, params: release }); } : undefined,
    setParams: (next: Params) => { setParams(written({ ...params, ...next })); },
    signIn: isLoginGone(snapshot) ? refresh : undefined,
    readAgain: () => { refresh?.(); readAgain(); followed.refresh(); },
  };
  const missing = !namespace || !name || snapshot.state.kind !== 'loading' ? <MissingRelease release={namespace ? release : { namespace, name: '' }} state={missingOf(snapshot, needs)} openReleases={act.openReleases} retry={refresh} signIn={isLoginGone(snapshot)} search={() => { openPage?.(releasesNamed(name)); }} uninstall={takenBy(run, act.openRun)} />
    : <LoadingBody label="Release" columns={2} />;
  return { ...read, ...followed, facts, plugin, params, release, act, missing };
}

/** The uninstall that explains why there is no release. */
export const takenBy = (run: Run | undefined, open: () => void) => run?.source === 'live' && run.operation === 'uninstall' && (!isOver(run) || run.state === 'succeeded') ? { over: isOver(run), open: () => { open(); } } : undefined;
/** Whether the release is another one than the plan was made for. The plan can be younger than the last delivery of the record, so only a change after the plan came counts, or a newer revision. */
export function useMoved(facts: ReleaseFacts | undefined, plan: { readonly id: string } | undefined, planned: Mark | undefined): string | undefined {
  const at = facts && `${facts.head.number} ${facts.head.status}`;
  const [seen, setSeen] = useState({ plan: plan?.id, at });
  if (seen.plan !== plan?.id) setSeen({ plan: plan?.id, at });
  if (!facts || !planned || seen.plan !== plan?.id) return undefined;
  const { number, status } = facts.head;
  if (number > planned.revision) return `${rev(number)} is newer`;
  return (number !== planned.revision || status !== planned.status) && at !== seen.at ? `${rev(number)} is now ${status.toLowerCase()}` : undefined;
}
/** While nobody follows the release, nobody can say whether a plan is still about it. */
export const awayFor = (reach: Reach, facts: ReleaseFacts | undefined) => reach !== 'there' ? 'Not connected' : facts?.reading.state === 'stale' ? 'Cluster not responding' : undefined;
export const storageIn = ({ record }: ReleaseFacts) => record.storage === 'ConfigMaps' ? 'configmap' : 'secret';

/** A note as Helm can store it: one line without the characters that nobody sees. */
const noteOf = (text: string) => [...text.replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, NOTE_LIMIT).join('').trimEnd();
/** What a person types about the change. It goes with the start, so no plan is made for it. */
function useNote(kept: string) {
  const [{ from, text }, setText] = useState({ from: kept, text: noteOf(kept) });
  if (from !== kept) setText({ from: kept, text: noteOf(kept) });
  return { text, type: (next: string) => { setText({ from: kept, text: next }); }, line: noteOf(text) };
}
/** How long each wait may take, in seconds. */
export function limitIn({ minutes }: Params): number {
  const limit = Math.round(Number(minutes) * 60);
  return limit >= 60 && limit <= 3600 ? limit : usual.timeout;
}
/** What a person types as the limit. It counts at once, as a note does. `least` and `most` are in the unit of the text: a limit that is no whole number of minutes stands in seconds. */
function useLimit(kept: number) {
  const size = kept % 60 ? 1 : 60, given = String(kept / size), least = 60 / size, most = 3600 / size;
  const [{ from, text }, setText] = useState({ from: kept, text: given });
  if (from !== kept) setText({ from: kept, text: given });
  const right = text === given || (/^\d+$/.test(text) && Number(text) >= least && Number(text) <= most);
  return { text, type: (next: string) => { setText({ from: kept, text: next }); }, unit: size === 1 ? 's' as const : 'min' as const, least, most, /** Undefined while it is wrong. */ seconds: right ? Number(text) * size : undefined };
}
/** The choices of a person for a failure and for waiting, which stand in the address. Each operation has its own word for what follows a failure. */
export function optionsIn({ wait, minutes, fail, create, crds, history, hooks, note }: Params, operation: Operation): Options {
  const own = ({ rollback: 'removeCreated', upgrade: 'rollback', install: 'uninstall', uninstall: 'leave' } as const)[operation];
  return { wait: wait === 'hooks' ? wait : usual.wait, timeout: limitIn({ minutes }), onFailure: fail === own ? own : usual.onFailure,
    ...(operation === 'install' ? { createNamespace: create === '1', skipCrds: crds === 'skip' } : {}), ...(operation === 'uninstall' ? { keepHistory: history === 'keep', skipHooks: hooks === 'skip' } : noteOf(note ?? '') ? { note: noteOf(note!) } : {}) };
}
export const optionParams = ({ wait, timeout, onFailure, createNamespace, skipCrds, keepHistory, skipHooks, note }: Options): Params => ({ wait: wait === usual.wait ? undefined : wait, minutes: timeout === usual.timeout ? undefined : String(timeout / 60), fail: onFailure === usual.onFailure ? undefined : onFailure,
  create: createNamespace ? '1' : undefined, crds: skipCrds ? 'skip' : undefined, history: keepHistory ? 'keep' : undefined, hooks: skipHooks ? 'skip' : undefined, note: note?.trim() || undefined });

/** A yes is for the plan that a person had on screen. One that took its place and says something else waits until they looked at it. Only plans of one visit to the review and of one input are compared: what a person changed themselves is no news to them, unless there was some already, and what was planned before they came here was never shown. `about`: undefined while a step before the review is on screen. `input`: what the plan was asked with, but for the yeses. While there is none, as without a connection, nothing is forgotten. */
export function useNews<T>(plan: T | undefined, about: string | undefined, input: object | undefined, differ: (old: T, now: T) => readonly string[] | undefined): News<T> | undefined {
  // For what a run waits changes no object, so a plan that differs after such a choice differs by something else.
  const asked = useMemo(() => input && JSON.stringify({ ...input, wait: undefined }), [input]);
  const [held, setHeld] = useState<{ readonly about: string | undefined; readonly asked: string | undefined; readonly plan?: T | undefined; /** The last one that a person looked at. */ readonly seen?: T | undefined; readonly from?: T | undefined; readonly said?: readonly string[] | undefined }>({ about, asked });
  // A choice does not answer news that nobody looked at.
  const isOpen = held.from !== undefined && held.seen === held.from;
  let next = held.about !== about ? { about, asked } : asked === undefined || held.asked === asked ? held : isOpen ? { ...held, asked } : { about, asked };
  if (about !== undefined && asked !== undefined && plan !== undefined && plan !== next.plan) {
    const from = next.seen, said = from && differ(from, plan);
    next = from && said?.length ? { about, asked, plan, seen: from, from, said } : { about, asked, plan, seen: plan };
  }
  if (next !== held) setHeld(next);
  const { from, said, seen } = next;
  return useMemo(() => from && said ? { from, said, open: seen === from, look: () => { setHeld(last => ({ ...last, seen: last.plan })); } } : undefined, [from, said, seen]);
}
/** A plan that expired, or whose release changed, is made again by itself. The page then says what is different, and every yes is asked for once more. */
export function useFresh({ plan, making, refused, renew }: Pick<Planning<ChangePlan | { readonly id: string; readonly expires: string }>, 'plan' | 'making' | 'refused' | 'renew'>, moved: string | undefined, now: string, holds: boolean) {
  const over = plan !== undefined && Date.parse(now) >= Date.parse(plan.expires);
  // A plan that is over when it comes says that a clock is wrong. Another one would be the same.
  const [first, setFirst] = useState({ plan: plan?.id, over });
  if (first.plan !== plan?.id) setFirst({ plan: plan?.id, over });
  const stale = plan !== undefined && !making && !refused && !holds && (moved !== undefined || (over && !first.over));
  // The same reason again says that the new plan did not see the change. Then a person decides.
  const reason = moved ?? plan?.id, asked = useRef<string>(undefined);
  useEffect(() => { if (stale && asked.current !== reason) { asked.current = reason; renew(); } }, [stale, reason, renew]);
}

type Reviewing<T> = {
  readonly plugin: string; readonly planning: Planning<T>; readonly subject: Subject | undefined; readonly facts: ReleaseFacts | undefined; readonly run: Run | undefined; readonly reach: Reach; readonly clock: string;
  readonly openRun: (plan?: string) => void;
  /** A run of this plan was started: what was typed for it is in it. */
  readonly taken?: (() => void) | undefined;
  /** What the plan is asked with. */
  readonly input: object | undefined;
  /** How long each wait may take. It goes with the start, so another limit makes no other plan. */
  readonly timeout: number;
  /** The note as the address has it. Absent for a change that takes none. */
  readonly noted?: string | undefined;
  /** What the review on screen is about. Undefined while a step before it is. */
  readonly about: string | undefined;
  /** Whether the page goes to its run in this state. Without it, as soon as the run is there. */
  readonly follows?: ((run: LiveRun) => boolean) | undefined;
};
/** A plan as it stands on its page: what was sent, what changed since, and what a person accepted. The person who approved it goes with it to its run, once. */
export function useReview<T extends ChangePlan>({ plugin, planning, subject, facts, run, reach, clock, openRun, taken, input, timeout, noted, about, follows }: Reviewing<T>) {
  const note = useNote(noted ?? ''), limit = useLimit(timeout);
  const { plan, execute } = planning, sent = useSent(plan?.id);
  const news = useNews(planning.making ? undefined : plan, about, input, movedBetween);
  const [begun, begin] = useState<string>();
  const asking = sent?.state === 'over' && (sent.outcome.status === 'denied' || (sent.outcome.status === 'ok' && begun === plan?.id)), now = useNow(clock, asking);
  const moved = useMoved(facts, plan, plan?.head);
  /** Plans again with these yeses alone. */
  const agree = (accept: readonly string[]) => { if (accept.length) planning.accept({ accept }); else planning.again(); };
  useFresh(planning, moved, now, sent !== undefined || isActive(run) || awayFor(reach, facts) !== undefined);
  // A yes that no check of this plan has any more is for something else.
  const given = plan?.options.accept?.filter(yes => plan.checks.some(({ accept }) => accept === yes)) ?? [];
  const own = run?.source === 'live' && run.plan === plan?.id ? run : undefined, mine = own !== undefined && sent !== undefined && (follows?.(own) ?? true), went = useRef(false);
  const open = useRef(openRun), took = useRef(taken);
  useEffect(() => { open.current = openRun; took.current = taken; });
  useEffect(() => { if (mine && !went.current) { went.current = true; took.current?.(); open.current(plan?.id); } }, [mine, plan?.id]);
  // The host takes a plan before the check at its start. When that check refuses it, only the run says so, and a page that stays says it in the place of the start.
  const refused = own?.state === 'refused' && follows?.(own) === false ? own : undefined;
  const told: Sent | undefined = refused && sent && !(sent.state === 'over' && sent.outcome.status === 'error')
    ? { state: 'over', at: refused.ended ?? now, outcome: { status: 'error', code: 'CONFLICT', message: refused.outcome?.text ?? 'The plan does not hold' } } : sent;
  // From the press until the page of the run stands, nothing new appears here. An answer without a run is told after a while.
  const failed = told?.state === 'over' && (told.outcome.status !== 'ok' || Date.parse(now) - Date.parse(told.at) > 10_000);
  const leaving = begun !== undefined && begun === plan?.id && told !== undefined && !failed && (!own || isActive(own) || mine);
  const standing: Standing<T> = { ...planning, sent: leaving ? { state: 'asked' } : told, run: refused || (leaving && own) ? undefined : run, moved, news, away: awayFor(reach, facts), now };
  return {
    standing,
    note: noted === undefined ? undefined : note,
    limit,
    openRun: () => { openRun(own && plan?.id); },
    start: () => { if (subject && plan && execute && limit.seconds !== undefined) { begin(plan.id); send(plugin, subject, plan.id, withStart(execute, { timeoutSeconds: limit.seconds, ...(noted !== undefined && note.line ? { note: note.line } : {}) })); } },
    lift: ({ accept }: Check) => { if (accept) agree([...new Set([...given, accept])]); },
    withdraw: ({ accept }: Check) => { agree(given.filter(yes => yes !== accept)); },
  };
}
const asStored = (hook: boolean) => (item: PlannedObject | PlannedHook): StoredObject => ({ id: item.id, ref: item.ref, hook, was: 'was' in item ? item.was : undefined });
const hidden = /<hidden(?: name)?>/g, LONGEST_TEXT = 16 * 1024;
/** The text of a new object or hook, out of the plan itself. */
export function newTextOf(plan: ChangePlan | undefined, { sheet, object, hook }: Params): { readonly asked: AskedText; readonly after: Asked<StoredText> } | undefined {
  if (!plan || sheet !== 'manifest') return undefined;
  const items: readonly (PlannedObject | PlannedHook)[] = (hook ? plan.hooks : plan.objects).filter(({ text }) => text !== undefined), found = items.find(({ id }) => id === object), stored = asStored(!!hook);
  if (!found?.text) return undefined;
  const { text } = found;
  return { asked: { objects: items.map(stored), chosen: stored(found), planned: true, after: plan.result }, after: known({ text, hidden: text.match(hidden)?.length ?? 0, cut: new Blob([text]).size >= LONGEST_TEXT }) };
}
/** The stored texts of an object or a hook that the parameters ask for: of a rollback both revisions, and of an upgrade the one that it starts from. */
export function textOf(plan: ChangePlan | undefined, { sheet, object, hook }: Params): AskedText | undefined {
  if (!plan || sheet !== 'manifest') return undefined;
  if (plan.operation === 'install') return { missing: 'Not in this plan' };
  if (plan.operation === 'upgrade') {
    const objects = hook ? plan.hooks.filter(({ ref, versus }) => ref.version && (versus === 'changed' || versus === 'same')).map(asStored(true)) : plan.objects.filter(({ action }) => action !== 'create').map(asStored(false)), chosen = objects.find(({ id }) => id === object);
    return chosen ? { objects, chosen, before: plan.from.revision } : { missing: `Not in ${rev(plan.from.revision)}` };
  }
  if (plan.operation === 'uninstall') {
    // After a failed upgrade an object can be of an older revision than the newest.
    const items: readonly (PlannedObject | PlannedHook)[] = hook ? plan.hooks : plan.objects, found = items.find(({ id }) => id === object), stored = asStored(!!hook);
    return found ? { objects: items.map(stored), chosen: stored(found), before: ('revision' in found ? found.revision : undefined) ?? plan.head.revision } : { missing: 'Not in this plan' };
  }
  const { head, target } = plan;
  if (hook) {
    const objects = plan.hooks.filter(({ ref }) => ref.version).map(asStored(true)), chosen = objects.find(({ id }) => id === object);
    return chosen ? { objects, chosen, after: target.revision } : { missing: 'Not in this plan' };
  }
  const objects = plan.objects.map(asStored(false)), found = plan.objects.find(({ id }) => id === object), chosen = objects.find(({ id }) => id === object);
  if (!found || !chosen) return { missing: 'Not in this plan' };
  const onlyOld = ['delete', 'keep', 'gone'].includes(found.action), before = found.action === 'create' ? undefined : head.revision;
  return { objects, chosen, before, after: onlyOld ? undefined : target.revision };
}
