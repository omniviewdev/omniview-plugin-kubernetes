import type { ResourceDeleteTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, useBinding, useConnectionReadiness, useResolvedResourceTarget, useResourceTypes, type DataState, type HostRecord, type QueryScope, type ResolvedResourceTarget, type ResourcesBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useFreshAnswer } from '../../graphRefresh';
import type { KindDetail } from '../definition';
import { resourceDeleteTarget } from '../delete';
import { liveActionRecord, matchesAcquisition } from '../evidence';
import { readKindState, stateFailure, type KindFailure, type KindState } from '../state';
import { authorityIssue, PLUGIN_ID, settled } from '../useKindRows';

// How the page of one object reads it, for every kind, behind this one file: by its namespace (a kind that lives in one) and its name. It is the Pod page's read (`pod/data/usePod.ts`), generalised.
//
// The page names the object by a `resources` binding of the collection of that one name: the type, the namespace of a kind that lives in one, and the `name` selector, which the host hands to the provider and the plugin has the
// API server narrow (a `metadata.name` field selector on the LIST and on the WATCH). An `object` binding is not used: the host admits the whole collection that holds an object (`objectScope` makes the selection-only `name`
// dimension unrestricted), so it would list the namespace, and it is no read for a person who may get one object and not list. The host follows the collection when the plugin can (`freshness` says whether it does), so an object
// deleted while its page is open leaves the snapshot and the page says so.
//
// A person may `get` an object and not `list` its kind, and the host's follow needs the list. When that binding is refused the same collection of one is asked for without following it (`updates: 'none'`), which the plugin answers
// with a GET of the name. Such an object does not change on the page by itself (`unfollowed`): only Refresh reads it again, and it tries the followed binding too. There is no witness for it, and the host reads the stored object again before any write.
//
// What the host took back (a denial) is never drawn again until the host delivers again (`useFreshAnswer`: the runtime keeps a binding's data through those states), and neither is what a denial of the catalog or of the target
// withdrew. The records of the view carry the label the host opened it with (`HostRecord.targetId`), which is the label of the acquisition: the id of the resolution that admitted the target is another one.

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
  /** The types the connection's catalog lists, once it is read: what says whether a kind exists there. */
  readonly catalog: ReadonlyArray<{ readonly type: string }> | undefined;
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
  /** The host took the object back (a denial of the read, of the catalog or of the target), and has not answered since: nothing of it is held, and a draft made of it is not to be kept. An object that is gone is `deleted`, which is a complete read without it. */
  readonly withdrawn: boolean;
  /** The person may not list the kind: the object is read by its name alone, and the page does not follow what changes it. */
  readonly unfollowed: boolean;
  /** A Refresh of an `unfollowed` object was answered and nothing has been read since: the host reads a source at most once in a few seconds and answers in between as if it had. */
  readonly unread: boolean;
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
  const connection = route.connection;
  // The binding names no provider and no authority: the host resolves the target itself, and the name is part of its scope.
  const objectBinding = useMemo<ResourcesBinding | undefined>(
    () => (!reading || !served ? undefined : { source: 'resources', plugin: pluginID, connection, type: kind.type, scope }),
    [reading, served, pluginID, connection, kind.type, scope],
  );
  const followKey = objectBinding === undefined ? '' : JSON.stringify(objectBinding);
  const [refused, setRefused] = useState<{ readonly key: string; readonly generation: number } | undefined>(undefined);
  const unfollowed = objectBinding !== undefined && refused?.key === followKey;
  const onceBinding = useMemo<ResourcesBinding | undefined>(() => (unfollowed ? { ...objectBinding, updates: 'none' } : undefined), [unfollowed, objectBinding]);
  const once = useBinding(onceBinding);
  const follow = useBinding(objectBinding);
  const { phase, error } = follow.state;
  if (phase === 'denied' && error?.code !== 'UNAUTHORIZED') {
    if (refused?.key !== followKey) setRefused({ key: followKey, generation: follow.generation });
  } else if (refused !== undefined && phase === 'ready' && follow.generation > refused.generation) {
    // As for any withdrawal (`useFreshAnswer`), only a new delivery ends it.
    setRefused(undefined);
  }

  const object = unfollowed ? once : follow;
  const refreshOnce = once.refresh;
  const refreshFollow = follow.refresh;
  // The followed binding is tried again with the person's Refresh, so that a right given meanwhile takes effect. What it answers is in its state.
  const refresh = useCallback(() => {
    if (!unfollowed) return refreshFollow();
    void Promise.resolve(refreshFollow()).catch(() => undefined);
    return refreshOnce();
  }, [unfollowed, refreshFollow, refreshOnce]);
  return { inNamespace, reading, readiness, resourceTypes, served, target, admission, binding: onceBinding ?? objectBinding, object, refresh, unfollowed };
}

const NO_RECORDS: readonly HostRecord[] = [];

/** How long after the host answers a Refresh a read may still begin to be told, before the page says that nothing was read. The host tells no time for this. */
const UNREAD_AFTER_MS = 500;

/**
 * What a refusal of the catalog or of the target took back (a denial of the chain that admitted the read, whatever the binding still says: the runtime keeps the last catalog and target beside the error of a read again, and the binding
 * stays `ready` on the delivery it had). It ends on a delivery of the binding (`generation` past the one the refusal saw, on a `ready` binding) and on nothing else: an answer to a request to read again says only that the host took the request,
 * and the host answers one it throttled without reading. An equal answer delivers nothing while the binding is steadily `ready`, so when the chain recovers the page asks the host to read again, which tells `loading` and then a fresh answer,
 * equal or not (`BindingResult.generation`). A request that resolves with the binding not seen to leave `ready` read nothing, and one the host rejects failed: the page then says it is stalled, and Retry asks again.
 */
type ChainLatch = {
  readonly binding: string;
  /** Which refusal this is: a read that began under an earlier one ends nothing of a later one. */
  readonly id: number;
  /** Which request of the refusal's recovery this is. */
  readonly attempt: number;
  /** The delivery the binding was at when the chain was refused. */
  readonly generation: number;
  /** `refused`: the chain still is. `asking`: it is not, and the page has asked the host to read the object again. `stalled`: that request read nothing or was rejected. */
  readonly step: 'refused' | 'asking' | 'stalled';
  /** The binding was seen to leave `ready` since the request: the host is reading, and a delivery follows. */
  readonly left: boolean;
};

/**
 * One object of a connection, read through the runtime's fenced hooks only: the catalog, the resolved target of that one object, then the binding of the object. The host says the object is not there (`empty`) when
 * its own read of the collection is complete and has no such object, and says so again when one that was there leaves it: the page's `deleted`.
 */
export function useKindObject(kind: { readonly kind: string; readonly type: string; readonly detail: Pick<KindDetail, 'identity'> }, { pluginID = PLUGIN_ID, connectionID, namespace, name }: UseKindObjectOptions): KindObjectView {
  'use no memo'; // The runtime can retire a live root without changing the record or the query result.
  const { inNamespace, reading, readiness, resourceTypes, served, target, binding, object, refresh: refetchObject, unfollowed } = useKindObjectSource(kind, { pluginID, connectionID, namespace, name });
  const connected = readiness.phase === 'connected';
  // The runtime keeps a binding's data through a denial, an object that is gone and an object made again, so what the host took back is drawn again only by a delivery that follows it.
  const bindingKey = binding === undefined ? '' : JSON.stringify(binding);
  const { answer: delivered, state: freshState, withdrawn: bindingWithdrawn } = useFreshAnswer(bindingKey, object.data, object.state, object.generation);
  const chainRefused = authorityIssue(resourceTypes.error) !== undefined || authorityIssue(target.error) !== undefined;
  const [chain, setChain] = useState<ChainLatch | undefined>(undefined);
  const [refusals, setRefusals] = useState(0);
  const latch = chain?.binding === bindingKey ? chain : undefined;
  if (chainRefused) {
    if (latch === undefined || latch.step !== 'refused') {
      setChain({ binding: bindingKey, id: refusals + 1, attempt: 0, generation: latch?.generation ?? object.generation, step: 'refused', left: false });
      setRefusals(refusals + 1);
    }
  } else if (latch !== undefined) {
    if (object.state.phase === 'ready' && object.generation > latch.generation) {
      setChain(undefined);
    } else if (latch.step === 'refused') {
      setChain({ ...latch, attempt: latch.attempt + 1, step: 'asking', left: false });
    } else if (latch.step === 'asking' && !latch.left && object.state.phase !== 'ready') {
      setChain({ ...latch, left: true });
    }
  } else if (chain !== undefined) {
    setChain(undefined);
  }

  const withdrawn = bindingWithdrawn || latch !== undefined;
  const answer = latch === undefined ? delivered : undefined;
  const bound: DataState = latch !== undefined && freshState.phase === 'ready' ? { ...freshState, phase: 'loading' } : freshState;
  const records = answer ?? NO_RECORDS;
  const record = useMemo(() => (connected ? records.find((host) => isTheObject(host, inNamespace, namespace, name)) : undefined), [connected, records, inNamespace, namespace, name]);
  // What the page has shown: an object that leaves its source view after it was on this page was deleted, and one that never was there was never found. The memory is of this object alone: a route that moves to another starts it again.
  // It holds under one authority: the host issues another when the connection is started again, which may reach another cluster, and nothing shown before says that this one had the object.
  const identity = `${connectionID ?? ''}\n${namespace ?? ''}\n${name}`;
  const authority = record?.record.reference.address.authority;
  const [shown, setShown] = useState<{ readonly identity: string; readonly authority: string } | undefined>(undefined);
  if (authority !== undefined) {
    if (shown?.identity !== identity || shown.authority !== authority) setShown({ identity, authority });
  } else if (shown !== undefined && shown.identity !== identity) {
    setShown(undefined);
  }
  // The host's own word that there is no such object (`not-found`), or a ready answer with none, is the object's own complete read; a binding still on its way says nothing.
  const complete = connected && (record !== undefined || bound.phase === 'ready' || bound.phase === 'not-found');

  const { state, failure } = readKindState({
    phase: readiness.phase,
    message: readiness.message,
    catalog: { loaded: resourceTypes.data !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    // An object that is gone is no failure: it is `empty`, or `deleted` once the page has shown it. The refusal of the catalog or of the target is already in `bound`, whatever the runtime kept beside it.
    read: { failure: latch?.step === 'stalled' ? { kind: 'failed' } : bound.phase === 'not-found' ? undefined : stateFailure(bound) },
    rows: record === undefined ? 0 : 1,
    complete,
  });

  const { connect, retry: retryConnection } = readiness;
  const refetchCatalog = resourceTypes.refetch;
  const refetchTarget = target.refetch;
  const catalogFailed = resourceTypes.error !== null && resourceTypes.error !== undefined;
  const targetFailed = target.error !== null && target.error !== undefined;

  // The chain has recovered and the binding has said nothing new: the host is asked to read the object again. Its answer to the request ends nothing (a delivery does); one that came with the binding not seen to leave `ready`, or a rejection, says the page is stalled.
  const readAgain = useCallback(async (id: number, attempt: number) => {
    const ofRequest = (held: ChainLatch | undefined) => held?.id === id && held.attempt === attempt;
    try {
      await refetchObject();
    } catch {
      setChain((held) => (held !== undefined && ofRequest(held) ? { ...held, step: 'stalled' } : held));
      return;
    }

    setChain((held) => (held !== undefined && ofRequest(held) && held.step === 'asking' && !held.left ? { ...held, step: 'stalled' } : held));
  }, [refetchObject]);
  const asking = useRef('');
  const requestKey = latch === undefined ? '' : `${latch.id}.${latch.attempt}`;
  const requested = latch?.step === 'asking';
  const requestID = latch?.id;
  const requestAttempt = latch?.attempt;
  useEffect(() => {
    if (requested && requestID !== undefined && requestAttempt !== undefined && asking.current !== requestKey) {
      asking.current = requestKey;
      void readAgain(requestID, requestAttempt);
    }
  }, [requested, requestKey, requestID, requestAttempt, readAgain]);

  const retry = useCallback(
    async () => settled(async () => {
      if (!connected) {
        return retryConnection();
      }

      if (catalogFailed) {
        return refetchCatalog();
      }

      if (targetFailed) {
        return refetchTarget();
      }

      if (latch?.step === 'stalled') {
        const next: ChainLatch = { ...latch, attempt: latch.attempt + 1, step: 'asking', left: false };
        asking.current = `${next.id}.${next.attempt}`;
        setChain(next);
        return readAgain(next.id, next.attempt);
      }

      return refetchObject();
    }),
    [connected, catalogFailed, targetFailed, latch, retryConnection, refetchCatalog, refetchTarget, refetchObject, readAgain],
  );
  // The page's own Refresh asks the host to read the object again, which the host tells as `loading` over the record it holds. A `loading` the page did not ask for is a reset or a resynchronisation, which the state alone cannot tell
  // from it, so only the one the page asked for (on the delivery it asked at) leaves the record readable: the answer it keeps is the one the host last vouched for.
  // The mark is of one binding, on one delivery, and of a Refresh asked while the binding was `ready`. What correlates a `loading` with it is that the binding was seen to leave `ready` after the request: a resolved `refresh()` is no proof
  // of a read (the host answers a Refresh it throttled, and reads nothing). A Refresh that the host rejects, or that resolves with the binding not seen to leave `ready`, leaves nothing armed, and a `loading` that comes later, like one
  // that comes with no Refresh, waits for a delivery.
  const [rereading, setRereading] = useState<{ readonly binding: string; readonly generation: number; readonly loading: boolean } | undefined>(undefined);
  if (rereading !== undefined) {
    if (rereading.binding !== bindingKey || rereading.generation !== object.generation || (rereading.loading && bound.phase !== 'loading')) {
      setRereading(undefined);
    } else if (!rereading.loading && bound.phase === 'loading') {
      setRereading({ ...rereading, loading: true });
    }
  }

  const quiet = rereading !== undefined && rereading.loading && rereading.binding === bindingKey && rereading.generation === object.generation && bound.phase === 'loading' && record !== undefined;
  const generation = object.generation;
  const phase = bound.phase;
  // A Refresh that was answered on this delivery and has not been seen to read: neither a `loading` nor another delivery since.
  const [answered, setAnswered] = useState<{ readonly binding: string; readonly generation: number } | undefined>(undefined);
  if (answered !== undefined && (answered.binding !== bindingKey || answered.generation !== object.generation || bound.phase !== 'ready')) {
    setAnswered(undefined);
  }

  // The host's events may come a moment after its answer: nothing is said of the answer before that moment is over.
  const [quietlyAnswered, setQuietlyAnswered] = useState<typeof answered>(undefined);
  useEffect(() => {
    if (answered === undefined) return undefined;
    const moment = setTimeout(() => setQuietlyAnswered(answered), UNREAD_AFTER_MS);
    return () => clearTimeout(moment);
  }, [answered]);
  const refresh = useCallback(async () => settled(async () => {
    setRereading(phase === 'ready' ? { binding: bindingKey, generation, loading: false } : undefined);
    try {
      await refetchObject();
    } catch (error: unknown) {
      setRereading((held) => (held === undefined || held.binding !== bindingKey || held.generation !== generation ? held : undefined));
      throw error;
    }

    setRereading((held) => (held === undefined || held.binding !== bindingKey || held.generation !== generation ? held : held.loading ? held : undefined));
    if (phase === 'ready') setAnswered({ binding: bindingKey, generation });
  }), [refetchObject, generation, bindingKey, phase]);
  // The host reads the object again behind the one that is shown.
  const refreshing = complete && record !== undefined && bound.phase === 'loading';
  // The acquisition is the resolved target, with the label of the view the host opened (the records' `targetId`): the id of the resolution is another one, and what the evidence is checked against is the label that the host delivered.
  const resolved = target.data;
  const label = record?.targetId;
  const acquired = useMemo<ResolvedResourceTarget | undefined>(() => (resolved === undefined || label === undefined ? undefined : { ...resolved, targetId: label }), [resolved, label]);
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
  const currentRecord = followed || unfollowed ? observed : undefined;
  const displayedRecord = useMemo(() => {
    if (currentRecord === undefined || acquired === undefined ||
      !served?.capabilities.some((capability) => capability.operation === 'action')) return undefined;
    return () => liveActionRecord(currentRecord, acquired.target.representation, name, inNamespace ? namespace : undefined, !unfollowed);
  }, [currentRecord, acquired, served, name, inNamespace, namespace, unfollowed]);
  let deleteTarget: KindObjectView['deleteTarget'];
  // A type the host follows publishes a witness for each member it holds and takes it back when the member leaves. The state cannot tell a following source that the host degraded (its byte budget) from one that finished, so such a type is asked
  // for the witness whatever the freshness says: where there is none the member is not known to be there.
  const watchBacked = served?.capabilities.some((capability) => capability.operation === 'sourceUpdates') === true;
  if (observed !== undefined && acquired !== undefined && served !== undefined) {
    const target = resourceDeleteTarget(observed, acquired, served.capabilities, kind.kind, name, inNamespace ? namespace : undefined);
    if (target !== undefined) {
      if (!watchBacked || unfollowed) {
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
    catalog: resourceTypes.data,
    currentTarget: currentRecord === undefined ? undefined : acquired,
    displayedRecord,
    deleteTarget,
    deleteGeneration: deleteTarget === undefined ? undefined : delivery,
    deleted: state.kind === 'empty' && shown?.identity === identity && shown.authority === target.data?.target.authority,
    unfollowed,
    unread: unfollowed && answered !== undefined && quietlyAnswered === answered,
    withdrawn,
    live: followed,
    refreshing,
    connect,
    retry,
    refresh,
  };
}
