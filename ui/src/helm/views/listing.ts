import { healthOf, type ReleaseRow } from './facts';
import { attentionRank, concernOf, isPending, isStuck, LOADING, QUIET_MS } from './words';

export const chartOf = ({ chart, version }: ReleaseRow) => [chart, version].filter(Boolean).join(' ');

/** The health of a row for a filter and for a count. What is being read is not unknown. */
export const healthValue = ({ health }: Pick<ReleaseRow, 'health'>): string => health.state === 'unknown' && health.word === LOADING ? LOADING : healthOf(health).word;

export function countReleases(rows: readonly ReleaseRow[]) {
  const count = (test: (row: ReleaseRow) => boolean) => rows.filter(test).length;
  return { total: rows.length, running: count(isGoing), stuck: count(row => row.stuck === true), failed: count(row => row.status === 'Failed'), unreadable: count(row => row.status === 'Unreadable'), awaited: count(row => row.awaited === true), unread: count(row => row.unread !== undefined && !row.awaited && row.status !== 'Unreadable'),
    missing: count(row => healthOf(row.health).word === 'Missing'), degraded: count(row => healthOf(row.health).word === 'Degraded'), unobserved: count(row => healthValue(row) === 'Unknown') };
}

export const standing = (row: ReleaseRow) => ({ status: row.status, health: healthOf(row.health), stuck: row.stuck });
/** An operation or a rollout goes on, and nothing is wrong with it. */
export const isGoing = (row: ReleaseRow) => concernOf(standing(row)) === 'running';
export const GOING = 'Running';

/** When the operation of a row began. An uninstall leaves the time of the last deployment as it was, so a list does not know it. */
const beganAt = ({ status, updated }: ReleaseRow) => status === 'Uninstalling' ? undefined : updated;
/** The rows, each with whether its operation has stopped. Without one that has they are the same list. */
export function markStuck(rows: readonly ReleaseRow[], now: string): readonly ReleaseRow[] {
  const stuck = (row: ReleaseRow) => (row.over === true && isPending(row.status)) || isStuck({ status: row.status, health: row.health, traces: [beganAt(row)] }, now);
  return rows.some(stuck) ? rows.map(row => stuck(row) ? { ...row, stuck: true } : row) : rows;
}
/** The next moment at which a running operation counts as stopped, unless something is heard of it. */
export function nextStuck(rows: readonly ReleaseRow[], now: string): number | undefined {
  const due = rows.flatMap(row => { const at = isPending(row.status) ? beganAt(row) : undefined; return at ? [Date.parse(at) + QUIET_MS] : []; }).filter(at => at > Date.parse(now));
  return due.length ? Math.min(...due) : undefined;
}

/** A release that somebody should look at. One that nobody observed is not known to be one. */
export const needsLook = (row: ReleaseRow) => ['degraded', 'held', 'failed', 'doubt', 'stuck'].includes(concernOf(standing(row)));
export const NEEDS_LOOK = 'Needs attention', STUCK = 'Stuck';
/** What a filter by attention finds a row under. One that is stuck also needs a look, and an operation that needs a look is not always stuck. */
export const attentionValues = (row: ReleaseRow): readonly string[] => [needsLook(row) ? NEEDS_LOOK : isGoing(row) ? GOING : 'No known issue', ...(row.stuck ? [STUCK] : [])];

/** Attention first, then the newest. A row with no time is last among its own. */
export const byAttention = (a: ReleaseRow, b: ReleaseRow) => attentionRank(standing(a)) - attentionRank(standing(b)) || (b.updated ?? '').localeCompare(a.updated ?? '');

/** The parameters that hold the state of this list: keep them on the way to a release, so that Back finds the list as it was left. */
export const listParams = ['q', 'sort', 'attention', 'namespace', 'health', 'status', 'manager', 'chart', 'version', 'app'] as const;
