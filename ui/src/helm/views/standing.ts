import { valueOf, type HookMember, type ReleaseAct, type ReleaseFacts, type Revision } from './facts';
import { clock, helmFace, isHookTrouble, isPending, QUIET_MS, rev, runningWord, staleSince, standingFace, type HookStatus } from './words';

export const chartLine = ({ chart, version }: Revision) => [chart, version].filter(Boolean).join(' ') || undefined;

/** The live state is the last that was read, although the record is of now. */
export const isStateOld = ({ health, reading, observedAt }: ReleaseFacts) => health.state === 'stale' && reading.state !== 'stale' && observedAt !== undefined;

export const isStale = ({ reading, now }: ReleaseFacts) => reading.state === 'stale' ? staleSince(reading.since, now) : undefined;

/** An operation goes on now, begun by this app or by any other client. */
export const isRunning = ({ pending }: Pick<ReleaseFacts, 'pending'>) => pending !== undefined && !pending.stuck;
export const sinceOf = ({ pending }: Pick<ReleaseFacts, 'pending'>) => pending?.since;
/** Pods are being replaced or started, and nothing is wrong with them. */
export const isRolling = ({ health }: Pick<ReleaseFacts, 'health'>) => { const value = health.state === 'known' ? valueOf(health) : undefined; return value?.word === 'Progressing' && !value.problem; };
/** From when a recovery is possible. A client that is at work leaves traces, so it is said once nothing was heard for a minute, and at once when it is known that the run was `cut`. */
export function recoveryAt({ pending, health }: Partial<Pick<ReleaseFacts, 'pending' | 'health'>>, now: string, cut = false): string | undefined {
  // While Pods move without a problem, none is offered then either.
  if (!pending?.quietAt || pending.stuck || pending.run || (!cut && health && isRolling({ health }))) return undefined;
  const left = Date.parse(pending.quietAt) - Date.parse(now);
  return left > 0 && (cut || left <= QUIET_MS - 60_000) ? `Recovery from ${clock(pending.quietAt)}` : undefined;
}
/** Helm's status of the newest revision. */
export const headFace = ({ head, pending }: Pick<ReleaseFacts, 'head' | 'pending'>) => !pending || (pending.alone && !pending.stuck) ? helmFace(head.status) : standingFace(head.status, pending.stuck);
/** Why nothing else can start now: `Upgrade running`. */
export const busyWord = (facts: Pick<ReleaseFacts, 'head' | 'pending'>) => !isRunning(facts) ? undefined : facts.pending?.alone ? 'No result yet' : runningWord(facts.head.status);

/** An operation that stopped without a result and an object that cannot be read both stop a rollback and an upgrade alike. `text` fits in one line. */
export function blockedBy({ pending, head, members }: ReleaseFacts) {
  const unread = members.find(item => item.relation === 'manifest' && item.live.state === 'denied');
  const needs = unread?.live.state === 'denied' ? unread.live.needs : undefined;
  // One thing at a time: what is refused matters once the operation has its result.
  if (pending) return pending.stuck ? { needs: undefined, text: `Blocked: ${rev(head.number)} has no result` } : undefined;
  return needs ? { needs, text: `Blocked: needs ${needs}` } : undefined;
}

/** How a hook of the newest revision stands. Helm writes that one runs when it begins, so without the client that began it nobody knows whether it still does. */
export const hookStatusIn = ({ pending }: Pick<ReleaseFacts, 'pending'>, { hook: { status } }: HookMember): HookStatus => status === 'Running' && (pending?.alone || pending?.stuck) ? 'Unknown' : status;

export const isUnfinished = ({ pending }: ReleaseFacts) => pending?.stuck === true;

/** Why no upgrade of this release can be planned at all, in a few words. What an upgrade is held up by for a time stands in its plan. */
export const cannotUpgrade = ({ status, unread }: Pick<Revision, 'status' | 'unread'>) => status === 'Uninstalled' ? 'Release is uninstalled'
  : status === 'Unreadable' || (unread !== undefined && status !== 'Not read') ? 'Release record cannot be read' : undefined;
/** The same, and why not now. */
export const noUpgradeNow = (row: Pick<Revision, 'status' | 'unread'> & { readonly stuck?: boolean | undefined }) => cannotUpgrade(row) ?? (isPending(row.status) ? row.stuck ? `${row.status} has no result` : runningWord(row.status) : undefined);

/** What a write needs. A view without writes has nothing to block. */
export const canWrite = ({ rollback, upgrade }: ReleaseAct) => rollback !== undefined || upgrade !== undefined;

/** A hook of the newest revision that failed, or that Helm did not wait for to the end, where a page tells of one alone. */
export const failedHookIn = (facts: ReleaseFacts) => facts.members.find((item): item is HookMember => item.relation === 'hook' && isHookTrouble(item.hook.status));
