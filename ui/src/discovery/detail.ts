import { compactAge, useAge } from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';

import { connectionFace, namespacesFace } from '../connection';
import type { ContextV1, DetailPageV1, DetailPageViewV1, DetailSource } from '../contract/v1';
import { EDITOR_TAB, useDetailEditor } from '../kinds/detail/editor/useDetailEditor';
import { detailState } from '../kinds/detail/useKindDetailPage';
import { useKindObject } from '../kinds/detail/useKindObject';
import { readKindState } from '../kinds/state';
import { settled } from '../kinds/useKindRows';
import { isNamespaced } from '../sidebar/scope';

import { DISCOVERED_RESOURCE, DISCOVERED_RESOURCES, DISCOVERY_NODE, discoveredAPIVersion, useDiscoveryCatalog } from './catalog';
import { discoveredStatus } from './status';

const namespacedIdentity = { identity: ['namespace', 'name'] } as const;
const clusterIdentity = { identity: ['name'] } as const;

function useDiscoveredResource(context: ContextV1): DetailPageViewV1 {
  const { plugin, route } = context;
  const { name = '', namespace, type = '' } = route.params;
  const { connection, connectionID, readiness, phase, connectionError, resourceTypes, types, served } = useDiscoveryCatalog(context);
  const namespaced = served !== undefined && isNamespaced(served);
  // The catalog owns scope. An incomplete or contradictory route never reads another object.
  const valid = name !== '' && (namespaced ? !!namespace : namespace === undefined);
  const kind = served?.displayName ?? 'Resource';
  const object = useKindObject({ type, kind, detail: namespaced ? namespacedIdentity : clusterIdentity }, {
    pluginID: plugin,
    connectionID: served !== undefined && valid ? connectionID : undefined,
    namespace,
    name,
  });
  const catalog = readKindState({
    phase,
    message: readiness.message,
    catalog: { loaded: types !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: undefined },
    read: { error: undefined, source: undefined },
    rows: 0,
    complete: false,
  });
  const retryCatalog = () => settled(readiness.phase === 'connected' ? resourceTypes.refetch : readiness.retry);
  const words = { kind, plural: 'this resource type', name, namespace };
  // If catalog access fails, the disabled object read cannot carry that denial.
  const observed = served === undefined ? { ...object, ...catalog, retry: retryCatalog } : object;
  const state = connectionError !== undefined
    ? { kind: 'failed' as const, message: connectionError, retry: () => { void retryCatalog(); } }
    : served !== undefined && !valid
      ? { kind: 'not-found' as const, message: 'The resource address does not match its scope.' }
      : detailState(observed, words);
  const record = object.readableRecord;
  const body = record?.record.body;
  const metadata = body?.kind === 'map' ? body.value.metadata : undefined;
  const created = metadata?.kind === 'map' ? metadata.value.creationTimestamp : undefined;
  const age = useAge(created?.kind === 'string' || created?.kind === 'timestamp' ? created.value : undefined, compactAge);
  const source: DetailSource = {
    state,
    view: served !== undefined && state.kind === 'ready' ? {
      facts: [{ text: kind }, { text: discoveredAPIVersion(served) }, ...(namespace === undefined ? [] : [{ text: namespace }]), ...(age === undefined || age === '' ? [] : [{ text: age }])],
      state: discoveredStatus(body),
      visual: record === undefined ? undefined : resourceVisualKey(record.addressKey),
      tabs: {},
    } : undefined,
    refreshing: object.refreshing,
    refresh: served === undefined ? retryCatalog : object.refresh,
  };
  return {
    scope: [connectionFace(connection), ...(namespaced && namespace !== undefined ? [namespacesFace(namespace)] : [])],
    resourceReference: source.view === undefined ? undefined : record?.record.reference,
    ...useDetailEditor(source, observed, { kind, type, name, namespace: namespace ?? '' }, context, connectionID,
      served !== undefined && valid && route.page === DISCOVERED_RESOURCE && connectionID !== undefined),
  };
}

export const discoveryResourcePage = {
  kind: 'detail',
  reviewResourceType: { param: 'type' },
  definition: {
    kind: 'Resource',
    tile: { icon: DISCOVERY_NODE.icon },
    identity: { name: 'name', facets: ['namespace', 'type'] },
    list: { page: DISCOVERED_RESOURCES, label: DISCOVERY_NODE.label },
    tabs: [EDITOR_TAB],
    tabPoints: [],
  },
  usePage: useDiscoveredResource,
} satisfies DetailPageV1;
