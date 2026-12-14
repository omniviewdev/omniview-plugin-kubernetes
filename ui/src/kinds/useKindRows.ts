import type { ListFilterSource } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, parseAppError, useConnectionReadiness, useResolvedResourceTarget, useResourceTypes, useResources, type Count, type HostRecord, type ResolvedResourceTarget, type ResourceView, type TypeActionTarget } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';

import { ALL_NAMESPACES, isNamespaced, narrowPlan, readPlan, scopeKey, scopeOfKey, type NamespaceScope } from '../sidebar/scope';

import type { KindRow, KindSort, KindDefinition } from './definition';
import { canDelete } from './delete';
import { liveActionRecord, matchesAcquisition } from './evidence';
import { sortRows } from './sort';
import { kindReadFailure, readKindState, type KindFailure, type KindState } from './state';
import { useKindFilterEvidence, type FilterEvidence } from './useKindFilterEvidence';
import { allowWide, refuseWide, wideAttemptOf } from './wideRefusals';

export const PLUGIN_ID = 'kubernetes';

/**
 * The first set: the rows that paint before the complete snapshot (owner decision A10, plan E10). 256 is the largest page the plugin
 * serves and the runtime's batch size.
 */
export const FIRST_SET = 256;

/**
 * The descriptor the footer takes (MOCK core.js `count`). While the set loads the total is unknown and `loaded` says how many are here
 * (`N Pods loaded`); a complete set is counted by its records.
 */
export type KindCount =
  | { readonly kind: 'exact'; readonly value: string }
  | { readonly kind: 'unknown'; readonly loaded: string };

export type KindView<TRow extends KindRow> = {
  readonly state: KindState;
  /** Set beside rows that are kept: a read failed after rows were shown. Without rows the failure is the `state`. */
  readonly failure: KindFailure | undefined;
  /**
   * The rows to show, already in order: `sort`'s (the page gives none, so the kind's default sort: name ascending, a tie by the host key). While `complete` is false the order is PROVISIONAL: the first set sorted once,
   * then left alone, and once more when the complete set arrives. The host's list page sorts these rows again by the column the person pressed (each column's `sortKey`, `sortKey.ts`) in a stable sort: a tie keeps this order.
   */
  readonly rows: readonly TRow[];
  /** `rows.length`: how many objects are loaded. */
  readonly loaded: number;
  /** The whole set has arrived. Until then the count and the sort order are provisional. */
  readonly complete: boolean;
  readonly count: KindCount;
  /**
   * What the first explicit page says it holds (`sourcePage.count`: exact, an estimate or unknown) while the set is not complete: the number the sidebar draws for a kind whose list is open until the whole
   * set is here, and the rows' own count after that. Absent before the page arrives, once the set is complete (the first page is not read any more) and for a connection that is not connected. A view
   * that has no first page leaves it out.
   */
  readonly firstCount?: Count | undefined;
  /** Whether the kind lives in a namespace, as the catalog says (the namespace is among the type's query dimensions). Not known until the catalog has answered, or for a cluster that does not serve the type. */
  readonly namespaced: boolean | undefined;
  /**
   * The namespaces the read is of: what the person chose (up to `MAX_NAMESPACE_READS`), or every namespace while the page reads them all to keep the rows of a few. What the words of a refusal name (`kindListSource`): they say what was asked of the
   * cluster, which a page that fell back to the namespaces chosen knows and the words do not work out again.
   */
  readonly read: NamespaceScope;
  /** The source follows the cluster. */
  readonly live: boolean;
  /** A refresh or a resynchronisation is running on a set that is shown. */
  readonly refreshing: boolean;
  /** Starts the connection. Only the caller decides to call it: a read never connects (plan D4). */
  readonly connect: () => Promise<void>;
  /** Asks again for what failed: the connection check, the catalog, the target, or the collection. */
  readonly retry: () => Promise<void>;
  /** The user's Refresh: the rows stay while the collection is refreshed. */
  readonly refresh: () => Promise<void>;
};

export type KindReadView<TRow extends KindRow> = KindView<TRow> & Pick<ListFilterSource<TRow>, 'filtering'> & {
  readonly identityFailure?: 'unavailable' | 'retry' | undefined;
  /** The admitted type and the scope the list displays, which can be narrower than its acquisition. */
  readonly typeTarget?: TypeActionTarget | undefined;
  /**
   * The record this displayed row was made from, which the host derives the rest from (`ListPageViewV1.record`). Where the list has a `typeTarget` the host acts on the record, so there it is the original live evidence for the row, not a replacement
   * at the same key; elsewhere it is the displayed record, which gives the row its selection identity and which `delete` accepts or refuses.
   */
  readonly record?: ((row: TRow) => HostRecord | undefined) | undefined;
  /** Whether the host may offer Delete for a rendered row of the current acquisition now, only on a list that offers Delete. The Delete target is the host's, built from the row's `record`. */
  readonly delete?: ((row: TRow) => boolean) | undefined;
};

export type UseKindRowsOptions = {
  /** The id the plugin is installed under, which the host tells a contribution; `PLUGIN_ID` when absent. */
  readonly pluginID?: string;
  /** The connection to read. Absent while the plugin's connections are on their way, or when it has none: nothing is read. */
  readonly connectionID: string | undefined;
  /** Filter lists must never project records until their publication is authorized. */
  readonly filterList?: boolean;
  /** The order the user chose; the kind's default when absent. */
  readonly sort?: KindSort;
  /**
   * The namespaces to read, the person's choice (`ContextV1.scope`); every namespace when absent. A kind that lives in a namespace is read in them (as the scope of its target) up to `MAX_NAMESPACE_READS`, and above that in every namespace, with only the rows of the
   * namespaces chosen kept; a kind that lives in none is never given one (`readPlan`). Held by what it says, not by the object: a new object that says the same choice reads the same.
   */
  readonly scope?: NamespaceScope;
  readonly allowDelete?: boolean;
  /** Only a host list with an unambiguous route publishes action evidence. */
  readonly allowActions?: boolean;
};

const NO_ROWS: readonly never[] = [];

type AuthorityIssue = 'denied' | 'sign-in' | 'binding';

/**
 * What an error says of the read's authority. A source that gave up reconnecting says RESET_REQUIRED too, but the host retires the members of a binding it has retired (and its view has none to show),
 * so a reset that leaves members in the view is a loss of continuity: its rows are stale, not refused (`held`).
 */
function authorityIssue(error: unknown, held = false): AuthorityIssue | undefined {
  if (error === null || error === undefined) return undefined;
  const { status, code } = parseAppError(error);
  if (status === 403 || code === 'FORBIDDEN') return 'denied';
  if (status === 401) return 'sign-in';
  if (code === 'RESET_REQUIRED') return held ? undefined : 'binding';
  return undefined;
}

/** Recovery can change provider and authority without changing the view's target ID. */
function publicationAddress(records: readonly HostRecord[], { targetId, target }: ResolvedResourceTarget) {
  const first = records[0];
  if (first === undefined) return undefined;
  const address = first.record.reference.address;
  for (const row of records) {
    const member = row.record.reference.address;
    if (row.targetId !== targetId || row.route.connection !== target.route.connection
      || member.type !== target.type || row.record.representation.id !== target.representation
      || member.provider !== address.provider || member.authority !== address.authority) return false;
  }
  return address;
}

type SnapshotWitness = {
  readonly admissionBinding: string;
  readonly targetId: string;
  readonly generation: string;
  readonly binding: string;
};

/** The runtime's own errors are the state; a command that fails does not throw into an event handler. The Pod page's read settles its commands the same way. */
export async function settled(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch {
    // The failure is in the hooks' state, where `state` and `failure` read it.
  }
}

export type KindSourceOptions = {
  /** The id the plugin is installed under; `PLUGIN_ID` when absent. */
  readonly pluginID?: string;
  /** The connection to read. Absent: nothing is read. */
  readonly connectionID: string | undefined;
  /** The namespaces to read (`UseKindRowsOptions.scope`); every namespace when absent. */
  readonly scope?: NamespaceScope;
  /** The attempt (`attempt` of the result) whose read the owner has narrowed to the namespaces chosen, after a refusal of the wide one. Absent: the wide plan. */
  readonly narrowedFor?: string | undefined;
  /** Resolve the target and read no collection and no first set: for a read ahead of a list too big to be worth reading (`prefetch.ts`). A list never sets it. */
  readonly targetOnly?: boolean;
};

/**
 * The read chain of a list and nothing else: the connection's readiness, the catalog, the resolved target of the kind's type, the collection of its source view and the first set beside it. It judges no authority,
 * keeps no fallback state and never connects, so what a list reads and what is read ahead of it name the same keys by construction. `useKindRows` is the list that judges what this reads.
 */
export function useKindSource(kind: { readonly type: string }, { pluginID = PLUGIN_ID, connectionID, scope = ALL_NAMESPACES, narrowedFor, targetOnly = false }: KindSourceOptions) {
  const reading = connectionID !== undefined;
  const route = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  const readiness = useConnectionReadiness({ pluginID, connectionID: route.connection, enabled: reading });
  const { resourceTypes } = useResourceTypes({ pluginID, route, enabled: reading });
  const served = resourceTypes.data?.find((type) => type.type === kind.type);
  // What the kind's catalog entry says is read off it before the plan below: the compiler keeps a hand-written `useMemo` only when what it depends on is not used again after it.
  const live = served?.capabilities.some((capability) => capability.operation === 'sourceUpdates') ?? false;
  const namespaced = served === undefined ? undefined : isNamespaced(served);
  // The scope is held by its key: the host may hand a new object that says the same choice, and a target that is asked for another array reads again.
  const choice = scopeKey(scope);
  const plans = useMemo(() => {
    const chosen = scopeOfKey(choice);
    return { wide: readPlan(chosen, namespaced === true), narrow: narrowPlan(chosen) };
  }, [choice, namespaced]);
  // A choice above the cap is read as every namespace (`readPlan`), which a person who may list in some namespaces and not in the cluster is refused: nine namespaces would be refused what eight are given. The page then reads the namespaces chosen on
  // their own, one source more, opened only after that refusal. `attempt` says for which attempt, a choice in a connection, it does; a refusal of the namespaces read on their own is final for the attempt, and another choice or connection is another one.
  const attempt = wideAttemptOf(pluginID, route.connection, kind.type, choice);
  const widened = plans.wide.keep !== undefined;
  const narrowed = widened && narrowedFor === attempt;
  const plan = narrowed ? plans.narrow : plans.wide;
  const target = useResolvedResourceTarget({ pluginID, route, type: kind.type, scope: plan.constraint, enabled: served !== undefined });
  const admission = target.data;
  const request = admission === undefined || targetOnly ? undefined : { targetId: admission.targetId, request: { target: admission.target, pageSize: FIRST_SET } };

  const collection = useResources({ pluginID, request, collection: true, live });
  const firstSet = useResources({ pluginID, request: collection.resources.data === undefined ? request : undefined, collection: false });
  const selectedScope = namespaced ? plans.narrow.constraint : undefined;
  return { readiness, resourceTypes, served, live, namespaced, choice, attempt, widened, narrowed, plan, selectedScope, target, admission, collection, firstSet };
}

/**
 * The objects of a kind in a connection, read through the runtime's fenced hooks only: the catalog, the resolved target of the kind's type, then the collection of
 * its source view (live when the type advertises `sourceUpdates`), exactly as the old table reads them.
 *
 * The collection publishes nothing before its snapshot is complete (`useResources`), which takes 2.5 s at 5,025 Pods. A first explicit
 * page of 256 records is read beside it and shown until the collection completes; both give a record the same key, so the hand-over
 * re-keys nothing. Measured and decided in docs/ui-next/status/1a.2.md.
 *
 * The namespaces are the person's choice (`scope`): see `readPlan`. When a choice is above the cap the one source reads every namespace and the rows are those of the namespaces chosen: the footer's count, the facets and the quick filters of the page are
 * derived from these rows, so they are those of what it shows, and the first page's own count (of every namespace) is not said. If the cluster refuses that read (the person may list in some namespaces and not in the cluster) the page reads the
 * namespaces chosen on their own instead, for that choice in that connection: one source more, opened after the refusal and not before, and a refusal of those is final for the choice (`narrowPlan`). `read` says which of these the page read.
 */
export function useKindRows<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  { pluginID = PLUGIN_ID, connectionID, sort = kind.list.defaultSort, scope = ALL_NAMESPACES, filterList = false, allowDelete = false, allowActions = false }: UseKindRowsOptions,
): KindReadView<TRow> {
  // The attempt whose wide read the cluster refused, which the page then reads on the namespaces chosen alone.
  const [narrowFor, setNarrowFor] = useState<string | undefined>(undefined);
  const { readiness, resourceTypes, served, namespaced, choice, attempt, widened, narrowed, plan, selectedScope, target, admission, collection, firstSet } = useKindSource(kind, { pluginID, connectionID, scope, narrowedFor: narrowFor });
  const everything = collection.resources.data;

  const connected = readiness.phase === 'connected';
  const admitted = connected && served !== undefined ? admission : undefined;
  const snapshot: ResourceView | undefined = admitted === undefined ? undefined : everything;
  const page = admitted !== undefined && snapshot === undefined ? firstSet.resources.data : undefined;
  const source = collection.source;
  const collectionError = collection.resources.error;
  const firstError = snapshot === undefined ? firstSet.resources.error : undefined;
  const sourceClosed = source?.state === 'closed';
  const healthySource = (source?.state === 'following' || source?.state === 'finished') && source.error === undefined;
  const classify = filterList && connected;
  // A refetch of a failed source rejects with the status error the source already gave, so both are read the same way.
  const held = ((snapshot ?? page)?.records.length ?? 0) > 0;
  const sourceIssue = classify ? authorityIssue(source?.error, held) : undefined;
  const collectionIssue = classify ? authorityIssue(collectionError, held) : undefined;
  const firstIssue = classify ? authorityIssue(firstError) : undefined;
  const issue = classify
    ? authorityIssue(resourceTypes.error) ?? authorityIssue(target.error) ?? sourceIssue ?? collectionIssue ?? firstIssue
    : undefined;
  const reads = {
    phase: readiness.phase,
    message: readiness.message,
    catalog: { loaded: resourceTypes.data !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    read: {
      error: sourceIssue !== undefined ? source?.error : collectionIssue !== undefined ? collectionError
        : firstIssue !== undefined ? firstError : collectionError ?? (source?.state === 'failed' ? source.error : undefined) ?? firstError,
      source,
    },
  };
  const problem = classify ? kindReadFailure(reads) : undefined;
  const unsupported = classify && (problem?.kind === 'unsupported' || (reads.catalog.loaded && !reads.catalog.offersType));
  const denied = readiness.phase === 'forbidden' || issue === 'denied';
  const connectionLost = readiness.phase === 'forbidden' || readiness.phase === 'unauthorized' || readiness.phase === 'not-found';
  const revoked = classify && (issue !== undefined || sourceClosed);
  // An opening or snapshotting view may replay retained members. Its new generation alone is not a fresh read.
  const lostContinuity = filterList && snapshot !== undefined
    && (source?.state === 'resetRequired' || source?.state === 'opening' || source?.state === 'snapshotting');
  let access: FilterEvidence['access'] = 'readable';
  if (denied) access = 'denied';
  else if (revoked || unsupported || connectionLost) access = 'unavailable';
  else if (lostContinuity) access = 'stale';
  else if (problem !== undefined || readiness.phase === 'error' || source?.state === 'failed') {
    access = snapshot === undefined && page === undefined ? 'unavailable' : 'stale';
  }

  const effectiveScope = kind.namespaced ? choice : undefined;
  const connectionKey = useMemo(() => filterList && connectionID !== undefined ? JSON.stringify([pluginID, connectionID]) : undefined,
    [filterList, pluginID, connectionID]);
  const filterAttempt = useMemo(() => connectionKey === undefined ? '' : JSON.stringify([effectiveScope, narrowed]),
    [connectionKey, effectiveScope, narrowed]);
  // Request IDs label membership, not authority. A recovered view can publish under its original ID.
  const targetId = connectionKey === undefined ? undefined : admitted?.targetId;
  const admissionBinding = useMemo(() => connectionKey === undefined || admitted === undefined ? undefined : JSON.stringify([
    connectionKey, kind.type, admitted.target.provider, admitted.target.authority,
    admitted.target.representation, admitted.target.scope, admitted.catalogRevision,
  ]), [admitted, connectionKey, kind.type]);
  const members = filterList ? (snapshot ?? page)?.records : undefined;
  const address = useMemo(() => members === undefined || admitted === undefined ? undefined : publicationAddress(members, admitted),
    [members, admitted]);
  const provider = address ? address.provider : undefined;
  const authority = address ? address.authority : undefined;
  const otherAuthority = address && (provider !== admitted?.target.provider || authority !== admitted?.target.authority);
  const recovered = snapshot !== undefined && otherAuthority;
  const recoveredBinding = useMemo(() => {
    if (!recovered || connectionKey === undefined || admitted === undefined) return undefined;
    // The record proves the new authority, but not its catalog revision. Never borrow the old revision.
    return JSON.stringify([connectionKey, kind.type, provider, authority, admitted.target.representation, admitted.target.scope, null]);
  }, [recovered, connectionKey, admitted, kind.type, provider, authority]);
  const generation = snapshot?.view?.viewGeneration;
  const [witness, setWitness] = useState<SnapshotWitness>();
  const priorBinding = witness?.generation === generation && witness?.targetId === targetId
    && witness?.admissionBinding === admissionBinding ? witness?.binding : undefined;
  const publicationBinding = address && snapshot !== undefined ? recoveredBinding ?? admissionBinding : undefined;
  // Rows received under another authority or target than the one admitted are stale for good in their generation and are never kept on screen. The page keeps no other stale row (below).
  const misplaced = address === false || (snapshot === undefined && otherAuthority === true)
    || (priorBinding !== undefined && publicationBinding !== undefined && publicationBinding !== priorBinding);
  if (misplaced && access === 'readable') access = 'stale';
  const witnessed = access === 'readable' && healthySource && generation !== undefined
    && snapshot?.view?.readableGeneration === generation && publicationBinding !== undefined;
  if (witnessed && priorBinding === undefined && admissionBinding !== undefined && targetId !== undefined) {
    setWitness({ admissionBinding, targetId, generation, binding: publicationBinding });
  }
  const empty = snapshot?.records.length === 0;
  const binding = useMemo(() => priorBinding ?? publicationBinding
    // An empty boundary cannot prove that a view kept its original authority.
    ?? (empty && generation !== undefined && admissionBinding !== undefined
      ? JSON.stringify(['empty-collection', admissionBinding, generation])
      : admissionBinding), [priorBinding, publicationBinding, empty, generation, admissionBinding]);
  const { filtering, identityFailure, retryIdentity } = useKindFilterEvidence({
    attempt: filterAttempt,
    route: connectionKey,
    kindType: kind.type,
    binding,
    supersededBinding: witnessed && recovered ? admissionBinding : undefined,
    targetId,
    access,
    misplaced,
    connection: connectionLost ? 'lost' : connected ? 'ready' : undefined,
    revoked,
    healthySource,
    snapshot,
    page,
  });

  // The rows of a stale reply are the last ones received: a page keeps them on screen and acts on none of them. A refused reply, and rows that cannot be placed in the admitted context, have none.
  const canProject = !filterList || (filtering.received !== 'none' && (filtering.access === 'readable' || filtering.access === 'stale'));
  const records = canProject ? (snapshot ?? page)?.records : undefined;
  const complete = canProject && snapshot !== undefined;
  const unordered = records === undefined ? NO_ROWS : kind.model.rows(records);
  const { keep } = plan;
  const kept = useMemo(() => keep === undefined || unordered.length === 0 ? unordered : unordered.filter((row) => keep.has(row.namespace)), [unordered, keep]);
  const { id, direction } = sort;
  const rows = useMemo(() => canProject ? sortRows(kind.fields, kept, { id, direction }) : NO_ROWS, [canProject, kind, kept, id, direction]);
  const { state, failure } = readKindState({ ...reads, rows: rows.length, complete });
  const fallBack = connected && widened && !narrowed && (denied || state.kind === 'denied' || failure?.kind === 'denied');
  // The evidence hook publishes the refusal in layout. Only switch reads after that commit still owns the attempt.
  useLayoutEffect(() => {
    if (!filterList || !fallBack) return;
    let current = true;
    queueMicrotask(() => {
      if (current) {
        refuseWide(attempt);
        setNarrowFor(attempt);
      }
    });
    return () => { current = false; };
  }, [filterList, fallBack, attempt]);
  // The cluster gave the wide read: a read ahead of this list may read it again.
  const given = filterList && widened && !narrowed && snapshot !== undefined && !fallBack;
  useEffect(() => {
    if (given) allowWide(attempt);
  }, [given, attempt]);
  if (!filterList && fallBack) setNarrowFor(attempt);

  const { connect, retry: retryConnection } = readiness;
  const refetchCatalog = resourceTypes.refetch;
  const refetchTarget = target.refetch;
  const refetchCollection = collection.resources.refetch;
  const refetchFirstSet = firstSet.resources.refetch;
  const catalogFailed = resourceTypes.error !== null && resourceTypes.error !== undefined;
  const targetFailed = target.error !== null && target.error !== undefined;
  const readmissionNeeded = targetFailed || sourceClosed || issue === 'binding';
  const firstFailed = firstError !== null && firstError !== undefined;
  const retryFirstSet = firstFailed && collectionError == null && source?.state !== 'failed';

  const retry = useCallback(
    async () => settled(async () => {
      if (!connected) {
        return retryConnection();
      }

      if (catalogFailed) {
        return refetchCatalog();
      }

      if (readmissionNeeded) {
        return refetchTarget();
      }

      if (retryIdentity()) return;

      return retryFirstSet ? refetchFirstSet() : refetchCollection();
    }),
    [connected, catalogFailed, readmissionNeeded, retryIdentity, retryFirstSet, retryConnection, refetchCatalog, refetchTarget, refetchFirstSet, refetchCollection],
  );
  const refresh = useCallback(async () => settled(async () => refetchCollection()), [refetchCollection]);

  // Rows kept from a view the page left are read again once more (`placeholderData`): that is not a refresh. A source that resynchronises behind them is.
  const refreshing = complete && ((collection.resources.isFetching && !collection.resources.isPlaceholderData) || collection.isSyncing);
  const acquired = target.data;
  const capabilities = served?.capabilities;
  // A stale list is on screen to be read, not acted on.
  const settledSnapshot = complete && !refreshing && collection.resources.isSuccess && collection.isSynced && collection.isAcquiredRequestCurrent;
  const current = state.kind === 'loaded' && failure === undefined && (!filterList || filtering.access === 'readable') && (complete
    ? settledSnapshot
    : !firstSet.resources.isFetching && firstSet.resources.isSuccess && firstSet.isAcquiredRequestCurrent);
  const needsWitness = complete && collection.isLive;
  const resolveRows = allowDelete || allowActions;
  const recordOf = useMemo(() => {
    if (!resolveRows || records === undefined) {
      return undefined;
    }

    // The projection preserves acquisition order. Build the exact-object lookup only when an action needs it.
    let byRow: Map<TRow, HostRecord> | undefined;
    return (row: TRow) => {
      if (byRow === undefined) {
        byRow = new Map();
        for (let index = 0; index < records.length; index++) {
          byRow.set(unordered[index], records[index]);
        }
      }

      return byRow.get(row);
    };
  }, [resolveRows, records, unordered]);

  const currentActionScope = allowActions && filterList && acquired !== undefined &&
    acquired.target.route.connection === connectionID && acquired.target.type === kind.type && namespaced === kind.namespaced &&
    filtering.access === 'readable' && (state.kind === 'loaded' || state.kind === 'empty') && failure === undefined &&
    settledSnapshot && !collection.resources.isPlaceholderData && !otherAuthority && healthySource &&
    generation !== undefined && snapshot?.view?.readableGeneration === generation && collection.acquired?.page === snapshot &&
    capabilities?.some((capability) => capability.operation === 'action');
  // A finished source (synced, not following) has no live witness: the page names no type to act on there, so the host offers it no row or bulk action. Its rows keep their displayed record, which Delete is built from.
  const typeTarget = useMemo<TypeActionTarget | undefined>(() => {
    if (!currentActionScope || !collection.isLive || acquired === undefined) return undefined;
    const { provider, authority, type, scope } = acquired.target;
    // Action admission requires all declared dimensions. Narrow the widened namespace
    // read without dropping the other dimensions of the admitted target.
    const query = keep === undefined ? scope : scope.map((entry) => selectedScope?.find(({ dimension }) => dimension === entry.dimension) ?? entry);
    return { provider, authority, type, scope: query };
  }, [currentActionScope, collection.isLive, acquired, selectedScope, keep]);
  // What the page vouches for a row with. The host reads the row's selection identity off this record whatever the page is doing, so a row keeps its identity while the list is read again; the host offers no action while the page has no type to act on (`typeTarget`).
  // With a type the host acts on the record, so it is then the original live evidence for the row: of a namespace shown and of this acquisition, and only while its live witness holds (read when asked, not at render).
  const record = useMemo(() => {
    if (recordOf === undefined || typeTarget === undefined) return recordOf;
    if (acquired === undefined) return undefined;
    const selected = selectedScope?.[0];
    return (row: TRow) => {
      if (selected?.match === 'oneOf' && !(keep?.has(row.namespace) ?? selected.values.includes(row.namespace))) return undefined;
      const host = recordOf(row);
      return host !== undefined && host.key === row.key && host.record.reference === row.resourceReference && matchesAcquisition(host, acquired)
        ? liveActionRecord(host, acquired.target.representation, row.name, namespaced ? row.namespace : undefined)
        : undefined;
    };
  }, [recordOf, typeTarget, acquired, selectedScope, keep, namespaced]);

  // The rows the host offers Delete for. The host builds the target from the row's `record`; this says what the record cannot: that the page is current and that this row can be deleted now.
  const deletable = useMemo(() => {
    if (!allowDelete || capabilities === undefined || !capabilities.some((capability) => capability.operation === 'delete')) {
      return undefined;
    }

    return (row: TRow): boolean => {
      if (!current || recordOf === undefined || acquired === undefined || acquired.target.route.connection !== connectionID ||
        acquired.target.type !== kind.type || (keep !== undefined && !keep.has(row.namespace))) {
        return false;
      }

      const host = recordOf(row);
      // A live source can revoke membership before it publishes new rows or status.
      return host !== undefined && (!needsWitness || extensionRootOf(host) !== undefined) &&
        canDelete(host, acquired, capabilities, row.name, kind.namespaced ? row.namespace : undefined);
    };
  }, [allowDelete, capabilities, current, recordOf, acquired, connectionID, kind, keep, needsWitness]);

  return {
    filtering,
    identityFailure,
    state,
    failure,
    rows,
    loaded: rows.length,
    complete,
    // The count of the source view is not kept live (an object added after the snapshot left it one short), so a complete set is counted by its records.
    count: complete ? { kind: 'exact', value: String(rows.length) } : { kind: 'unknown', loaded: String(rows.length) },
    // What the first page says it holds, while it is the page that is read: nothing is said for a connection that is not connected, or once the collection is here, or when the page keeps some of the rows it reads (the page's count is of every namespace).
    firstCount: canProject && !firstFailed && keep === undefined ? page?.sourcePage.count : undefined,
    namespaced,
    read: plan.read,
    live: collection.isLive,
    refreshing,
    connect,
    retry,
    refresh,
    delete: deletable,
    typeTarget,
    record,
  };
}
