import { DataView, Link, PageHeader, ResourceGlyph, Status, type DataTableColumn, type DataViewState } from '@omniviewdev/kit';
import { parseAppError, resourceVisualKey, useResolvedResourceTarget, useResources } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useMemo, useRef } from 'react';

import type { CustomPageContextV1 } from '../contract/v1';
import cells from '../kinds/cells.module.css';
import { GENERIC_TILE, typeKeyOf } from '../kinds/definition';
import { matchesAcquisition } from '../kinds/delete';
import { readKindState } from '../kinds/state';
import { FIRST_SET, settled } from '../kinds/useKindRows';
import { useRecordOpen } from '../landing/organization/recent';
import { ALL_NAMESPACES, isNamespaced, scopeConstraint, scopeText } from '../sidebar/scope';
import { useNamespaceScope } from '../sidebar/useNamespaceScope';

import { DISCOVERED_RESOURCE, DISCOVERED_RESOURCES, DISCOVERY_NODE, discoveredAPIVersion, discoveryErrorMessage, useDiscoveryCatalog } from './catalog';
import { discoveredStatus, type DiscoveredStatus } from './status';

type Instance = {
  key: string;
  type: string;
  name: string;
  namespace: string | undefined;
  addressKey: string;
  state: DiscoveredStatus | undefined;
};
const NO_ROWS: readonly never[] = [];
const instanceName: DataTableColumn<Instance> = {
  id: 'name', header: 'Name', fit: 'id', lead: 28, text: (row) => row.name,
  cell: ({ name, namespace, type, addressKey }) => (
    <div className={cells.identity}>
      <ResourceGlyph visual={resourceVisualKey(addressKey)} type={typeKeyOf({ type })} fallback={GENERIC_TILE.icon} tone={GENERIC_TILE.tone} />
      <div className={cells.name}><Link to={{ page: DISCOVERED_RESOURCE, params: { type, name, ...(namespace === undefined ? {} : { namespace }) } }} mono>{name}</Link></div>
    </div>
  ),
};
const instanceStatus: DataTableColumn<Instance> = {
  id: 'status', header: 'Status', fit: 'fixed', width: 104,
  cell: ({ state }) => state === undefined ? null : <Status role={state.role}>{state.label}</Status>,
};
const clusterColumns = [instanceName, instanceStatus];
const namespaceColumns = [instanceName, { id: 'namespace', header: 'Namespace', fit: 'flex', cell: (row) => row.namespace, text: (row) => row.namespace ?? '' }, instanceStatus] satisfies readonly DataTableColumn<Instance>[];
const rowKey = (row: Instance) => row.key;

export function Instances({ context }: { readonly context: CustomPageContextV1 }) {
  const { plugin, scope: selection } = context;
  useRecordOpen(context);
  const { access, readiness, phase, resourceTypes, types, served } = useDiscoveryCatalog(context);
  const scope = useNamespaceScope(selection) ?? ALL_NAMESPACES;
  const namespaced = served !== undefined && isNamespaced(served);
  const constraint = useMemo(() => namespaced ? scopeConstraint(scope) : undefined, [namespaced, scope]);
  const type = served?.type ?? '';
  const representation = served?.modelRepresentation;
  const resolution = useMemo(() => ({
    pluginID: plugin, route: access, type, representation, scope: constraint, enabled: representation !== undefined,
  }), [plugin, access, type, representation, constraint]);
  const target = useResolvedResourceTarget(resolution);
  const { refetch: resolveAgain } = target;
  // Browsing admits only the model representation. Opening one object starts a separate, exact read.
  const admission = representation !== undefined && target.data?.target.representation === representation ? target.data : undefined;
  const request = admission === undefined ? undefined : { targetId: admission.targetId, request: { target: admission.target, pageSize: FIRST_SET } };
  const collection = useResources({ pluginID: plugin, request, collection: true, live: false });
  const snapshot = collection.resources.data;
  const readError = collection.resources.error ?? collection.source?.error;
  const publication = snapshot === collection.acquired?.page ? collection.view : undefined;
  const readable = admission !== undefined && collection.isAcquiredRequestCurrent && collection.isSynced &&
    publication?.readableGeneration !== undefined && publication.readableGeneration === publication.viewGeneration && readError == null;
  const records = readable ? snapshot?.records : undefined;
  const observed = useMemo(() => {
    if (records === undefined || admission === undefined) return undefined;
    if (records.length === 0) return NO_ROWS;
    const visible: Instance[] = [];
    for (const host of records) {
      if (!matchesAcquisition(host, admission) || host.record.representation.id !== admission.target.representation) return undefined;
      const { id, scope } = host.record.reference.address;
      const namespace = scope.find(({ dimension }) => dimension === 'namespace')?.value;
      visible.push({ key: host.key, type: admission.target.type, name: id, namespace, addressKey: host.addressKey, state: discoveredStatus(host.record.body) });
    }
    return visible.sort((a, b) => a.name.localeCompare(b.name) || (a.namespace ?? '').localeCompare(b.namespace ?? ''));
  }, [records, admission]);
  const bindingChanged = admission !== undefined && (
    (records !== undefined && observed === undefined) ||
    (readError != null && parseAppError(readError).code === 'RESET_REQUIRED')
  );
  const recovery = useRef<typeof resolution | undefined>(undefined);
  useEffect(() => {
    // A stale binding can be rejected at open or rebound behind its old target
    // ID. Resolve once for this request; a new target ID alone must not retry.
    if (recovery.current !== resolution || observed !== undefined) recovery.current = undefined;
    if (bindingChanged && recovery.current !== resolution) {
      recovery.current = resolution;
      void settled(resolveAgain);
    }
  }, [bindingChanged, observed, resolution, resolveAgain]);
  const rows = observed ?? NO_ROWS;
  const complete = observed !== undefined && publication?.coverage?.enumeration === 'exhausted';
  const incomplete = observed !== undefined && !complete;
  const { state } = readKindState({
    phase,
    message: readiness.message,
    catalog: { loaded: types !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    read: { error: collection.resources.error, source: collection.source },
    rows: rows.length,
    complete,
  });
  const refresh = () => {
    void settled(readiness.phase !== 'connected' ? readiness.retry : resourceTypes.error || served === undefined ? resourceTypes.refetch
      : bindingChanged || target.error ? resolveAgain : collection.resources.refetch);
  };
  const denied = namespaced ? `You do not have permission to list this resource in ${scopeText(scope)}.` : 'You do not have permission to list this resource in this cluster.';
  const message = discoveryErrorMessage(state, denied);
  const viewState: DataViewState = message !== undefined
    ? { kind: 'error', title: state.kind === 'denied' ? 'Access denied' : undefined, message, onRetry: state.kind === 'denied' || state.kind === 'unsupported' || state.kind === 'not-found' ? undefined : refresh }
    : bindingChanged ? { kind: 'error', title: 'Inventory changed', message: 'The resource list has changed. Try loading it again.', onRetry: refresh }
      : incomplete && rows.length === 0 ? { kind: 'error', title: 'Inventory incomplete', message: 'No instances could be verified.', onRetry: refresh }
        : state.kind === 'empty' ? { kind: 'empty', title: 'No instances' } : { kind: state.kind === 'loaded' ? 'ready' : 'loading' };
  const title = served?.displayName ?? 'Resource instances';
  return <DataView
    label={title}
    header={<PageHeader
      title={title}
      tile={served === undefined ? GENERIC_TILE : { ...GENERIC_TILE, type: typeKeyOf(served) }}
      path={[{ label: DISCOVERY_NODE.label, onSelect: context.openPage === undefined ? undefined : () => { context.openPage?.({ page: DISCOVERED_RESOURCES }); } }, { label: title }]}
      note={served === undefined ? undefined : `${discoveredAPIVersion(served)} · ${namespaced ? scopeText(scope) : 'Cluster scoped'}`}
      commands={state.kind === 'loaded' || state.kind === 'empty' ? { utility: { id: 'refresh', label: 'Refresh', icon: 'refresh', onSelect: refresh, busy: collection.resources.isFetching || collection.isSyncing } } : undefined}
    />}
    state={viewState}
    table={{ rows, getRowKey: rowKey, columns: namespaced ? namespaceColumns : clusterColumns, lines: 1, rowGlyph: 20, rowsAreImmutable: true }}
    hideFooter={observed === undefined}
    footer={{
      shown: rows.length, total: complete ? { kind: 'exact', value: rows.length } : { kind: 'unknown' },
      noun: 'instance', plural: 'instances',
    }}
  />;
}
