import { Link, type DataTableColumn } from '@omniviewdev/kit';
import type { ResourceType } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import { connectionFace, namespacesControl } from '../connection';
import type { ContextV1, CustomPageV1, ListPageV1, ListPageViewV1 } from '../contract/v1';
import { readKindState } from '../kinds/state';
import { settled } from '../kinds/useKindRows';
import { ALL_NAMESPACES, isNamespaced } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';

import { DISCOVERED_INSTANCES, DISCOVERY_NODE, discoveredAPIVersion, discoveryErrorMessage, isDiscoveredType, useDiscoveryCatalog } from './catalog';
import { Instances } from './Instances';

type CatalogRow = ResourceType & { modelRepresentation: string };
const { label, icon } = DISCOVERY_NODE;
const NO_ROWS: readonly never[] = [];
const catalogColumns: readonly DataTableColumn<CatalogRow>[] = [
  { id: 'kind', header: 'Kind', fit: 'id', text: (row) => row.displayName, sortKey: (row) => row.displayName, cell: (row) => <Link to={{ page: DISCOVERED_INSTANCES, params: { type: row.type } }}>{row.displayName}</Link> },
  { id: 'apiVersion', header: 'API version', fit: 'flex', cell: discoveredAPIVersion, text: discoveredAPIVersion, sortKey: discoveredAPIVersion },
  { id: 'scope', header: 'Scope', fit: 'fixed', width: 140, cell: (row) => isNamespaced(row) ? 'Namespaced' : 'Cluster' },
];

function useCatalogPage(context: ContextV1): ListPageViewV1<CatalogRow> {
  const { connection, readiness, phase, connectionError, resourceTypes, types } = useDiscoveryCatalog(context);
  const rows = useMemo(() => types?.filter(isDiscoveredType) ?? NO_ROWS, [types]);
  const scope = useNamespaceScope(context.scope) ?? ALL_NAMESPACES;
  const refresh = () => settled(readiness.phase === 'connected' ? resourceTypes.refetch : readiness.retry);
  const { state } = readKindState({
    phase,
    message: readiness.message,
    catalog: { loaded: types !== undefined, offersType: true, error: resourceTypes.error },
    target: { error: undefined },
    read: { error: undefined, source: undefined },
    rows: rows.length,
    complete: types !== undefined,
  });
  const message = connectionError ?? discoveryErrorMessage(state, 'You do not have permission to read the resource catalog.');
  return {
    frame: { tab: { title: label, icon }, path: [connection.named ?? '', label], scope: [connectionFace(connection), namespacesControl(scope, [])] },
    source: {
      state: message !== undefined ? { kind: 'failed', message, retry: connectionError !== undefined || (state.kind !== 'denied' && state.kind !== 'not-found') ? () => { void refresh(); } : undefined }
        : { kind: types === undefined ? 'loading' : 'ready' },
      rows,
      complete: types !== undefined,
      refreshing: types !== undefined && resourceTypes.isFetching,
      refresh,
    },
  };
}

export const discoveryCatalogPage = {
  kind: 'list',
  definition: {
    title: label,
    nouns: { one: 'Resource kind', other: 'Resource kinds' },
    columns: catalogColumns,
    defaultSort: { column: 'kind', direction: 'ascending' },
    lines: 1,
    getRowKey: (row) => row.type,
    searchText: (row) => `${row.displayName} ${discoveredAPIVersion(row)}`.toLowerCase(),
  },
  usePage: useCatalogPage,
} satisfies ListPageV1<CatalogRow>;

export const discoveryInstancesPage = { kind: 'custom', scope: 'connection', title: 'Resource instances', icon, layout: 'pane', Body: Instances } satisfies CustomPageV1;
