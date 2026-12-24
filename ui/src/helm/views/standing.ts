import type { ReleaseAct, ReleaseFacts, Revision } from './facts';
import { isPending, rev, staleSince } from './words';

export const chartLine = ({ chart, version }: Revision) => [chart, version].filter(Boolean).join(' ') || undefined;

/** The live state is the last that was read, although the record is of now. */
export const isStateOld = ({ health, reading, observedAt }: ReleaseFacts) => health.state === 'stale' && reading.state !== 'stale' && observedAt !== undefined;

export const isStale = ({ reading, now }: ReleaseFacts) => reading.state === 'stale' ? staleSince(reading.since, now) : undefined;

/** An operation without a result and an object that cannot be read both stop a rollback and an upgrade alike. `text` fits in one line. */
export function blockedBy({ pending, head, members }: ReleaseFacts) {
  const unread = members.find(item => item.relation === 'manifest' && item.live.state === 'denied');
  const needs = unread?.live.state === 'denied' ? unread.live.needs : undefined;
  if (!pending && !needs) return undefined;
  const run = pending?.run;
  // One thing at a time: what is refused matters once the operation has its result.
  return { needs: pending ? undefined : needs, run, text: pending ? run ? `Blocked by ${run.label}` : `Blocked: ${rev(head.number)} has no result` : `Blocked: needs ${needs}` };
}

export const isUnfinished = ({ head }: ReleaseFacts) => isPending(head.status);

/** What a write needs. A view without writes has nothing to block. */
export const canWrite = ({ rollback, upgrade }: ReleaseAct) => rollback !== undefined || upgrade !== undefined;
