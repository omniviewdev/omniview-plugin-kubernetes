import type { StopRunResultV1, StopRunTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { callAction, jsonToValue, parseAppError, runAction, type ActionOutcome, type HostRecord, type TypeActionTarget, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { lacksPermission } from './host';
import { keptLogsOf, READ_LOGS, type Execute, type KeptLog, type Startable } from './operations';
import { DECLINED_FOR, type Refusal, type Sent, type Unsent } from './views/operations';

// How a page asks for a plan and how it starts what a plan says. A plan is a quiet read. What changes the cluster goes to the host, which records it.

/** The sentence that the plugin wrote for the input, or else the host's for the class of the failure. */
export function refusalOf(error: unknown): Refusal {
  const { code, type, detail, fields } = parseAppError(error);
  const [field, message] = Object.entries(fields ?? {})[0] ?? [];
  return { code: code ?? type, message: message ?? detail, field };
}
/** What an action is about: a release that is there, a type (for an install that in one namespace, for charts that of all sources), or the plugin itself, which needs no connection. */
export type Subject = HostRecord | { readonly route: HostRecord['route']; readonly typeTarget: TypeActionTarget } | typeof OF_PLUGIN;
/** For what is about this machine alone. The host looks such an action up in the plugin's own list, and its question names the plugin and no cluster. */
export const OF_PLUGIN = { route: { connection: '' } } as const;
export const requestFor = (plugin: string, subject: Subject, action: string, input: Value): Parameters<typeof callAction>[0] => ({
  pluginID: plugin,
  request: 'typeTarget' in subject ? { route: subject.route, action, input, typeTarget: subject.typeTarget } : 'record' in subject ? { route: subject.route, action, input, reference: subject.record.reference } : { route: subject.route, action, input },
});

type Input = Readonly<Record<string, number | string | boolean | readonly string[]>>;
/** One wish of a person for another plan. `accepted` holds for that one plan: another input, another record or another wish drops it. */
type Turn = { readonly count: number; /** The page asked, and no person. */ readonly alone?: boolean; readonly accepted?: { readonly record: Subject; readonly input: Input; readonly more: Input } | undefined };
type Held<T> = { readonly asked: { readonly input: Input; readonly turn: Turn }; readonly value?: Startable<T>; readonly refused?: Refusal; readonly before?: T | undefined };
export type Planning<T> = {
  /** The last plan. It stays while another one is made, and `making` says so. */
  readonly plan?: T | undefined; readonly execute?: Execute | undefined; readonly making: boolean; readonly refused?: Refusal | undefined;
  /** The plan that stood here before this one, for the same input: a person had it made again, or the connection came back. Of plans that were made one after another without a person, the one before all of them. */
  readonly before?: T | undefined;
  readonly again: () => void;
  /** The same without a person, who may not have seen the plan before. */
  readonly renew: () => void;
  /** Makes one more plan, with what a person accepted for it alone. */
  readonly accept: (more: Input) => void;
};
/** The plan for one input. Another input, or `again`, makes another plan. */
export function usePlan<T>(plugin: string, record: Subject | undefined, action: string, input: Input | undefined, read: (answer: Value) => Startable<T> | undefined): Planning<T> {
  const [turn, setTurn] = useState<Turn>({ count: 0 });
  const [held, setHeld] = useState<Held<T>>();
  const asked = useMemo(() => record && input ? { record, input, turn } : undefined, [record, input, turn]);
  useEffect(() => {
    if (!asked) return;
    const controller = new AbortController(), { signal } = controller, { turn: { accepted } } = asked;
    const beforeOf = (last: Held<T>) => asked.turn.alone && last.asked.turn.alone && last.before ? last.before : last.value?.plan ?? last.before;
    const hold = (what: Pick<Held<T>, 'value' | 'refused'>) => { if (!signal.aborted) setHeld(last => ({ asked, ...what, before: last?.asked.input === asked.input ? beforeOf(last) : undefined })); };
    callAction({ ...requestFor(plugin, asked.record, action, jsonToValue(accepted?.record === asked.record && accepted.input === asked.input ? { ...asked.input, ...accepted.more } : asked.input)), signal }).then(
      answer => { const value = read(answer); hold(value ? { value } : { refused: { code: 'UNVERIFIED', message: 'Answer not verified' } }); },
      (error: unknown) => { hold({ refused: refusalOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, action, asked, read]);
  const again = useCallback(() => { setTurn(({ count }) => ({ count: count + 1 })); }, []);
  const renew = useCallback(() => { setTurn(({ count }) => ({ count: count + 1, alone: true })); }, []);
  const accept = useCallback((more: Input) => { if (record && input) setTurn(({ count }) => ({ count: count + 1, accepted: { record, input, more } })); }, [record, input]);
  const current = held?.asked === asked;
  return { plan: held?.value?.plan, execute: held?.value?.execute, making: !current, refused: current ? held?.refused : undefined, before: current ? held?.before : undefined, again, renew, accept };
}

/** What the plugin kept of the logs of a run. A page asks when a Pod is gone, holds the answer while it shows it, and hands it to nobody. */
export function useKeptLogs(plugin: string, record: Subject | undefined, run: string): readonly KeptLog[] | undefined {
  const [kept, keep] = useState<readonly KeptLog[]>(), asked = useRef(record);
  useEffect(() => {
    if (!asked.current) return;
    const controller = new AbortController(), { signal } = controller;
    // Without an answer the Pod is only gone, as it is where nothing was kept.
    callAction({ ...requestFor(plugin, asked.current, READ_LOGS, jsonToValue({ run })), signal }).then(answer => { if (!signal.aborted) keep(keptLogsOf(answer)); }, () => { if (!signal.aborted) keep([]); });
    return () => { controller.abort(); };
  }, [plugin, run]);
  return kept;
}

// What was sent, by what it is about. It outlives the page: a person can leave while the question is open, and the call goes on.
const sent = new Map<string, Sent>();
/** How many that are over stay. One that waits for its answer always does, so that nothing is sent twice. */
const MOST_OVER = 50;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function tell(about: string, state: Sent) {
  sent.delete(about);
  sent.set(about, state);
  for (const [oldest] of [...sent].filter(([, { state: at }]) => at === 'over').slice(0, -MOST_OVER)) sent.delete(oldest);
  for (const listener of listeners) listener();
}
function forget(about: string) {
  sent.delete(about);
  for (const listener of listeners) listener();
}
/** What came of a call about this. */
export const useSent = (about: string | undefined): Sent | undefined => useSyncExternalStore(subscribe, useCallback(() => about === undefined ? undefined : sent.get(about), [about]));

/** An Omniview that cannot let a page start a change that goes on refuses it as unsupported, and asks nobody.
 * The sentences of the host for a call that never began. Their codes stand for other failures too, so the code alone does not say that. A sentence that is not here is an ordinary error. */
const neverBegan: Readonly<Record<string, Unsent>> = {
  'UNAVAILABLE The confirmation window is unavailable.': 'window', 'RESOURCE_LIMIT Too many confirmations are waiting.': 'questions', 'RESOURCE_LIMIT Too many active actions.': 'calls',
};
/** What the host says by the code alone: nothing was sent. */
const neverSent: Readonly<Record<string, Unsent>> = { CONFIRMATION_UNAVAILABLE: 'window', ENDING: 'ending', UNSUPPORTED: 'host' };
/** The host names a run by what it was started on, and one that was started on a type by its record alone. */
const stopOf = (subject: Subject, activityId: string): StopRunTargetV1 | undefined => 'typeTarget' in subject ? { typeTarget: subject.typeTarget, activityId } : 'record' in subject ? { reference: subject.record.reference, activityId } : undefined;
function whatCame(outcome: ActionOutcome, subject: Subject): Extract<Sent, { state: 'over' }>['outcome'] {
  // A refusal by a rule is no answer of a person. A host that is older does not tell the two apart.
  if (lacksPermission(outcome)) return { status: 'unsent', reason: 'forbidden' };
  // A no holds back the same request, and three of them the action. The host says how long where it asked nobody.
  if (outcome.status === 'denied') return { status: 'denied', wait: outcome.retryAfterSeconds ?? DECLINED_FOR };
  if (outcome.status === 'ok') return { status: 'ok', run: outcome.activityId === undefined ? undefined : stopOf(subject, outcome.activityId) };
  if (outcome.status !== 'error') return { status: outcome.status };
  const { code, fields } = outcome, message = Object.values(fields ?? {})[0] ?? outcome.message;
  const reason = neverBegan[`${code} ${message}`] ?? (code === 'CONFLICT' && fields?.['/busy'] !== undefined ? 'runs' : neverSent[code]);
  return reason ? { status: 'unsent', reason } : { status: 'error', code, message };
}
/** Has the host run an action, on the press of a button that is the yes: the one of a review, or of a small dialog of ours. The host asks nothing more, but where its own rules need it, and a no there is `denied`. A change answers when the plugin took its plan, and goes on: `ok` says that it started, and the run alone how it ends. */
export function send(plugin: string, record: Subject, about: string, { action, input }: Execute): void {
  if (sent.get(about)?.state === 'asked') return;
  tell(about, { state: 'asked' });
  const call = { ...requestFor(plugin, record, action, input), reviewed: true };
  void runAction(call).then(outcome => {
    tell(about, { state: 'over', at: new Date().toISOString(), outcome: whatCame(outcome, record) });
  });
}
/** Has the host stop a run. It asks the person itself, and reaches the plugin also while the cluster is away. Where it does not find the run, or no longer follows it, `none` is called: the run can go on all the same. */
export function stopInHost(about: string, ask: () => Promise<StopRunResultV1>, none: () => void): void {
  if (sent.get(about)?.state === 'asked') return;
  tell(about, { state: 'asked', byHost: true });
  void ask().then(stands => {
    const lost = stands === 'none' || stands === 'ended';
    if (stands === 'cancelled' || lost) forget(about); else tell(about, { state: 'over', at: new Date().toISOString(), outcome: { status: 'stop', stands } });
    if (lost) none();
  });
}
