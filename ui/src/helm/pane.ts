import type { PaneContextV1, SidebarContextV1, SidebarNodeV1, SidebarPaneHeaderV1, SidebarPaneV1, TreeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';

import { CHART_PAGE, CHARTS_PAGE, CLUSTER_CHARTS_PAGE } from './charts/model';
import { COMPARE_CHARTS_PAGE } from './charts/picks';
import { ALL_NAMESPACES, homeIn, isLandingPage, useChosenConnection, useNamespaceScope } from './host';
import { ALL_RELEASES_PAGE, COMPARE_PAGE, INSTALL_PAGE, RELEASE_PAGE, RELEASE_VISUAL, releasePages, RELEASES_PAGE, UPDATES_PAGE, VERSIONS_PAGE } from './releases';
import { clusterEntries, summaryOf, useHelm, useHelmClosed, useLooks, type Looks, type Told } from './sidebar';
import { SOURCES_PAGE } from './sources/facts';
import type { ReleaseName } from './views/facts';

// The tree of Helm under the tree of the cluster. A host from before the panes ignores it: there the releases stand in one group of the main tree (`helmGroup`).

const CLUSTER = 'helm-cluster';
type Entry = SidebarNodeV1 & { readonly page: string };
type Group = Omit<SidebarNodeV1, 'children'> & { /** Its pages are read in no connection, so it stands under the connections too. */ readonly everywhere?: true; readonly entries: readonly Entry[] };
/** The groups of the tree in their order. An entry is drawn once the module has the page that it opens, and a group once it has an entry. */
const groups: readonly Group[] = [
  { id: CLUSTER, label: 'This cluster', icon: 'server', entries: [{ id: RELEASES_PAGE, label: 'Releases', icon: 'package', page: RELEASES_PAGE }] },
  { id: 'helm-clusters', label: 'Across clusters', icon: 'layers', everywhere: true, entries: [
    { id: ALL_RELEASES_PAGE, label: 'All releases', icon: 'package', page: ALL_RELEASES_PAGE },
    { id: VERSIONS_PAGE, label: 'Chart versions', icon: 'list-ordered', page: VERSIONS_PAGE },
    { id: UPDATES_PAGE, label: 'Updates', icon: 'arrow-up', page: UPDATES_PAGE },
  ] },
  { id: 'helm-charts-group', label: 'Charts', icon: 'archive', everywhere: true, entries: [
    { id: CHARTS_PAGE, label: 'Catalog', icon: 'archive', page: CHARTS_PAGE },
    { id: SOURCES_PAGE, label: 'Sources', icon: 'database', page: SOURCES_PAGE },
  ] },
  { id: 'helm-running', label: 'Running', icon: 'activity', everywhere: true, entries: [{ id: 'helm-runs', label: 'Activity', icon: 'activity', page: 'helm-runs' }] },
];
const pages: ReadonlySet<string> = new Set([RELEASES_PAGE, RELEASE_PAGE, ALL_RELEASES_PAGE, VERSIONS_PAGE, UPDATES_PAGE, CHARTS_PAGE, SOURCES_PAGE]);

/** Whether a page of Helm is read in no connection. */
export const isPluginPage = (page: string): boolean => [ALL_RELEASES_PAGE, VERSIONS_PAGE, COMPARE_PAGE, UPDATES_PAGE, CHARTS_PAGE, CHART_PAGE, COMPARE_CHARTS_PAGE, SOURCES_PAGE].includes(page);

const treeOf = (told: Told | undefined, inCluster: boolean, open?: ReleaseName, looks?: Looks): readonly SidebarNodeV1[] => groups.flatMap(({ entries, everywhere, ...group }) => {
  // The catalog of an open cluster stays in it.
  const drawn = inCluster || everywhere ? entries.filter(({ page }) => pages.has(page)).map(entry => inCluster && entry.page === CHARTS_PAGE ? { ...entry, page: CLUSTER_CHARTS_PAGE } : entry) : [];
  return drawn.length ? [{ ...group, expanded: true, children: group.id === CLUSTER ? clusterEntries(told, open, looks) : drawn }] : [];
});

// Nothing in the contract says that a host has panes, but only such a host calls the hooks of one.
let drawn = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const isDrawn = () => drawn;
function tellDrawn() {
  if (drawn) return;
  drawn = true;
  for (const listener of listeners) listener();
}
/** Whether this host draws the pane. It is known before the first paint: a layout effect says it. */
export const useHasPane = () => useSyncExternalStore(subscribe, isDrawn);

/** The release that the page on screen is about. */
export function useOpenRelease({ page, params: { namespace, name } }: SidebarContextV1['route']): ReleaseName | undefined {
  return useMemo(() => releasePages.includes(page) && namespace && name ? { namespace, name } : undefined, [page, namespace, name]);
}

function useCluster({ plugin, route, scope, connections }: SidebarContextV1) {
  const { chosen, pending } = useChosenConnection(plugin, route.connection), nowhere = isLandingPage(route.page) || isPluginPage(route.page);
  return { plugin, connections, chosen: nowhere ? undefined : chosen, pending: pending && !nowhere, connection: nowhere ? undefined : chosen?.id, scope: useNamespaceScope(scope) ?? ALL_NAMESPACES, home: homeIn(chosen) };
}

/** The host mounts it while the tree is on screen, and draws the skeleton with its own words where there is no answer. */
function useTree(context: PaneContextV1): TreeV1 {
  const { pending, ...asked } = useCluster(context), inCluster = asked.connection !== undefined;
  const told = useHelm({ ...asked, open: context.open.includes(CLUSTER) });
  const open = useOpenRelease(context.route), looks = useLooks(told);
  return useMemo((): TreeV1 => told.why ? { state: 'unavailable', reason: told.why } : pending && !inCluster ? { state: 'loading' } : { state: 'ready', nodes: treeOf(told, inCluster, open, looks) },
    [told, pending, inCluster, open, looks]);
}

/** What the closed pane still says. An open tree says it itself. */
function useHeader(context: PaneContextV1): SidebarPaneHeaderV1 | undefined {
  useLayoutEffect(tellDrawn, []);
  const asked = useCluster(context);
  const told = useHelmClosed({ ...asked, closed: context.open.length === 0 });
  const { connection } = asked;
  return useMemo(() => {
    const status = summaryOf(told);
    return status || connection ? { ...(status ? { status } : {}), ...(connection ? { actions: [{ id: 'install', label: 'Install chart…', icon: 'plus' as const, page: INSTALL_PAGE, connection }] } : {}) } : undefined;
  }, [told, connection]);
}

export const helmPane: SidebarPaneV1 = { id: 'helm', title: 'Helm', icon: 'package', visual: RELEASE_VISUAL, nodes: treeOf(undefined, true), useTree, useHeader };
