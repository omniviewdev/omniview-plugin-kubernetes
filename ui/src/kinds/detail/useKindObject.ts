import type { ResourceDeleteTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, useBinding, useConnectionReadiness, useResolvedResourceTarget, useResourceTypes, type HostRecord, type ObjectBinding, type QueryScope, type ResolvedResourceTarget } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useMemo, useState } from 'react';

import { useFreshAnswer } from '../../graphRefresh';
import type { KindDetail } from '../definition';
import { resourceDeleteTarget } from '../delete';
import { liveActionRecord, matchesAcquisition } from '../evidence';
import { readKindState, stateFailure, type KindFailure, type KindState } from '../state';
import { PLUGIN_ID, settled } from '../useKindRows';

// How the page of one object reads it, for every kind, behind this one file: by its namespace (a kind that lives in one) and its name. It is the Pod page's read (`pod/data/usePod.ts`), generalised.
//
// The page names the object by an `object` binding: its address (the provider and authority of the target the catalog resolves for the object, the type, the namespace of a kind that lives in one, and the name).
// The host reads the collection that holds the one object (the plugin has the API server do the narrowing: a `metadata.name` field selector on the LIST and on the WATCH, or a list that is already open in the
// same window), and answers the one record or none. The host follows it when the plugin can follow the collection (`updates: ifSupported` is what an object binding always reads), so an object deleted while its page
// is open is told `not-found` and the page says so; `freshness` says whether it is followed, and a binding that is not is the cluster's word as of its last read. The page names no incarnation: it does not know one.
//
// What the host took back (a denial, or the object gone) is never drawn again until the host delivers again (`useFreshAnswer`: the runtime keeps a binding's data through those states).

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
  /** The host keeps the object current: the binding is ready and says it is followed. */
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
 * The read chain of the page of one object and nothing else: readiness, the catalog, the resolved target of that one object, then the binding of the object. It never connects and judges nothing, so what the page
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
  // The address names the object by what the resolved target says of its provider and authority, which the host checks against the route's own when it opens the binding. It is held by what it says, not by the object of the admission.
  const provider = admission?.target.provider;
  const authority = admission?.target.authority;
  const objectBinding = useMemo<ObjectBinding | undefined>(
    () => (!reading || !served || provider === undefined || authority === undefined
      ? undefined
      : {
        source: 'object',
        plugin: pluginID,
        subject: {
          route,
          reference: { address: { provider, authority, type: kind.type, scope: inNamespace ? [{ dimension: 'namespace', value: namespace ?? '' }] : [], id: name } },
        },
      }),
    [reading, served, provider, authority, pluginID, route, kind.type, inNamespace, namespace, name],
  );
  const object = useBinding(objectBinding);
  return { inNamespace, reading, readiness, resourceTypes, served, target, admission, binding: objectBinding, object };
}

/**
 * One object of a connection, read through the runtime's fenced hooks only: the catalog, the resolved target of that one object, then the binding of the object. The host says the object is not there (`empty`) when
 * its own read of the collection is complete and has no such object, and says so again when one that was there leaves it: the page's `deleted`.
 */
export function useKindObject(kind: { readonly kind: string; readonly type: string; readonly detail: Pick<KindDetail, 'identity'> }, { pluginID = PLUGIN_ID, connectionID, namespace, name }: UseKindObjectOptions): KindObjectView {
  'use no memo'; // The runtime can retire a live root without changing the record or the query result.
  const { inNamespace, reading, readiness, resourceTypes, served, target, binding, object } = useKindObjectSource(kind, { pluginID, connectionID, namespace, name });
  const connected = readiness.phase === 'connected';
  // The runtime keeps a binding's data through a denial, an object that is gone and an object made again, so what the host took back is drawn again only by a delivery that follows it.
  const bindingKey = binding === undefined ? '' : JSON.stringify(binding.subject);
  const { answer, state: bound } = useFreshAnswer(bindingKey, object.data, object.state, object.generation);
  const record = connected && answer !== undefined && isTheObject(answer, inNamespace, namespace, name) ? answer : undefined;
  // What the page has shown: an object that leaves its source view after it was on this page was deleted, and one that never was there was never found. The memory is of this object alone: a route that moves to another starts it again.
  const identity = `${connectionID ?? ''}\n${namespace ?? ''}\n${name}`;
  const [shown, setShown] = useState<string | undefined>(undefined);
  if (shown !== identity && (record !== undefined || shown !== undefined)) {
    setShown(record === undefined ? undefined : identity);
  }
  // The host's own word that there is no such object (`not-found`), or a ready answer with none, is the object's own complete read; a binding still on its way says nothing.
  const complete = connected && (record !== undefined || bound.phase === 'ready' || bound.phase === 'not-found');

  const { state, failure } = readKindState({
    phase: readiness.phase,
    message: readiness.message,
    catalog: { loaded: resourceTypes.data !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    // An object that is gone is no failure: it is `empty`, or `deleted` once the page has shown it.
    read: { failure: bound.phase === 'not-found' ? undefined : stateFailure(bound) },
    rows: record === undefined ? 0 : 1,
    complete,
  });

  const { connect, retry: retryConnection } = readiness;
  const refetchCatalog = resourceTypes.refetch;
  const refetchTarget = target.refetch;
  const refetchObject = object.refresh;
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

      return targetFailed ? refetchTarget() : refetchObject();
    }),
    [connected, catalogFailed, targetFailed, retryConnection, refetchCatalog, refetchTarget, refetchObject],
  );
  // The page's own Refresh asks the host to read the object again, which the host tells as `loading` over the record it holds. A `loading` the page did not ask for is a reset or a resynchronisation, which the state alone cannot tell
  // from it, so only the one the page asked for (on the delivery it asked at) leaves the record readable: the answer it keeps is the one the host last vouched for.
  const [rereading, setRereading] = useState<{ readonly generation: number; readonly loading: boolean } | undefined>(undefined);
  if (rereading !== undefined) {
    if (rereading.generation !== object.generation || (rereading.loading && bound.phase !== 'loading')) {
      setRereading(undefined);
    } else if (!rereading.loading && bound.phase === 'loading') {
      setRereading({ generation: rereading.generation, loading: true });
    }
  }

  const quiet = rereading !== undefined && rereading.generation === object.generation && bound.phase === 'loading' && record !== undefined;
  const generation = object.generation;
  const refresh = useCallback(async () => settled(async () => {
    setRereading({ generation, loading: false });
    return refetchObject();
  }), [refetchObject, generation]);
  // The host reads the object again behind the one that is shown.
  const refreshing = complete && record !== undefined && bound.phase === 'loading';
  const acquired = target.data;
  // The host vouches for the record now: the binding is `ready` on a delivery that is not one it took back. The delivery is what the evidence of a Delete is of.
  const delivery = bound.phase === 'ready' ? String(object.generation) : undefined;
  const followed = bound.phase === 'ready' && bound.freshness === 'live';
  const admitted =
    record !== undefined &&
    reading &&
    state.kind === 'loaded' &&
    failure === undefined &&
    (delivery !== undefined || quiet) &&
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
  const currentRecord = followed ? observed : undefined;
  const displayedRecord = useMemo(() => {
    if (currentRecord === undefined || acquired === undefined ||
      !served?.capabilities.some((capability) => capability.operation === 'action')) return undefined;
    return () => liveActionRecord(currentRecord, acquired.target.representation, name, inNamespace ? namespace : undefined);
  }, [currentRecord, acquired, served, name, inNamespace, namespace]);
  let deleteTarget: KindObjectView['deleteTarget'];
  if (observed !== undefined && acquired !== undefined && served !== undefined) {
    const target = resourceDeleteTarget(observed, acquired, served.capabilities, kind.kind, name, inNamespace ? namespace : undefined);
    if (target !== undefined) {
      if (!followed) {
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
    deleteGeneration: deleteTarget === undefined ? undefined : delivery,
    deleted: state.kind === 'empty' && shown === identity,
    live: followed,
    refreshing,
    connect,
    retry,
    refresh,
  };
}
