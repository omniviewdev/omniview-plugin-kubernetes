import type { ResourceDeleteTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, useConnectionReadiness, useResolvedResourceTarget, useResourceTypes, useResources, type HostRecord, type QueryScope, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo, useState } from 'react';

import type { KindDetail } from '../definition';
import { resourceDeleteTarget } from '../delete';
import { liveActionRecord, matchesAcquisition } from '../evidence';
import { readFailure, readKindState, type KindFailure, type KindState } from '../state';
import { FIRST_SET, PLUGIN_ID, settled } from '../useKindRows';

// How the page of one object reads it, for every kind, behind this one file: by its namespace (a kind that lives in one) and its name. It is the Pod page's read (`pod/data/usePod.ts`), generalised.
//
// The plugin's catalog declares `name` as a query dimension of every native kind, beside the namespace of a namespaced one, so the resolved target is the object itself: `{ namespace oneOf [ns], name oneOf
// [name] }`, or `{ name oneOf [name] }` for a kind that lives in no namespace, which has no namespace dimension. The plugin has the API server do the narrowing (a `metadata.name` field selector on the LIST
// and on the WATCH), so the source view of a detail tab holds that one record and its cost does not grow with the namespace. The view is live when the type advertises `sourceUpdates`, so an object
// deleted while its page is open leaves the view and the page says so. A single `Get` is not the read: it is one-shot, nothing tells it an object was deleted, and the runtime's curated entry does
// not offer it.

export type KindObjectView = {
  /** The connection and the read, as the lists word them (`readKindState`): `empty` is the object's own complete snapshot, which has no such object. */
  readonly state: KindState;
  /** Set beside an object that is kept: a read failed after the object was shown. Without an object the failure is the `state`. */
  readonly failure: KindFailure | undefined;
  /** The record of the object, once its source view has a complete snapshot and the object is in it. It stays while a refresh runs and after a failure that follows it. */
  readonly record: HostRecord | undefined;
  /** Exact authorized record at a readable boundary, including a finished snapshot. Never a retained replay. */
  readonly readableRecord?: HostRecord | undefined;
  /** Admitted target and catalog revision of `readableRecord`, for version-bound reads on live views or finished snapshots. */
  readonly readableTarget?: ResolvedResourceTarget | undefined;
  /** Original record of this exact, healthy acquisition. A retained record may still be drawn but cannot supply an outlet or launch. */
  readonly currentRecord: HostRecord | undefined;
  /** The admitted acquisition that produced `currentRecord`, for mounted resource tools. */
  readonly currentTarget?: ResolvedResourceTarget | undefined;
  /** Returns the original displayed record while its live witness still holds: the page's `record`. */
  readonly displayedRecord?: (() => HostRecord | undefined) | undefined;
  /** Resolves only while the resource still has its live witness or came from a finished snapshot. */
  readonly deleteTarget?: () => ResourceDeleteTargetV1 | undefined;
  /** The readable publication that admitted the evidence; not the resource's revision. */
  readonly deleteGeneration?: string | undefined;
  /** The page has shown this object and its source has since said it is gone: it was deleted while its page was open. False for an object the page never had, which is not found, and while the read is anything but a complete snapshot without it. */
  readonly deleted: boolean;
  /** The source follows the cluster. */
  readonly live: boolean;
  /** A refresh or a resynchronisation is running on an object that is shown. */
  readonly refreshing: boolean;
  /** Starts the connection. Only the caller decides to call it: a read never connects (plan D4). */
  readonly connect: () => Promise<void>;
  /** Asks again for what failed: the connection check, the catalog, the target, or the collection. */
  readonly retry: () => Promise<void>;
  /** The user's Refresh: the object stays while the collection is refreshed. */
  readonly refresh: () => Promise<void>;
};

export type UseKindObjectOptions = {
  /** The id the plugin is installed under, which the host tells a contribution; `PLUGIN_ID` when absent. */
  readonly pluginID?: string;
  /** The connection to read. Absent while the plugin's connections are on their way, or when it has none: nothing is read. */
  readonly connectionID: string | undefined;
  /** The object's identity, from its route. The namespace is read only for a kind that lives in one (`KindDetail.identity`); nothing is read while a part of the identity is empty. */
  readonly namespace: string | undefined;
  readonly name: string;
};

/** A record is the object when its address says so: the host's identity of the object, not a field of its body. The view holds that one record; the check keeps the page from showing another object should a view ever hold more. */
function isTheObject({ record }: HostRecord, inNamespace: boolean, namespace: string | undefined, name: string): boolean {
  const { address } = record.reference;
  return address.id === name && (!inNamespace || address.scope.some((entry) => entry.dimension === 'namespace' && entry.value === namespace));
}

/**
 * The read chain of the page of one object and nothing else: readiness, the catalog, the resolved target of that one object, then the collection of its source view. It never connects and judges nothing, so what the page
 * reads and what is read ahead of it name the same keys by construction. `useKindObject` is the page that judges what this reads.
 */
export function useKindObjectSource(kind: { readonly type: string; readonly detail: Pick<KindDetail, 'identity'> }, { pluginID = PLUGIN_ID, connectionID, namespace, name }: UseKindObjectOptions) {
  const inNamespace = kind.detail.identity.length === 2;
  const reading = connectionID !== undefined && name !== '' && (!inNamespace || (namespace !== undefined && namespace !== ''));
  const route = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  const readiness = useConnectionReadiness({ pluginID, connectionID: route.connection, enabled: reading });
  const { resourceTypes } = useResourceTypes({ pluginID, route, enabled: reading });
  const served = resourceTypes.data?.find((type) => type.type === kind.type);
  const scope = useMemo<QueryScope>(
    () => [...(inNamespace ? [{ dimension: 'namespace', match: 'oneOf' as const, values: [namespace ?? ''] }] : []), { dimension: 'name', match: 'oneOf' as const, values: [name] }],
    [inNamespace, namespace, name],
  );
  const target = useResolvedResourceTarget({
    pluginID,
    route,
    type: kind.type,
    scope,
    enabled: served !== undefined && reading,
  });
  const admission = target.data;
  const request =
    !reading || !served || admission === undefined
      ? undefined
      : {
          targetId: admission.targetId,
          request: { target: admission.target, pageSize: FIRST_SET },
        };
  const live =
    served?.capabilities.some((capability) => capability.operation === 'sourceUpdates') ?? false;

  const collection = useResources({ pluginID, request, collection: true, live });
  return { inNamespace, reading, readiness, resourceTypes, served, live, target, admission, collection };
}

/**
 * One object of a connection, read through the runtime's fenced hooks only: the catalog, the resolved target of that one object, then the collection of its source view, live when the type
 * advertises it. The collection is the object's own complete snapshot, so an object that is not in it is not there (`empty`), and one that leaves it later is gone.
 */
export function useKindObject(kind: { readonly kind: string; readonly type: string; readonly detail: Pick<KindDetail, 'identity'> }, { pluginID = PLUGIN_ID, connectionID, namespace, name }: UseKindObjectOptions): KindObjectView {
  'use no memo'; // The runtime can retire a live root without changing the record or the query result.
  const { inNamespace, reading, readiness, resourceTypes, served, target, collection } = useKindObjectSource(kind, { pluginID, connectionID, namespace, name });
  const everything = collection.resources.data;
  const connected = readiness.phase === 'connected';
  const records = connected ? everything?.records : undefined;
  const record = useMemo(() => records?.find((host) => isTheObject(host, inNamespace, namespace, name)), [records, inNamespace, namespace, name]);
  // What the page has shown: an object that leaves its source view after it was on this page was deleted, and one that never was there was never found. The memory is of this object alone: a route that moves to another starts it again.
  const identity = `${connectionID ?? ''}\n${namespace ?? ''}\n${name}`;
  const [shown, setShown] = useState<string | undefined>(undefined);
  if (shown !== identity && (record !== undefined || shown !== undefined)) {
    setShown(record === undefined ? undefined : identity);
  }
  const complete = connected && everything !== undefined;

  const { state, failure } = readKindState({
    phase: readiness.phase,
    message: readiness.message,
    catalog: { loaded: resourceTypes.data !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    read: { failure: readFailure(collection.resources.error, collection.source) },
    rows: record === undefined ? 0 : 1,
    complete,
  });

  const { connect, retry: retryConnection } = readiness;
  const refetchCatalog = resourceTypes.refetch;
  const refetchTarget = target.refetch;
  const refetchCollection = collection.resources.refetch;
  const catalogFailed = resourceTypes.error !== null && resourceTypes.error !== undefined;
  const targetFailed = target.error !== null && target.error !== undefined;

  const retry = useCallback(
    async () => settled(async () => {
      if (!connected) {
        return retryConnection();
      }

      if (catalogFailed) {
        return refetchCatalog();
      }

      return targetFailed ? refetchTarget() : refetchCollection();
    }),
    [connected, catalogFailed, targetFailed, retryConnection, refetchCatalog, refetchTarget, refetchCollection],
  );
  const refresh = useCallback(async () => settled(async () => refetchCollection()), [refetchCollection]);
  // A record kept from a view the page left is read again once more (`placeholderData`): that is not a refresh. A source that resynchronises behind it is.
  const refreshing = complete && ((collection.resources.isFetching && !collection.resources.isPlaceholderData) || collection.isSyncing);
  const acquired = target.data;
  const snapshot = collection.acquired?.page;
  // A receipt from another publication cannot authorize the displayed record.
  const publication = snapshot === everything ? snapshot?.view : undefined;
  const admitted =
    record !== undefined &&
    reading &&
    state.kind === 'loaded' &&
    failure === undefined &&
    !collection.isSyncing && !collection.resources.isPlaceholderData &&
    collection.isAcquiredRequestCurrent &&
    collection.isSynced &&
    publication?.readableGeneration !== undefined &&
    publication.readableGeneration === publication.viewGeneration &&
    acquired !== undefined &&
    acquired.target.type === kind.type &&
    acquired.target.route.connection === connectionID &&
    matchesAcquisition(record, acquired)
      ? record
      : undefined;
  // Background fetching leaves the current readable generation intact. Mutations
  // and live outlets still require the fetch to settle.
  const observed = refreshing ? undefined : admitted;
  const readable = admitted !== undefined && admitted.record.representation.id === acquired?.target.representation ? admitted : undefined;
  const currentRecord = collection.isLive ? observed : undefined;
  const displayedRecord = useMemo(() => {
    if (currentRecord === undefined || acquired === undefined || !collection.resources.isSuccess ||
      !served?.capabilities.some((capability) => capability.operation === 'action')) return undefined;
    return () => liveActionRecord(currentRecord, acquired.target.representation, name, inNamespace ? namespace : undefined);
  }, [currentRecord, acquired, collection.resources.isSuccess, served, name, inNamespace, namespace]);
  let deleteTarget: KindObjectView['deleteTarget'];
  if (observed !== undefined && acquired !== undefined && served !== undefined && collection.isSynced && collection.resources.isSuccess) {
    const target = resourceDeleteTarget(observed, acquired, served.capabilities, kind.kind, name, inNamespace ? namespace : undefined);
    if (target !== undefined) {
      if (!collection.isLive) {
        deleteTarget = () => target;
      } else {
        const root = extensionRootOf(observed);
        if (root !== undefined) {
          // The host observes root turnover through the page's `record` (`displayedRecord`), but a Delete-only reader must stay bound to its original root.
          deleteTarget = () => {
            const currentRoot = extensionRootOf(observed);
            return currentRoot !== undefined && (displayedRecord !== undefined || currentRoot === root) ? target : undefined;
          };
        }
      }
    }
  }

  return {
    state,
    failure,
    record,
    readableRecord: readable,
    readableTarget: readable === undefined ? undefined : acquired,
    currentRecord,
    currentTarget: currentRecord === undefined ? undefined : acquired,
    displayedRecord,
    deleteTarget,
    deleteGeneration: deleteTarget === undefined ? undefined : publication?.readableGeneration,
    deleted: state.kind === 'empty' && shown === identity,
    live: collection.isLive,
    refreshing,
    connect,
    retry,
    refresh,
  };
}
