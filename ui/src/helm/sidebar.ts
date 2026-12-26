import type { ShellCount, SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useBinding, visualSource, type DataState } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useHeld, useHolding } from './held';
import { MAX_NAMESPACE_READS, namespacesOf, type NamespaceScope } from './host';
import { listOf, namesOf, projection, releasesOf, releaseTarget, RELEASES_PAGE, RELEASE_VISUAL, type ReleaseBinding } from './releases';
import { useAllowed } from './source';
import { conditionOf } from './views/conditions';
import { healthFaceOf, healthOf, type ReleaseName, type ReleaseRow } from './views/facts';
import { byAttention, GOING, isGoing, markStuck, needsLook, NEEDS_LOOK, nextStuck, standing } from './views/listing';
import { concernOf, isPending, standingFace } from './views/words';

/** The id of the group, by which the host says that it is open. */
export const HELM_GROUP = 'helm';
const ATTENTION = 'helm-attention', RUNNING = 'helm-going', SHOWN = 5;

/** How many releases there are, which of them need a look, and of how many nobody knows how their workloads do. */
export type Told = { readonly count: ShellCount | null; readonly wanting: readonly ReleaseRow[]; /** Where an operation or a rollout goes on as it should. */ readonly going: readonly ReleaseRow[]; readonly unread: number | 'all'; /** Why nobody can say. Absent while the answer is on its way. */ readonly why?: 'no-access' | 'failed' | undefined };
const nothing: Told = { count: null, wanting: [], going: [], unread: 0 };

/** The worst that is known of a release, in the words of the list. */
function faceOf(row: ReleaseRow) {
  const concern = concernOf(standing(row));
  if (concern === 'degraded' || concern === 'held' || (concern === 'running' && !isPending(row.status))) return healthFaceOf(row.health);
  const face = standingFace(row.status, row.stuck === true);
  return face.role === 'stopped' ? { ...face, role: 'attention' as const } : face;
}

/** The first of them, and the one whose page is open wherever it stands in the order. */
function shownOf(wanting: readonly ReleaseRow[], open: ReleaseName | undefined) {
  const at = open ? wanting.findIndex(({ name, namespace }) => name === open.name && namespace === open.namespace) : -1;
  return at < SHOWN ? wanting.slice(0, SHOWN) : [...wanting.slice(0, SHOWN - 1), wanting[at]];
}

/** The keys of the releases that look like something of their own. An entry has room for one key, and that of a release without a look is empty. */
export type Looks = ReadonlySet<string>;
const plain: Looks = new Set();
export function useLooks({ wanting, going }: Told): Looks {
  const keys = useMemo(() => [...wanting, ...going].flatMap(({ visual }) => visual ?? []), [wanting, going]);
  const subscribe = useCallback((listener: () => void) => { const stops = keys.map(key => visualSource.subscribe(key, listener)); return () => { for (const stop of stops) stop(); }; }, [keys]);
  const seen = useSyncExternalStore(subscribe, () => keys.filter(key => visualSource.get(key)).join('\n'));
  return useMemo(() => seen ? new Set(seen.split('\n')) : plain, [seen]);
}

/** The releases with one word for their attention, as a group that is there only while it holds one. */
function listed(id: string, label: string, icon: 'triangle-alert' | 'activity', rows: readonly ReleaseRow[], open: ReleaseName | undefined, looks: Looks): readonly SidebarNodeV1[] {
  if (!rows.length) return [];
  return [{ id, label, icon, count: rows.length, expanded: true, children: [
    ...shownOf(rows, open).map((row): SidebarNodeV1 => {
      const { role, label: word } = faceOf(row);
      return { id: `${id}:${row.namespace}/${row.name}`, label: row.name, icon: 'package', visual: row.visual && looks.has(row.visual) ? row.visual : RELEASE_VISUAL, ...releaseTarget(row), status: { role, label: word } };
    }),
    ...(rows.length > SHOWN ? [{ id: `${id}:all`, label: `Show all ${rows.length}`, icon: 'list-filter', page: RELEASES_PAGE, params: { attention: conditionOf(label) ?? '' } } satisfies SidebarNodeV1] : []),
  ] }];
}

/** What Helm has in the cluster that is open. `null` holds the slot of a count that nobody has yet. `open` is the release whose page is on screen. */
export const clusterEntries = ({ count, wanting, going }: Told = nothing, open?: ReleaseName, looks: Looks = plain): readonly SidebarNodeV1[] => [
  { id: RELEASES_PAGE, label: 'Releases', icon: 'package', visual: RELEASE_VISUAL, count, keywords: ['helm', 'release', 'chart'] },
  // These come and go, so they stand last, the shorter lived one after the other, and move no other entry.
  ...listed(ATTENTION, NEEDS_LOOK, 'triangle-alert', wanting, open, looks), ...listed(RUNNING, GOING, 'activity', going, open, looks),
];

/** The same as one group of the cluster's tree, for a host that has no place for a tree of Helm's own. */
export const helmGroup = (told?: Told, open?: ReleaseName): SidebarNodeV1 => ({ id: HELM_GROUP, label: 'Helm', icon: 'package', children: clusterEntries(told, open) });

type Asking = {
  readonly plugin: string; readonly connection: string | undefined; readonly scope: NamespaceScope;
  /** The namespace of the connection's context, which is read where every namespace is refused. */
  readonly home?: string | undefined;
};
/** The question of the entries, which is the one of the list: one read answers both. */
function useQuestion({ plugin, connection, scope }: Asking) {
  const chosen = useMemo(() => namespacesOf(scope), [scope]);
  const many = chosen.length > MAX_NAMESPACE_READS;
  const names = useMemo(() => namesOf(plugin, connection, many ? [] : chosen), [plugin, connection, chosen, many]);
  const list = useMemo(() => listOf(plugin, connection, many ? [] : chosen), [plugin, connection, chosen, many]);
  return { chosen, names, list, only: many ? chosen : undefined };
}

const rowsIn = (binding: ReleaseBinding | undefined, data: Parameters<typeof releasesOf>[0] | undefined, { phase }: DataState) => {
  const rows = binding && data && phase !== 'denied' ? releasesOf(data, binding) : undefined;
  // Before the first answer there is no number, and no release that needs nothing.
  return rows && (phase === 'ready' || rows.length) ? rows : undefined;
};
/** The clock of the entries. It moves only when an operation has been quiet for so long that it counts as stopped. */
function useQuietClock(rows: readonly ReleaseRow[] | undefined): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  const due = useMemo(() => rows && nextStuck(rows, now), [rows, now]);
  useEffect(() => {
    if (due === undefined) return;
    const timer = window.setTimeout(() => { setNow(new Date().toISOString()); }, Math.max(0, due - Date.now()));
    return () => { window.clearTimeout(timer); };
  }, [due]);
  return now;
}
function toldOf(all: readonly ReleaseRow[] | undefined, whole: boolean, only: readonly string[] | undefined, now: string): Told {
  if (!all) return nothing;
  const rows = markStuck(only ? all.filter(row => only.includes(row.namespace)) : all, now);
  const expected = rows.filter(row => row.status !== 'Uninstalled'), unread = expected.filter(row => healthOf(row.health).word === 'Unknown').length;
  return {
    count: whole ? rows.length : { value: rows.length, approximate: true }, wanting: rows.filter(needsLook).sort(byAttention), going: rows.filter(isGoing).sort(byAttention),
    unread: unread > 0 && unread === expected.length ? 'all' : unread,
  };
}

/** What the entries say while they are on screen (`open`). It is the read of the list. Until that has answered, the names that the host has already are counted. */
export function useHelm({ open, ...asked }: Asking & { readonly open: boolean }): Told {
  const { names, list, chosen, only } = useQuestion(asked);
  const { home } = asked;
  const early = open ? names : undefined, wide = open ? list : undefined;
  const { data, state } = useBinding(early);
  const instead = useMemo(() => only ?? (home && !chosen.length ? [home] : []), [only, home, chosen]);
  const { records, state: read, binding, narrow } = useAllowed(wide, instead, projection, 'there');
  const answered = read.phase === 'ready';
  useHolding(wide, answered ? binding : undefined);
  const rows = useMemo(() => rowsIn(binding, records, read), [binding, records, read]), now = useQuietClock(rows);
  return useMemo(() => {
    if (rows) return toldOf(rows, read.coverage === 'complete' && !(narrow && !only), only, now);
    const told = toldOf(rowsIn(early, data, state), state.coverage === 'complete', only, now);
    return told.count !== null || !binding || read.phase === 'idle' || read.phase === 'loading' ? told : { ...told, why: read.phase === 'denied' ? 'no-access' : 'failed' };
  }, [binding, rows, read, narrow, early, data, state, only, now]);
}

/** The same while the entries are not on screen: the names that the host follows for its search, and the health where another part of the window reads it. No read begins here. */
export function useHelmClosed({ closed, ...asked }: Asking & { readonly closed: boolean }): Told {
  const { names, list, only } = useQuestion(asked);
  const held = useHeld(closed ? list : undefined), early = closed && !held ? names : undefined;
  const { data, state } = useBinding(early);
  const { data: records, state: read } = useBinding(held, projection);
  const rows = useMemo(() => rowsIn(held, records, read), [held, records, read]), now = useQuietClock(rows);
  return useMemo(() => rows ? toldOf(rows, read.coverage === 'complete', only, now) : toldOf(rowsIn(early, data, state), state.coverage === 'complete', only, now),
    [rows, read, early, data, state, only, now]);
}

/**
 * What a closed pane says: the worst state alone, because the header has room for about 12 characters in the narrowest sidebar. A host draws, speaks and shows as a tip this one text.
 * `1+ failed`: the health of some releases is not known, so more of them may need a look.
 */
export function summaryOf({ count, wanting, going, unread }: Told): SidebarNodeV1['status'] {
  if (count === null) return undefined;
  const concerns = wanting.map(row => concernOf(standing(row)));
  const states = [['degraded', 'error', 'degraded'], ['held', 'attention', 'held up'], ['failed', 'error', 'failed'], ['doubt', 'attention', 'to check'], ['stuck', 'attention', 'stuck']] as const;
  for (const [concern, role, word] of states) {
    const found = concerns.filter(item => item === concern).length;
    if (found > 0) return { role, label: `${found}${unread === 0 ? '' : '+'} ${word}` };
  }
  if (going.length) return { role: 'progress', label: `${going.length}${unread === 0 ? '' : '+'} running` };
  return unread === 0 ? undefined : { role: 'stopped', label: unread === 'all' ? 'Unknown' : `${unread} unknown` };
}
