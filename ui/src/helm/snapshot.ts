import { absent, denied, unknown, type Reading, type ReleaseListFacts, type ReleaseRow, type Unanswered } from './views/facts';

// What a page says of a read of its connection.

/** What came back of the last read, and what is still held of the one before. */
export type Snapshot = {
  readonly rows: readonly ReleaseRow[]; readonly state: ReleaseListFacts['state'];
  /** Every release that was asked for is in `rows`. */
  readonly complete: boolean;
  /** The read ended, and not every namespace answered. */
  readonly partial: boolean;
  /** The reader follows the cluster, and the cluster stopped answering. What is held is the last that it said. */
  readonly silent: boolean;
};

/** Why there is no release to show. Only a whole answer without it says that there is none. */
export function missingOf({ state, complete }: Snapshot, needs: string): Unanswered {
  if (state.kind === 'denied') return denied(needs);
  if (state.kind === 'failed') return unknown(state.message.replace(/\.$/, ''));
  return complete ? absent : unknown('The answer was not complete');
}

/** Whether only a new login helps. */
export const isLoginGone = ({ state }: Pick<Snapshot, 'state'>) => state.kind === 'failed' && state.login === true;

/** Which namespaces the list answers for. `narrow` is the one that was read because all of them are refused. */
export function namespacesOf({ rows, partial }: Pick<Snapshot, 'rows' | 'partial'>, { chosen, narrow, needs }: { readonly chosen: readonly string[]; readonly narrow: string | undefined; readonly needs: string }): ReleaseListFacts['namespaces'] {
  const listed = narrow ? [narrow] : chosen.length ? chosen : undefined;
  const silent = chosen.filter(name => !rows.some(row => row.namespace === name));
  return { listed, limited: [], narrowed: narrow ? { to: narrow, needs } : undefined, gaps: partial ? { silent, needs: `list secrets in ${silent.join(', ')}` } : undefined };
}

type Moments = {
  /** The clock of the page, and when the host last read the whole. */
  readonly now: string; readonly at: string;
  /** Since when the last answer is old: it stays so until the next sound one. */
  readonly lost: string | undefined;
  /** The host follows the source. */
  readonly live: boolean;
  /** What the person would need for that, when only that is refused. */
  readonly needs: string | undefined;
};
/** Whether nobody vouches for what is held. */
export const isBroken = ({ state, silent }: Snapshot) => state.kind === 'failed' || silent;
/** Only an open watch is live. After a failure the last answer is old, also while the host reads again. */
export function readingOf(snapshot: Snapshot, { now, at, lost, live, needs }: Moments): Reading {
  if (isBroken(snapshot) || lost) return { state: 'stale', since: lost ?? at, trying: snapshot.silent || snapshot.state.kind !== 'failed' };
  return live ? { state: 'live', at: now } : { state: 'read', at, needs };
}
/** The list says when it was read only after there was an answer. */
export const listReading = ({ state, rows }: Snapshot, reading: Reading) => state.kind === 'ready' || (state.kind === 'failed' && rows.length > 0) ? reading : undefined;
