import { callAction, jsonToValue, parseAppError, runAction, type ActionOutcome, type HostRecord, type TypeActionTarget, type Value } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { keptLogsOf, READ_LOGS, type Execute, type KeptLog, type Startable } from './operations';
import { DECLINED_FOR, type Refusal, type Sent, type Unsent } from './views/operations';

// How a page asks for a plan and how it starts what a plan says. A plan is a quiet read. What changes the cluster goes to the host, which asks the person in its own window.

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
type Turn = { readonly count: number; readonly accepted?: { readonly record: Subject; readonly input: Input; readonly more: Input } | undefined };
type Held<T> = { readonly asked: { readonly input: Input }; readonly value?: Startable<T>; readonly refused?: Refusal; readonly before?: T | undefined };
export type Planning<T> = {
  /** The last plan. It stays while another one is made, and `making` says so. */
  readonly plan?: T | undefined; readonly execute?: Execute | undefined; readonly making: boolean; readonly refused?: Refusal | undefined;
  /** The plan that stood here before this one, for the same input: a person had it made again, or the connection came back. */
  readonly before?: T | undefined;
  readonly again: () => void;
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
    const hold = (what: Pick<Held<T>, 'value' | 'refused'>) => { if (!signal.aborted) setHeld(last => ({ asked, ...what, before: last?.asked.input === asked.input ? last.value?.plan ?? last.before : undefined })); };
    callAction({ ...requestFor(plugin, asked.record, action, jsonToValue(accepted?.record === asked.record && accepted.input === asked.input ? { ...asked.input, ...accepted.more } : asked.input)), signal }).then(
      answer => { const value = read(answer); hold(value ? { value } : { refused: { code: 'UNVERIFIED', message: 'Answer not verified' } }); },
      (error: unknown) => { hold({ refused: refusalOf(error) }); });
    return () => { controller.abort(); };
  }, [plugin, action, asked, read]);
  const again = useCallback(() => { setTurn(({ count }) => ({ count: count + 1 })); }, []);
  const accept = useCallback((more: Input) => { if (record && input) setTurn(({ count }) => ({ count: count + 1, accepted: { record, input, more } })); }, [record, input]);
  const current = held?.asked === asked;
  return { plan: held?.value?.plan, execute: held?.value?.execute, making: !current, refused: current ? held?.refused : undefined, before: current ? held?.before : undefined, again, accept };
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
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function tell(about: string, state: Sent) {
  sent.set(about, state);
  for (const listener of listeners) listener();
}
/** The last question that a person declined, by what the host remembers of it: the action and its target, and not the plan. For a while it answers another press there by itself. */
const declined = new Map<string, Sent & { readonly state: 'over' }>();
const placeOf = (subject: Subject, action: string) => JSON.stringify([action, subject.route.connection, 'typeTarget' in subject ? subject.typeTarget : 'record' in subject ? subject.record.reference.address : undefined]);
/** What came of a call about this. One that was never sent, or was declined, takes the last answer of the person at the same place. */
export const useSent = (about: string | undefined, subject?: Subject, action?: string): Sent | undefined => useSyncExternalStore(subscribe, useCallback(() => {
  const own = about === undefined ? undefined : sent.get(about);
  if (about === undefined || !subject || !action || (own && (own.state === 'asked' || own.outcome.status !== 'denied'))) return own;
  const last = declined.get(placeOf(subject, action));
  return last && Date.now() - Date.parse(last.at) < DECLINED_FOR * 1000 ? last : own;
}, [about, subject, action]));

/** An Omniview that cannot let a page start a change that goes on refuses it as unsupported, and asks nobody.
 * The sentences of the host for a call that never began. Their codes stand for other failures too, so the code alone does not say that. A sentence that is not here is an ordinary error. */
const neverBegan: Readonly<Record<string, Unsent>> = {
  'UNAVAILABLE The confirmation window is unavailable.': 'window', 'RESOURCE_LIMIT Too many confirmations are waiting.': 'questions', 'RESOURCE_LIMIT Too many active actions.': 'calls',
};
function whatCame(outcome: ActionOutcome): Extract<Sent, { state: 'over' }>['outcome'] {
  if (outcome.status !== 'error') return { status: outcome.status };
  const { code, fields } = outcome, message = Object.values(fields ?? {})[0] ?? outcome.message;
  const reason = neverBegan[`${code} ${message}`] ?? (code === 'CONFLICT' && fields?.['/busy'] !== undefined ? 'runs' : code === 'UNSUPPORTED' ? 'host' : undefined);
  return reason ? { status: 'unsent', reason } : { status: 'error', code, message };
}
/** Has the host run an action, with the question that it asks. A change answers when the plugin took its plan, and goes on: `ok` says that it started, and the run alone how it ends. */
export function send(plugin: string, record: Subject, about: string, { action, input }: Execute): void {
  if (sent.get(about)?.state === 'asked') return;
  tell(about, { state: 'asked' });
  void runAction(requestFor(plugin, record, action, input)).then(outcome => {
    const over = { state: 'over', at: new Date().toISOString(), outcome: whatCame(outcome) } as const;
    if (over.outcome.status === 'denied') declined.set(placeOf(record, action), over);
    tell(about, over);
  });
}
