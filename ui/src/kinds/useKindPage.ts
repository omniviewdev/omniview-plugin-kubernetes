import { useEffect, useLayoutEffect, useRef } from 'react';

import { connectionFace, namespacesControl, NO_CONNECTIONS_TEXT, useChosenConnection, type PageConnection } from '../connection';
import type { ListSource } from '../contract/page';
import type { ContextV1, FrameV1, ListFilterPageViewV1 } from '../contract/v1';
import { sidebarCount } from '../sidebar/count';
import { openKey, publishOpenCount, type OpenCountClaim } from '../sidebar/openCounts';
import { ALL_NAMESPACES, type NamespaceScope } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';

import type { KindDefinition, KindRow } from './definition';
import { kindFilterListSource } from './source';
import { useKindRows } from './useKindRows';

// A kind's list page's one data hook (the contribution contract's `usePage`): which connection it reads, the objects of the kind and the state they are in, and how the
// page sits in the frame. The host calls it inside the page's own error boundary and draws what it returns: the frame, and the list with its source.
// The providers the hooks read are the host's, as for any plugin: the QueryClient (docs/ui-next/optimisations.md RTM-14, MNR-D8) and the theme above
// the page, the activity provider beside it.

const refreshNothing = (): Promise<void> => Promise.resolve();
/** The connections are on their way: the page is loading, with nothing to list. */
const WAITING: ListSource<never> = { state: { kind: 'loading' }, rows: [], complete: false, refreshing: false, refresh: refreshNothing };
/** The plugin has no connection (or is not installed): there is nothing to read, and nothing to retry. */
const NO_CONNECTIONS: ListSource<never> = { ...WAITING, state: { kind: 'failed', message: NO_CONNECTIONS_TEXT } };
/** The row facts hook of a kind that publishes none: the same function for every page that has no `list.useRowFacts`, so the hooks a page runs never change. */
const noRowFacts: NonNullable<KindDefinition<KindRow>['list']['useRowFacts']> = () => undefined;

const selectionIdentity = ({ resourceReference, key }: KindRow) => resourceReference?.incarnation ? resourceReference : key;

/**
 * How the page sits in the frame: the tab, the status bar's path and the scope lane, as plain data. The lane is declared from the first render (`connectionFace`): the
 * connection the page reads, once the plugin's connections have answered, or the one the route names while they are on their way. A value the page learns from its data
 * (the count of objects) reaches the frame when the page that owns the data is wired to it (slice 1a.7).
 *
 * The Namespaces face is the control of the namespace dimension (`namespacesControl`): it says the namespaces the page is read in. On the page of a kind that lives in no namespace it says, while a few are chosen, that the choice does not filter the kind.
 */
export function kindFrame(kind: Pick<KindDefinition<KindRow>, 'namespaced' | 'nouns' | 'tile'>, connection: Pick<PageConnection, 'named' | 'pending'>, scope: NamespaceScope = ALL_NAMESPACES): FrameV1 {
  const { named } = connection;
  const title = kind.nouns.other;
  return {
    tab: { title, icon: kind.tile.icon },
    path: named === undefined ? ['Kubernetes', title] : ['Kubernetes', named, title],
    scope: [connectionFace(connection), namespacesControl(scope, kind.namespaced ? [] : [title])],
  };
}

// The read chain is `useKindRows`: the catalog, the resolved target, then the collection of its source view, live when the type advertises it, exactly as
// the old table reads it. A connection is never started by a read, so this page starts the one it finds stopped, once: a development shortcut that
// 1a.7 removes in favour of an explicit Connect (plan D4).
//
// A page that is open says how many objects its kind has to the sidebar (`sidebar/openCounts.ts`), which draws that number for the kind and reads no page of one for it (Q2): the count is the list's own, live,
// from the very source it lists. It is the number of the rows once the whole set is here, and until then the count the first page says it holds (exact or an estimate). While it has no number (it is loading, or the first page says none) it is pending, and the sidebar
// goes on drawing the number it has; it says no count (`null`) only for a list the user may not read. It says it for the namespaces the page reads, so that it answers the sidebar's
// count of those and of no others; a kind that lives in no namespace reads the same in any choice. The page takes it back when it goes, and leaves the sidebar the number it had said.
//
// The namespaces are what the person chose (`ContextV1.scope`, the same in every tab of the connection): none, for a host that predates the choice, is every namespace.
export function useKindPage<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  { plugin, route, scope: selection, deleteResources }: ContextV1,
  hostActions = true,
): ListFilterPageViewV1<TRow> {
  const connection = useChosenConnection(plugin, route.connection);
  const { chosen, pending } = connection;
  const narrowed = useNamespaceScope(selection);
  const scope = narrowed ?? ALL_NAMESPACES;
  const ownRoute = route.page === kind.page && connection.unambiguous;
  const allowDelete = deleteResources !== undefined && ownRoute;
  const allowActions = hostActions && ownRoute && !Object.hasOwn(route.params, 'connection');
  const view = useKindRows(kind, {
    pluginID: plugin,
    connectionID: chosen?.id,
    scope: narrowed,
    ...(allowDelete ? { allowDelete } : {}),
    ...(allowActions ? { allowActions } : {}),
    filterList: true,
  });
  const { state, connect } = view;
  const useRowFacts = kind.list.useRowFacts ?? noRowFacts;
  const { access, received, enumeration } = view.filtering;
  const authorized = access === 'readable' && received !== 'none';
  useRowFacts({ plugin, connection: chosen?.id, ready: state.kind === 'loaded' && authorized });
  useEffect(() => {
    if (state.kind === 'disconnected') {
      void connect();
    }
  }, [state.kind, connect]);

  const connectionId = chosen?.id;
  const refused = access === 'denied';
  const exhaustive = enumeration === 'exhausted';
  const countKind = !authorized ? undefined : exhaustive ? 'exact' : view.firstCount?.kind;
  const countValue = !authorized ? undefined : exhaustive ? String(view.rows.length) : view.firstCount?.value;
  const listed = connectionId === undefined ? undefined : openKey(plugin, connectionId, kind.type, kind.namespaced ? scope : ALL_NAMESPACES);
  const publication = useRef<OpenCountClaim | undefined>(undefined);
  // Closing or changing scope releases the claim. Count updates do not.
  useLayoutEffect(() => {
    if (listed === undefined) {
      return undefined;
    }

    return () => {
      const claim = publication.current;
      publication.current = undefined;
      claim?.withdraw();
    };
  }, [listed]);
  useLayoutEffect(() => {
    if (listed === undefined) {
      return;
    }

    // Pending (`undefined`) until the list has a number: a list that is loading is not a source that cannot count, and the sidebar keeps the number it has. `null` is a read the user may not make.
    const count = refused ? null : (sidebarCount(countKind === undefined ? undefined : { kind: countKind, value: countValue }) ?? undefined);
    if (publication.current === undefined) {
      publication.current = publishOpenCount(listed, count);
    } else {
      publication.current.update(count);
    }
  }, [listed, countKind, countValue, refused]);

  const frame = kindFrame(kind, connection, scope);
  if (chosen === undefined) {
    const inactive = pending ? WAITING : NO_CONNECTIONS;
    return {
      frame,
      source: {
        ...inactive,
        filtering: { contextKey: view.filtering.contextKey, received: 'none', enumeration: 'unknown', access: pending ? 'readable' : 'unavailable' },
      },
    };
  }

  return {
    frame,
    source: kindFilterListSource(view, kind.nouns.other),
    deleteTarget: view.deleteTarget,
    selectionIdentity: allowActions || view.deleteTarget !== undefined ? selectionIdentity : undefined,
    actionTypeTarget: view.actionTypeTarget,
    actionRecord: view.actionRecord,
  };
}
