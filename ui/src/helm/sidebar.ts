import type { ShellCount, SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useBinding, type DataState } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { useHeld, useHolding } from './held';
import { MAX_NAMESPACE_READS, namespacesOf, type NamespaceScope } from './host';
import { listOf, namesOf, projection, releasesOf, releaseTarget, RELEASES_PAGE, RELEASE_VISUAL, type ReleaseBinding } from './releases';
import { useAllowed } from './source';
import { conditionOf } from './views/conditions';
import { healthFaceOf, healthOf, type ReleaseName, type ReleaseRow } from './views/facts';
import { byAttention, needsLook, NEEDS_LOOK, standing } from './views/listing';
import { concernOf, helmFace, isPending } from './views/words';

/** The id of the group, by which the host says that it is open. */
export const HELM_GROUP = 'helm';
const ATTENTION = 'helm-attention', SHOWN = 5;

/** How many releases there are, which of them need a look, and of how many nobody knows how their workloads do. */
export type Told = { readonly count: ShellCount | null; readonly wanting: readonly ReleaseRow[]; readonly unread: number | 'all'; /** Why nobody can say. Absent while the answer is on its way. */ readonly why?: 'no-access' | 'failed' | undefined };
const nothing: Told = { count: null, wanting: [], unread: 0 };

/** The worst that is known of a release, in the words of the list. */
function faceOf(row: ReleaseRow) {
  const concern = concernOf(standing(row));
  if (concern === 'degraded' || (concern === 'pending' && !isPending(row.status))) return healthFaceOf(row.health);
  const face = helmFace(row.status);
  return face.role === 'stopped' ? { ...face, role: 'attention' as const } : face;
}

/** The first of them, and the one whose page is open wherever it stands in the order. */
function shownOf(wanting: readonly ReleaseRow[], open: ReleaseName | undefined) {
  const at = open ? wanting.findIndex(({ name, namespace }) => name === open.name && namespace === open.namespace) : -1;
  return at < SHOWN ? wanting.slice(0, SHOWN) : [...wanting.slice(0, SHOWN - 1), wanting[at]];
}

/** What Helm has in the cluster that is open. `null` holds the slot of a count that nobody has yet. `open` is the release whose page is on screen. */
export const clusterEntries = ({ count, wanting }: Told = nothing, open?: ReleaseName): readonly SidebarNodeV1[] => [
  { id: RELEASES_PAGE, label: 'Releases', icon: 'package', visual: RELEASE_VISUAL, count, keywords: ['helm', 'release', 'chart'] },
  // It comes and goes, so it stands last and moves no other entry.
  ...(wanting.length ? [{
    id: ATTENTION, label: 'Needs attention', icon: 'triangle-alert', count: wanting.length, expanded: true,
    children: [
      ...shownOf(wanting, open).map((row): SidebarNodeV1 => {
        const { role, label } = faceOf(row);
        return { id: `${ATTENTION}:${row.namespace}/${row.name}`, label: row.name, icon: 'package', visual: RELEASE_VISUAL, ...releaseTarget(row), status: { role, label } };
      }),
      ...(wanting.length > SHOWN ? [{ id: `${ATTENTION}:all`, label: `Show all ${wanting.length}`, icon: 'list-filter', page: RELEASES_PAGE, params: { attention: conditionOf(NEEDS_LOOK) ?? '' } } satisfies SidebarNodeV1] : []),
    ],
  } satisfies SidebarNodeV1] : []),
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
function toldOf(all: readonly ReleaseRow[] | undefined, whole: boolean, only: readonly string[] | undefined): Told {
  if (!all) return nothing;
  const rows = only ? all.filter(row => only.includes(row.namespace)) : all;
  const expected = rows.filter(row => row.status !== 'Uninstalled'), unread = expected.filter(row => healthOf(row.health).word === 'Unknown').length;
  return {
    count: whole ? rows.length : { value: rows.length, approximate: true }, wanting: rows.filter(needsLook).sort(byAttention),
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
  return useMemo(() => {
    const rows = rowsIn(binding, records, read);
    if (rows) return toldOf(rows, read.coverage === 'complete' && !(narrow && !only), only);
    const told = toldOf(rowsIn(early, data, state), state.coverage === 'complete', only);
    return told.count !== null || !binding || read.phase === 'idle' || read.phase === 'loading' ? told : { ...told, why: read.phase === 'denied' ? 'no-access' : 'failed' };
  }, [binding, records, read, narrow, early, data, state, only]);
}

/** The same while the entries are not on screen: the names that the host follows for its search, and the health where another part of the window reads it. No read begins here. */
export function useHelmClosed({ closed, ...asked }: Asking & { readonly closed: boolean }): Told {
  const { names, list, only } = useQuestion(asked);
  const held = useHeld(closed ? list : undefined), early = closed && !held ? names : undefined;
  const { data, state } = useBinding(early);
  const { data: records, state: read } = useBinding(held, projection);
  return useMemo(() => {
    const rows = rowsIn(held, records, read);
    return rows ? toldOf(rows, read.coverage === 'complete', only) : toldOf(rowsIn(early, data, state), state.coverage === 'complete', only);
  }, [held, records, read, early, data, state, only]);
}

/**
 * What a closed pane says: the worst state alone, because the header has room for about 12 characters in the narrowest sidebar. A host draws, speaks and shows as a tip this one text.
 * `1+ failed`: the health of some releases is not known, so more of them may need a look.
 */
export function summaryOf({ count, wanting, unread }: Told): SidebarNodeV1['status'] {
  if (count === null) return undefined;
  const concerns = wanting.map(row => concernOf(standing(row)));
  const states = [['degraded', 'error', 'degraded'], ['failed', 'error', 'failed'], ['doubt', 'attention', 'to check'], ['pending', 'progress', 'pending']] as const;
  for (const [concern, role, word] of states) {
    const found = concerns.filter(item => item === concern).length;
    if (found > 0) return { role, label: `${found}${unread === 0 ? '' : '+'} ${word}` };
  }
  return unread === 0 ? undefined : { role: 'stopped', label: unread === 'all' ? 'Unknown' : `${unread} unknown` };
}
