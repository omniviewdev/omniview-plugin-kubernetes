import type { HookMember, ReleaseFacts } from './facts';
import { hookStatusIn } from './standing';
import { age, isPending } from './words';

// What the hooks of the newest revision did, stage by stage. Helm keeps one run of each hook: its last. What it did at an earlier stage is told only where the record allows no other reading.

const PLACES = ['install', 'upgrade', 'rollback', 'delete'] as const;
type Work = typeof PLACES[number];
const TEST = 'test';
const ORDER = [...PLACES.flatMap(work => [`pre-${work}`, `post-${work}`]), TEST];

/** `unknown`: the record allows more than one answer. */
export type Mark = 'passed' | 'failed' | 'running' | 'not run' | 'unknown';
export type Stages = {
  /** The hooks by their first stage in this operation, and by weight in it. */
  readonly hooks: readonly HookMember[];
  /** Every stage that a hook names, in the order of Helm. */
  readonly all: readonly string[];
  /** The stages of the operation that made the revision. */
  readonly before?: string | undefined; readonly after?: string | undefined;
  /** What a hook did at a stage. Undefined: it is not of that stage. */
  readonly mark: (hook: HookMember, stage: string) => Mark | undefined;
  /** The first stage of a hook that this revision could come to. */
  readonly first: (hook: HookMember) => string;
  /** How many of them ran, each counted once. Undefined: nobody knows when the operation began. */
  readonly ran?: number | undefined;
  /** The operation ended before its objects were written, or did not come to them yet. */
  readonly unwritten: boolean;
};

const works: Partial<Record<string, Work>> = { 'Pending install': 'install', 'Pending upgrade': 'upgrade', 'Pending rollback': 'rollback', Uninstalling: 'delete', Uninstalled: 'delete' };
/** Which operation made the newest revision: by its state, by Helm's message, or by the only one that the hooks which ran have in common. */
function workOf({ head }: Pick<ReleaseFacts, 'head'>, ran: readonly HookMember[]): Work | undefined {
  const note = head.note ?? '';
  const said = works[head.status] ?? (head.number === 1 || /^(?:Initial install|Install complete|Release ".*" failed)/.test(note) ? 'install' : /^(?:Preparing upgrade|Upgrade )/.test(note) ? 'upgrade' : note.startsWith('Rollback ') ? 'rollback' : undefined);
  if (said) return said;
  const own = ran.filter(({ hook }) => !hook.events.includes(TEST)), able = PLACES.filter(work => own.every(({ hook }) => hook.events.some(event => event.endsWith(`-${work}`))));
  return own.length && able.length === 1 ? able[0] : undefined;
}

const results: Partial<Record<string, Mark>> = { Succeeded: 'passed', Failed: 'failed', Running: 'running', 'Not run': 'not run', 'No record': 'not run' };

export function stagesOf(facts: Pick<ReleaseFacts, 'members' | 'head' | 'record' | 'pending'>): Stages {
  const { members, head, record } = facts;
  const found = members.filter((item): item is HookMember => item.relation === 'hook');
  const began = head.status === 'Uninstalling' || head.status === 'Uninstalled' ? record.deleted : head.at;
  // A rollback copies the hooks of the older revision with the runs that they had then.
  const isOwn = ({ hook: { from } }: HookMember) => from !== undefined && began !== undefined && Date.parse(from) >= Date.parse(began);
  const own = new Set(found.filter(isOwn)), work = workOf({ head }, [...own]);
  const before = work && `pre-${work}`, after = work && `post-${work}`, note = head.note ?? '';
  const names = (hook: HookMember, stage: string | undefined) => stage !== undefined && hook.hook.events.includes(stage);
  const one = (stage: string | undefined, other: string | undefined, ran: boolean) => [...found].some(hook => names(hook, stage) && !names(hook, other) && !names(hook, TEST) && own.has(hook) === ran);
  const failedAt = (stage: string | undefined) => stage !== undefined && (note.includes(`${stage} hooks failed`) || note.includes(`failed ${stage}`));
  // How far the operation came. Helm goes on only after every hook of a stage has passed.
  const came = head.status === 'Deployed' || head.status === 'Uninstalled' ? 'end' : failedAt(before) ? 'before' : failedAt(after) || one(after, before, true) ? 'after' : own.size > 0 && one(before, after, false) ? 'before' : undefined;
  const mark = (hook: HookMember, stage: string): Mark | undefined => {
    const { events, from } = hook.hook, result = results[hookStatusIn(facts, hook)] ?? 'unknown';
    if (!events.includes(stage)) return undefined;
    if (from && (!began || (!work && own.has(hook) && stage !== TEST))) return 'unknown';
    if (!own.has(hook) || (stage !== before && stage !== after && stage !== TEST)) return 'not run';
    // The one run that is kept is of the operation or of a test after it.
    if (events.includes(TEST) && (names(hook, before) || names(hook, after))) return 'unknown';
    if (stage === TEST || !names(hook, before) || !names(hook, after)) return result;
    if (stage === before) return came === 'end' || came === 'after' ? 'passed' : came === 'before' || result === 'passed' ? result : 'unknown';
    return came === 'end' || (came === 'after' && result !== 'passed') ? result : came === 'before' ? 'not run' : 'unknown';
  };
  const reach = [before, after, TEST].filter(stage => stage !== undefined);
  const first = ({ hook: { events } }: HookMember) => reach.find(stage => events.includes(stage)) ?? ORDER.find(stage => events.includes(stage)) ?? events[0] ?? '';
  const seen = [...new Set(found.flatMap(({ hook }) => hook.events))], all = [...ORDER.filter(stage => seen.includes(stage)), ...seen.filter(stage => !ORDER.includes(stage))];
  const order = new Map([...reach, ...all].map((stage, _, list) => [stage, list.indexOf(stage)] as const));
  const hooks = [...found].sort((a, b) => (order.get(first(a)) ?? 0) - (order.get(first(b)) ?? 0) || a.hook.weight - b.hook.weight);
  return { hooks, all, before, after, mark, first, ran: began === undefined ? undefined : own.size, unwritten: came === 'before' && (head.status === 'Failed' || isPending(head.status)) };
}

/** How long a run took: `< 1 s`, `5 min`. */
export const took = (from: string, to: string) => Date.parse(to) - Date.parse(from) < 1000 ? '<\u00a01\u00a0s' : age(from, to);
