import { useMemo, useSyncExternalStore } from 'react';

import { useChosenConnection } from '../connection';
import type { SidebarContextV1, SidebarNodeV1 } from '../contract/v1';
import { discoveredGroup, useDiscoveredCatalog } from '../discovered/catalog';
import { DISCOVERY_NODE } from '../discovery/catalog';
import { sidebarNodes } from '../kinds';
import { isLandingPage } from '../landing/entry';
import { rowsOf } from '../landing/model';
import { navigatorOf } from '../landing/navigator';
import { useFolders } from '../landing/organization/folders';
import { useIdentities } from '../landing/organization/identities';
import { useRecent } from '../landing/organization/recent';
import { useOrganization } from '../landing/organization/store';
import { useViews } from '../landing/organization/views';

import { ALL_NAMESPACES } from './scope';
import { useNamespaceScope } from './useNamespaceScope';
import { useSidebarCounts } from './useSidebarCounts';

/** Static routes of a connection, including the discovery directory, which has no count. */
export function resourceNodes(counts?: Parameters<typeof sidebarNodes>[0]): readonly SidebarNodeV1[] {
  return [...sidebarNodes(counts), DISCOVERY_NODE];
}

/**
 * The sidebar's data hook (the contribution contract's `useNodes`). The host calls it with the context every hook of the plugin gets, the groups of the tree that are open on screen and the plugin's connections, and draws
 * what it answers in place of the skeleton.
 *
 * On a page of a connection it answers the skeleton's nodes with the count of each entry, and nothing (so that the skeleton stays) while it does not know which connection it is for (the plugin's connections are on
 * their way, or it has none). The connection is the one the pages read: the route's when the plugin knows it, else the plugin's first. The answer is the same array until a count changes, which the host does not run
 * again for a render of its own, and none of the connections' own changes (their states, what the host is doing to them) is one. The counts are of the namespaces the person chose (`ContextV1.scope`, the same in every tab of the
 * connection, as the lists read them): a host that predates the choice says nothing, which is every namespace.
 *
 * On a page of the landing, which is read in no connection, the sidebar is the navigator (`landing/navigator.ts`): the plugin's home, the state filters of the page of all the connections and the connections themselves,
 * drawn from the connections, what the person pinned, opened lately and gave a color (`landing/organization/`) and the parameters of the page on screen (`route.params`). Nothing is counted there: no connection is read.
 */
export function useSidebarNodes({ plugin, route, open, connections, scope: selection }: SidebarContextV1): readonly SidebarNodeV1[] | undefined {
  const landing = isLandingPage(route.page);
  const { chosen } = useChosenConnection(plugin, route.connection);
  const connection = landing ? undefined : chosen?.id;
  const scope = useNamespaceScope(selection) ?? ALL_NAMESPACES;
  const counts = useSidebarCounts({ plugin, connection, open, scope });
  const catalog = useDiscoveredCatalog(plugin, connection).data;
  const discovered = useMemo(() => discoveredGroup(catalog), [catalog]);
  const known = connection !== undefined;
  const view = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  const { params } = route;
  // What the person pinned, filed, opened, saved as a view and gave a color or tags is for the navigator: a page of a connection subscribes to none of it, so that a change made in another window draws nothing there.
  const pins = useOrganization(plugin, landing)?.pins;
  const folders = useFolders(plugin, landing)?.folders;
  const saved = useViews(plugin, landing)?.views;
  const opened = useRecent(plugin, landing);
  const identities = useIdentities(plugin, landing)?.known;
  const resources = useMemo(() => {
    if (!known) return undefined;
    const nodes = resourceNodes(counts);
    return discovered === undefined ? nodes : [...nodes, discovered];
  }, [known, counts, discovered]);
  // The rows (with who is in each folder) are made when the connections or what the person did change, and not at each state of the page.
  const rows = useMemo(() => (landing ? rowsOf(view.connections, pins, opened, identities, folders) : undefined), [landing, view.connections, pins, opened, identities, folders]);
  const navigator = useMemo(() => (rows === undefined ? undefined : navigatorOf(plugin, view, params, rows, folders, saved)), [plugin, view, params, rows, folders, saved]);
  return landing ? navigator : resources;
}
