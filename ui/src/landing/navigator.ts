import { avatarColorOf } from '@omniviewdev/kit';
import type { ConnectionsViewV1, SidebarNodeV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { connectionVisualKey, folderVisualKey } from '@omniviewdev/runtime/ui/v2';

import { CONNECTIONS_PAGE, LANDING_PAGE, PLUGIN_TITLE } from './entry';
import { scopeCounts, type ConnectionRow, type Scope } from './model';
import type { Folder } from './organization/folders';
import type { View } from './organization/views';
import { paramsOf, placeOf, viewParams } from './place';

// What the plugin's sidebar is while one of the landing's two pages is on screen (the mock's `sidebar`, k8s-connections.js): the way back to the plugin's home, the state filters of the page of all the connections with
// how many connections each holds (the mock's order: All connections, Recent, Pinned, Connected, Needs attention), and the connections themselves, each a leaf that opens that connection. The window draws no sidebar for a page that is read in no connection but the one the plugin's hook answers
// for it, so this is all there is.

/** The ids of the entries. A leaf that opens a page with parameters has an id that is no page's key (a host that predates the members would else open that page without them). */
const ALL = 'connections-all';
const CONNECTED = 'connections-connected';
const ATTENTION = 'connections-attention';
const RECENT = 'connections-recent';
const PINNED = 'connections-pinned';
const FOLDERS = 'connections-folders';
const VIEWS = 'connections-views';
const LIST = 'connection-list';

/** The state of a connection says it needs a look when the host gives it the role of a warning or an error: the badge says it in the host's word, and never by its colour alone. */
const needsLook = (row: Pick<ConnectionRow, 'role'>): boolean => row.role === 'attention' || row.role === 'error';

/**
 * One connection: it opens that connection (the host starts it first), and says in the host's word where it stands when that needs a look. It is drawn as the host's visual store draws the connection (`conn:` key: what a pack or a rule of the person's
 * made of its picture, glyph and tone), and until the store says, as its tile is on the pages: the glyph of a server in the color the person gave it, else the hue of its name (`avatarColorOf`, the kit's, which the tile's tint is too).
 */
function leafOf(plugin: string, row: ConnectionRow): SidebarNodeV1 {
  return {
    id: `connection-${row.key}`,
    label: row.name,
    icon: 'server',
    visual: connectionVisualKey(plugin, row.key),
    tone: row.color ?? avatarColorOf(row.name),
    connection: row.key,
    ...(needsLook(row) ? { status: { role: row.role, label: row.word } } : {}),
  };
}

/**
 * The navigator, from the rows (`rowsOf`: what the host says of the connections and what the person did with them, made by the caller so that they are not made again at each state of the page) and the parameters of the page on screen (`route.params`). A state filter opens the page of all the connections with
 * the parameter that says it (`place.ts`) and the values of the facets the page has now, so that choosing one keeps the facets, and the entry that is selected is the one whose parameters are the page's: with a facet chosen it is still the
 * entry of the state, and never the plain entry of the page. The counts are of every connection, whatever the facets and the search leave, as the strip's are, and they are held (`null`) until the host has read the connections and not said
 * when it could not, so that no count is a zero that was not counted. Recent and Pinned have an entry only while they hold a connection (the mock's), or while the page is at them, so that the entry of where the page is always exists. The
 * group of the connections starts open. The Saved views group has an entry for each view, which opens the page at the view's own parameters and its id (`view`), so the entry that is the page on screen is the view applied and not changed; the entries of the states and
 * of the folders leave the view and keep what else the page has.
 */
export function navigatorOf(plugin: string, view: ConnectionsViewV1, params: Readonly<Record<string, string>>, rows: readonly ConnectionRow[], folders: readonly Folder[] = [], views: readonly View[] = []): readonly SidebarNodeV1[] {
  const here = { ...placeOf(params), view: undefined };
  const counted = view.loaded && (!view.failed || rows.length > 0);
  const counts = scopeCounts(rows);
  const count = (n: number): number | null => (counted ? n : null);
  const opening = (scope: Scope | null): Pick<SidebarNodeV1, 'page' | 'params'> => ({ page: CONNECTIONS_PAGE, params: paramsOf({ ...here, states: scope === null ? [] : [scope], folder: undefined }) });
  const personal = (scope: 'recent' | 'pinned', node: Pick<SidebarNodeV1, 'id' | 'label' | 'icon'>): readonly SidebarNodeV1[] =>
    counts[scope] > 0 || here.states.includes(scope) ? [{ ...node, count: count(counts[scope]), ...opening(scope) }] : [];
  const filed = folders.map((folder): SidebarNodeV1 => ({ id: `connections-folder-${folder.id}`, label: folder.name, icon: folder.icon ?? 'folder', visual: folderVisualKey(plugin, folder.id), tone: folder.color, count: count(rows.filter((row) => row.folders.includes(folder.id)).length), page: CONNECTIONS_PAGE, params: paramsOf({ ...here, states: [], folder: folder.id }) }));
  const saved = views.map((entry): SidebarNodeV1 => ({ id: `connections-view-${entry.id}`, label: entry.name, icon: 'bookmark', page: CONNECTIONS_PAGE, params: viewParams(entry) }));

  return [
    { id: LANDING_PAGE, label: PLUGIN_TITLE, icon: 'boxes' },
    { id: ALL, label: 'All connections', icon: 'server', count: count(rows.length), ...opening(null) },
    ...personal('recent', { id: RECENT, label: 'Recent', icon: 'history' }),
    ...personal('pinned', { id: PINNED, label: 'Pinned', icon: 'pin' }),
    { id: CONNECTED, label: 'Connected', icon: 'plug', count: count(counts.connected), ...opening('connected') },
    { id: ATTENTION, label: 'Needs attention', icon: 'triangle-alert', count: count(counts.attention), ...opening('attention') },
    ...(filed.length === 0 ? [] : [{ id: FOLDERS, label: 'Folders', icon: 'folder' as const, expanded: true, children: filed }]),
    ...(saved.length === 0 ? [] : [{ id: VIEWS, label: 'Saved views', icon: 'bookmark' as const, expanded: true, children: saved }]),
    ...(rows.length === 0 ? [] : [{ id: LIST, label: 'Connections', icon: 'server' as const, count: rows.length, expanded: true, children: rows.map((row) => leafOf(plugin, row)) }]),
  ];
}
