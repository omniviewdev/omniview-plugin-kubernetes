import { healthOf, type ReleaseRow } from './facts';
import { attentionRank, concernOf, isPending } from './words';

export const chartOf = ({ chart, version }: ReleaseRow) => [chart, version].filter(Boolean).join(' ');

export function countReleases(rows: readonly ReleaseRow[]) {
  const count = (test: (row: ReleaseRow) => boolean) => rows.filter(test).length;
  return { total: rows.length, pending: count(row => isPending(row.status)), failed: count(row => row.status === 'Failed'), unreadable: count(row => row.status === 'Unreadable'), awaited: count(row => row.awaited === true), unread: count(row => row.unread !== undefined && !row.awaited && row.status !== 'Unreadable'),
    missing: count(row => healthOf(row.health).word === 'Missing'), degraded: count(row => healthOf(row.health).word === 'Degraded'), unobserved: count(row => healthOf(row.health).word === 'Unknown') };
}

export const standing = (row: ReleaseRow) => ({ status: row.status, health: healthOf(row.health) });

/** A release that somebody should look at. One that nobody observed is not known to be one. */
export const needsLook = (row: ReleaseRow) => ['degraded', 'failed', 'doubt', 'pending'].includes(concernOf(standing(row)));
export const NEEDS_LOOK = 'Needs attention';

/** Attention first, then the newest. A row with no time is last among its own. */
export const byAttention = (a: ReleaseRow, b: ReleaseRow) => attentionRank(standing(a)) - attentionRank(standing(b)) || (b.updated ?? '').localeCompare(a.updated ?? '');

/** The parameters that hold the state of this list: keep them on the way to a release, so that Back finds the list as it was left. */
export const listParams = ['q', 'sort', 'attention', 'namespace', 'health', 'status', 'manager', 'chart', 'version', 'app'] as const;
