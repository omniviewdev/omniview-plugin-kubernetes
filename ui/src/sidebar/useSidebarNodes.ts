import type { SidebarContextV1, SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useResourceTypes } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useSyncExternalStore } from 'react';

import { homeIn, useChosenConnection } from '../connection';
import { HELM_GROUP, helmGroup, isPluginPage, useHasPane, useHelm, useOpenRelease } from '../helm';
import { sidebarNodes } from '../kinds';
import { isLandingPage } from '../landing/entry';
import { rowsOf } from '../landing/model';
import { navigatorOf } from '../landing/navigator';
import { useHandOver } from '../landing/organization/colors';
import { useFolders } from '../landing/organization/folders';
import { useIdentities } from '../landing/organization/identities';
import { useRecent } from '../landing/organization/recent';
import { useOrganization } from '../landing/organization/store';
import { useViews } from '../landing/organization/views';

import { customResources } from './customResources';
import { ALL_NAMESPACES } from './scope';
import { useNamespaceScope } from './useNamespaceScope';
import { useSidebarCounts } from './useSidebarCounts';

const nothingChosen: SidebarContextV1['route']['params'] = {};

/**
 * The sidebar's data hook (the contribution contract's `useNodes`). The host calls it with the context every hook of the plugin gets, the groups of the tree that are open on screen and the plugin's connections, and draws
 * what it answers in place of the skeleton.
 *
 * On a page of a connection it answers the skeleton's nodes, without the kinds the cluster does not serve, with the count of each entry, and nothing (so that the skeleton stays) while it does not know which connection it is for (the plugin's connections are on
 * their way, or it has none). The connection is the one the pages read: the route's when the plugin knows it, else the plugin's first. The answer is the same array until a count changes, which the host does not run
 * again for a render of its own, and none of the connections' own changes (their states, what the host is doing to them) is one. The counts are of the namespaces the person chose (`ContextV1.scope`, the same in every tab of the
 * connection, as the lists read them): a host that predates the choice says nothing, which is every namespace.
 *
 * On a page of the landing, which is read in no connection, the sidebar is the navigator (`landing/navigator.ts`): the plugin's home, the state filters of the page of all the connections and the connections themselves,
 * drawn from the connections, what the person pinned, opened lately and filed (`landing/organization/`) and the parameters of the page on screen (`route.params`). Nothing is counted there: no connection is read.
 */
export function useSidebarNodes({ plugin, route, connections, open, scope: selection }: SidebarContextV1): readonly SidebarNodeV1[] | undefined {
  const own = isLandingPage(route.page), landing = own || isPluginPage(route.page);
  const { chosen } = useChosenConnection(plugin, route.connection);
  const connection = landing ? undefined : chosen?.id;
  const scope = useNamespaceScope(selection) ?? ALL_NAMESPACES;
  const counts = useSidebarCounts({ plugin, connection, scope });
  // Helm has a tree of its own. A host that cannot draw one gets a group here, whose releases are read while it is open and not before.
  const apart = useHasPane();
  const releases = useHelm({ plugin, connections, connection, chosen: landing ? undefined : chosen, scope, home: homeIn(chosen), open: !apart && open?.includes(HELM_GROUP) === true });
  const release = useOpenRelease(route);
  const catalogRoute = useMemo(() => ({ connection: connection ?? '' }), [connection]);
  const catalog = useResourceTypes({ pluginID: plugin, route: catalogRoute, enabled: connection !== undefined }).resourceTypes.data;
  const custom = useMemo(() => customResources(catalog), [catalog]);
  const served = useMemo(() => catalog && new Set(catalog.map(({ type }) => type)), [catalog]);
  const known = connection !== undefined;
  const view = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  // The search and the filters of a page of Helm are not those of the list of the connections.
  const params = own ? route.params : nothingChosen;
  // What the person pinned, filed, opened, saved as a view and tagged is for the navigator: a page of a connection subscribes to none of it, so that a change made in another window draws nothing there.
  const pins = useOrganization(plugin, landing)?.pins;
  const folders = useFolders(plugin, landing)?.folders;
  const saved = useViews(plugin, landing)?.views;
  const opened = useRecent(plugin, landing);
  const written = useIdentities(plugin, landing), identities = written?.known;
  useHandOver(plugin, connections, `${route.page} ${route.connection ?? ''}`, written);
  const resources = useMemo(() => {
    if (!known) return undefined;
    const nodes = apart ? sidebarNodes(counts, served) : [...sidebarNodes(counts, served), helmGroup(releases, release)];
    return custom === undefined ? nodes : [...nodes, custom];
  }, [known, counts, served, apart, releases, release, custom]);
  // The rows (with who is in each folder) are made when the connections or what the person did change, and not at each state of the page.
  const rows = useMemo(() => (landing ? rowsOf(view.connections, pins, opened, identities, folders) : undefined), [landing, view.connections, pins, opened, identities, folders]);
  const navigator = useMemo(() => (rows === undefined ? undefined : navigatorOf(plugin, view, params, rows, folders, saved)), [plugin, view, params, rows, folders, saved]);
  return landing ? navigator : resources;
}
