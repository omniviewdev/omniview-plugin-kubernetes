import { DataView, Link, PageHeader, type DataTableColumn, type DataViewState } from '@omniviewdev/kit';
import { useResolvedResourceTarget, useResources } from '@omniviewdev/runtime/ui/v1';
import { useMemo } from 'react';

import type { CustomPageContextV1 } from '../contract/v1';
import { matchesAcquisition } from '../kinds/delete';
import { readKindState } from '../kinds/state';
import { FIRST_SET, settled } from '../kinds/useKindRows';
import { useRecordOpen } from '../landing/organization/recent';
import { ALL_NAMESPACES, isNamespaced, scopeConstraint, scopeText } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';

import { DISCOVERED_RESOURCE, DISCOVERED_RESOURCES, DISCOVERY_NODE, discoveredAPIVersion, discoveryErrorMessage, useDiscoveryCatalog } from './catalog';

type Instance = { key: string; type: string; name: string; namespace?: string | undefined };
const NO_ROWS: readonly never[] = [];
const instanceName: DataTableColumn<Instance> = {
  id: 'name', header: 'Name', fit: 'id', text: (row) => row.name,
  cell: ({ name, namespace, type }) => <Link to={{ page: DISCOVERED_RESOURCE, params: { type, name, ...(namespace === undefined ? {} : { namespace }) } }} mono>{name}</Link>,
};
const clusterColumns = [instanceName];
const namespaceColumns = [instanceName, { id: 'namespace', header: 'Namespace', fit: 'flex', cell: (row) => row.namespace, text: (row) => row.namespace ?? '' }] satisfies readonly DataTableColumn<Instance>[];
const rowKey = (row: Instance) => row.key;

export function Instances({ context }: { readonly context: CustomPageContextV1 }) {
  const { plugin, scope: selection } = context;
  useRecordOpen(context);
  const { access, readiness, phase, resourceTypes, types, served } = useDiscoveryCatalog(context);
  const scope = useNamespaceScope(selection) ?? ALL_NAMESPACES;
  const namespaced = served !== undefined && isNamespaced(served);
  const constraint = useMemo(() => namespaced ? scopeConstraint(scope) : undefined, [namespaced, scope]);
  const target = useResolvedResourceTarget({ pluginID: plugin, route: access, type: served?.type ?? '', representation: served?.modelRepresentation, scope: constraint, enabled: served !== undefined });
  // Browsing admits only the model representation. Opening one object starts a separate, exact read.
  const admission = served !== undefined && target.data?.target.representation === served.modelRepresentation ? target.data : undefined;
  const request = admission === undefined ? undefined : { targetId: admission.targetId, request: { target: admission.target, pageSize: FIRST_SET } };
  const collection = useResources({ pluginID: plugin, request, collection: true, live: false });
  const snapshot = collection.resources.data;
  const publication = snapshot === collection.acquired?.page ? collection.view : undefined;
  const readable = admission !== undefined && collection.isAcquiredRequestCurrent && collection.isSynced &&
    publication?.readableGeneration !== undefined && publication.readableGeneration === publication.viewGeneration && collection.resources.error == null;
  const records = readable ? snapshot?.records : undefined;
  const rows = useMemo(() => {
    if (records === undefined || admission === undefined) return NO_ROWS;
    const visible: Instance[] = [];
    for (const host of records) {
      if (!matchesAcquisition(host, admission) || host.record.representation.id !== admission.target.representation) continue;
      const { id, scope } = host.record.reference.address;
      const namespace = scope.find(({ dimension }) => dimension === 'namespace')?.value;
      visible.push({ key: host.key, type: admission.target.type, name: id, namespace });
    }
    return visible.sort((a, b) => a.name.localeCompare(b.name) || (a.namespace ?? '').localeCompare(b.namespace ?? ''));
  }, [records, admission]);
  const { state } = readKindState({
    phase,
    message: readiness.message,
    catalog: { loaded: types !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    read: { error: collection.resources.error, source: collection.source },
    rows: rows.length,
    complete: records !== undefined,
  });
  const refresh = () => {
    void settled(readiness.phase !== 'connected' ? readiness.retry : resourceTypes.error || served === undefined ? resourceTypes.refetch
      : target.error ? target.refetch : collection.resources.refetch);
  };
  const denied = namespaced ? `You do not have permission to list this resource in ${scopeText(scope)}.` : 'You do not have permission to list this resource in this cluster.';
  const message = discoveryErrorMessage(state, denied);
  const viewState: DataViewState = message !== undefined
    ? { kind: 'error', title: state.kind === 'denied' ? 'Access denied' : undefined, message, onRetry: state.kind === 'denied' || state.kind === 'unsupported' || state.kind === 'not-found' ? undefined : refresh }
    : state.kind === 'empty' ? { kind: 'empty', title: 'No instances' } : { kind: state.kind === 'loaded' ? 'ready' : 'loading' };
  const title = served?.displayName ?? 'Resource instances';
  return <DataView
    label={title}
    header={<PageHeader
      title={title}
      path={[{ label: DISCOVERY_NODE.label, onSelect: context.openPage === undefined ? undefined : () => { context.openPage?.({ page: DISCOVERED_RESOURCES }); } }, { label: title }]}
      note={served === undefined ? undefined : `${discoveredAPIVersion(served)} · ${namespaced ? scopeText(scope) : 'Cluster scoped'}`}
      commands={state.kind === 'loaded' || state.kind === 'empty' ? { utility: { id: 'refresh', label: 'Refresh', icon: 'refresh', onSelect: refresh, busy: collection.resources.isFetching || collection.isSyncing } } : undefined}
    />}
    state={viewState}
    table={{ rows, getRowKey: rowKey, columns: namespaced ? namespaceColumns : clusterColumns, lines: 1 }}
    hideFooter={records === undefined}
    footer={{ shown: rows.length, total: { kind: 'exact', value: rows.length }, noun: 'instance', plural: 'instances' }}
  />;
}
