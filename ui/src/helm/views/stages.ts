import { valueOf, type HookMember, type Operation, type ReleaseFacts, type Revision } from './facts';
import { hookStatusIn } from './standing';
import { age, type HookStatus } from './words';

// What the hooks of the newest revision did, stage by stage. The plugin says what is proven of each, out of the record as Helm wrote it. Here it only gets its order and its words.

const PLACES = ['install', 'upgrade', 'rollback', 'delete'] as const;
const TEST = 'test';
const ORDER = [...PLACES.flatMap(work => [`pre-${work}`, `post-${work}`]), TEST];

/** `unknown`: the record allows more than one answer. `waited`: Helm stopped waiting for it. `not passed`: a test that failed or took too long. */
export type Mark = 'passed' | 'failed' | 'waited' | 'not passed' | 'running' | 'not run' | 'unknown';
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
  /** How many of them ran, each counted once. */
  readonly ran: number;
  /** What Helm sent to the cluster, and nothing of what became of it. `applied`: all of a chart, which nobody can tell what was there before of. `unknown`: the record does not say how many. Undefined: the operation sends none. */
  readonly objects?: 'applied' | 'changed' | 'not applied' | 'unknown' | undefined;
  /** The operation came to a good end, so the cluster got the revision as it is stored. */
  readonly finished: boolean;
};

const results: Record<HookStatus, Mark> = { Succeeded: 'passed', Failed: 'failed', 'Wait ended': 'waited', 'Did not pass': 'not passed', Running: 'running', 'Not run': 'not run', Unknown: 'unknown' };

/** What an operation sent to the cluster. The card of a revision and its line in the history both take this. Where a hook after the objects failed, those that were new can be deleted again: a client can be asked to, and no record says so. */
export function sentOf({ operation, stoppedAt, finished }: Operation, change: Revision['change']): Stages['objects'] {
  if (operation === 'delete') return undefined;
  if (stoppedAt === 'before') return 'not applied';
  if (!finished && stoppedAt !== 'after') return 'unknown';
  if (operation === 'install' || change.state === 'absent') return 'applied';
  if (!operation) return 'unknown';
  const objects = valueOf(change)?.objects, moved = objects && valueOf(objects);
  return moved && (finished || moved.added === 0) ? 'changed' : 'unknown';
}

export function stagesOf(facts: Pick<ReleaseFacts, 'members' | 'head' | 'record' | 'pending'>): Stages {
  const { members, record: { operation, finished = false } } = facts;
  const found = members.filter((item): item is HookMember => item.relation === 'hook');
  const before = operation && `pre-${operation}`, after = operation && `post-${operation}`;
  const mark = (hook: HookMember, stage: string): Mark | undefined => {
    const { events, stages } = hook.hook;
    if (!events.includes(stage)) return undefined;
    switch (stages?.[stage]) {
      case 'passed': return 'passed';
      case 'notRun': return 'not run';
      case 'last': return results[hookStatusIn(facts, hook)];
      default: return 'unknown';
    }
  };
  const reach = [before, after, TEST].filter(stage => stage !== undefined);
  const first = ({ hook: { events } }: HookMember) => reach.find(stage => events.includes(stage)) ?? ORDER.find(stage => events.includes(stage)) ?? events[0] ?? '';
  const seen = [...new Set(found.flatMap(({ hook }) => hook.events))], all = [...ORDER.filter(stage => seen.includes(stage)), ...seen.filter(stage => !ORDER.includes(stage))];
  const order = new Map([...reach, ...all].map((stage, _, list) => [stage, list.indexOf(stage)] as const));
  const hooks = [...found].sort((a, b) => (order.get(first(a)) ?? 0) - (order.get(first(b)) ?? 0) || a.hook.weight - b.hook.weight);
  return { hooks, all, before, after, mark, first, ran: found.filter(({ hook }) => hook.own).length, objects: sentOf(facts.record, facts.head.change), finished };
}

/** How long a run took: `< 1 s`, `5 min`. */
export const took = (from: string, to: string) => Date.parse(to) - Date.parse(from) < 1000 ? '<\u00a01\u00a0s' : age(from, to);
