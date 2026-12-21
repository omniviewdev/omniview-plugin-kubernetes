import type { ListFilterSource } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, parseAppError, useBinding, useConnectionReadiness, useResolvedResourceTarget, useResourceTypes, type DataCoverage, type DataState, type HostRecord, type ResolvedResourceTarget, type ResourcesBinding, type TypeActionTarget } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';

import { ALL_NAMESPACES, isNamespaced, narrowPlan, readPlan, scopeKey, scopeOfKey, type NamespaceScope } from '../sidebar/scope';

import type { KindRow, KindSort, KindDefinition } from './definition';
import { canDelete } from './delete';
import { liveActionRecord, matchesAcquisition } from './evidence';
import { withhold } from './provisional';
import { publicationOf } from './publication';
import { createRowSorter } from './sort';
import { sameData, stableRows } from './stable';
import { kindReadFailure, readKindState, stateFailure, type KindFailure, type KindFailureKind, type KindState } from './state';
import { useKindFilterEvidence, type FilterEvidence, type Reply } from './useKindFilterEvidence';
import { allowWide, refuseWide, wideAttemptOf } from './wideRefusals';

export const PLUGIN_ID = 'kubernetes';

/**
 * The page size of the collection that a detail page reads through `useResources` (the one object of its page): 256 is the largest page the plugin serves and the runtime's batch size. A list reads none: its binding asks the host for
 * `first: 'page'`, which is at most 256 records of the snapshot it is reading anyway.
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
   * The rows to show, already in order: `sort`'s (the page gives none, so the kind's default sort: name ascending, a tie by the host key). While `complete` is false the order is PROVISIONAL: the early first page sorted once,
   * then left alone, and once more when the complete set arrives. The host's list page sorts these rows again by the column the person pressed (each column's `sortKey`, `sortKey.ts`) in a stable sort: a tie keeps this order.
   */
  readonly rows: readonly TRow[];
  /** `rows.length`: how many objects are loaded. */
  readonly loaded: number;
  /**
   * The rows are the whole set: the host vouches for the snapshot now (`ready`) and says it is all of what the binding names (coverage `complete`). Until then the rows are the early first page, or a snapshot that is partial, of unknown coverage, read again or
   * whose read failed, and the count and the sort order are provisional.
   */
  readonly complete: boolean;
  readonly count: KindCount;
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
const NO_RECORDS: readonly HostRecord[] = [];

type AuthorityIssue = 'denied' | 'sign-in';

/** What an error of the catalog or the target says of the read's authority. */
function authorityIssue(error: unknown): AuthorityIssue | undefined {
  if (error === null || error === undefined) return undefined;
  const { status, code } = parseAppError(error);
  if (status === 403 || code === 'FORBIDDEN') return 'denied';
  if (status === 401) return 'sign-in';
  return undefined;
}

/** What a failure of the read itself says of its authority. */
function failureIssue(failure: KindFailure | undefined): AuthorityIssue | undefined {
  const kind: KindFailureKind | undefined = failure?.kind;
  return kind === 'denied' ? 'denied' : kind === 'needs-sign-in' ? 'sign-in' : undefined;
}

/**
 * What a binding of a list holds, by what its state says of it (docs/views/MIGRATING.md, "The early first page"). A reader that asked for `first: 'page'` is told the head of the list while the snapshot is read: `loading`, `stale` and `partial`
 * over rows that are some of the set and never all of it. A snapshot that is awaited again (a resync, a refresh, a panel shown after its pause) is `loading` too, with `unknown` coverage, over the rows the view still holds, and so is a view that
 * was reset or that failed while it held a page: the state alone cannot tell the two apart, so `paged` says that this reader was told a page and no snapshot has been ready since. A snapshot that was confirmed has a time (`asOf`), which a view
 * that has not been told anything has not, so that an empty set that is read again is told from one that is awaited for the first time. A denial, a view that was closed and a binding that is not open hold no rows.
 */
type Held = 'none' | 'page' | 'snapshot';

function heldBy({ phase, coverage, asOf }: DataState, rows: number, paged: boolean): Held {
  switch (phase) {
    case 'ready':
      return 'snapshot';
    case 'loading':
    case 'failed':
    case 'unavailable':
      if ((phase === 'loading' && coverage === 'partial') || paged) return rows === 0 ? 'none' : 'page';
      return rows > 0 || asOf !== undefined ? 'snapshot' : 'none';
    case 'idle':
    case 'denied':
    case 'not-found':
    case 'replaced':
      return 'none';
  }
}

const ENUMERATION: Readonly<Record<DataCoverage, Reply['enumeration']>> = { complete: 'exhausted', partial: 'partial', unknown: 'unknown' };

/** Recovery can change provider and authority without changing the view's target ID. */
function publicationAddress(records: readonly HostRecord[], { target }: ResolvedResourceTarget) {
  const first = records[0];
  if (first === undefined) return undefined;
  const address = first.record.reference.address;
  for (const row of records) {
    const member = row.record.reference.address;
    if (row.route.connection !== target.route.connection
      || member.type !== target.type || row.record.representation.id !== target.representation
      || member.provider !== address.provider || member.authority !== address.authority) return false;
  }
  return address;
}

/**
 * What a list remembers of the binding it reads from one render to the next, which only the render can tell: whether it was told a page, what it held and what the host said of it, the records it did not vouch for (what a snapshot that arrives is told
 * from, and what it replaces) and the publication the snapshot it holds is of (`publicationOf`).
 */
type Told = {
  readonly key: string | undefined;
  readonly paged: boolean;
  readonly held: Held;
  readonly phase: DataState['phase'];
  readonly ready: boolean;
  readonly records: readonly HostRecord[] | undefined;
  readonly publication: string | undefined;
};

const UNTOLD: Told = { key: undefined, paged: false, held: 'none', phase: 'idle', ready: false, records: undefined, publication: undefined };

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
  /** Resolve the target and read no collection: for a read ahead of a list too big to be worth reading (`prefetch.ts`). A list never sets it. */
  readonly targetOnly?: boolean;
};

/**
 * The read chain of a list and nothing else: the connection's readiness, the catalog, the resolved target of the kind's type and the binding of its collection. It judges no authority, keeps no fallback state and never connects, so what a list reads
 * and what is read ahead of it name the same keys by construction. `useKindRows` is the list that judges what this reads.
 *
 * The binding names the type and the namespaces, and no provider and no authority: the host resolves the target itself. It asks for `first: 'page'`: the host tells the reader the head of the list (at most 256 rows, in practice the first stream frame)
 * out of the very snapshot it is reading, and the snapshot replaces it. A reader that finds the snapshot already held (a list that lingers, or is open in another panel) is told the snapshot alone.
 */
export function useKindSource(kind: { readonly type: string }, { pluginID = PLUGIN_ID, connectionID, scope = ALL_NAMESPACES, narrowedFor, targetOnly = false }: KindSourceOptions) {
  const reading = connectionID !== undefined;
  const route = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  const readiness = useConnectionReadiness({ pluginID, connectionID: route.connection, enabled: reading });
  const { resourceTypes } = useResourceTypes({ pluginID, route, enabled: reading });
  const served = resourceTypes.data?.find((type) => type.type === kind.type);
  // What the kind's catalog entry says is read off it before the plan below: the compiler keeps a hand-written `useMemo` only when what it depends on is not used again after it.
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
  const binding: ResourcesBinding | undefined = !reading || served === undefined || targetOnly ? undefined
    : { source: 'resources', plugin: pluginID, connection: route.connection, type: kind.type, ...(plan.constraint === undefined ? {} : { scope: plan.constraint }), first: 'page' };
  const collection = useBinding(binding);
  const selectedScope = namespaced ? plans.narrow.constraint : undefined;
  return { readiness, resourceTypes, served, namespaced, choice, attempt, widened, narrowed, plan, selectedScope, target, admission, binding, collection };
}

/**
 * The objects of a kind in a connection, read through the runtime's fenced hooks only: the catalog, the resolved target of the kind's type, then the binding of its collection (live when the type advertises `sourceUpdates`, which the host
 * follows when the plugin can), exactly as the old table reads them.
 *
 * The binding publishes the head of the list before its snapshot is complete (`first: 'page'`: the snapshot takes 2.5 s at 5,025 Pods), and the snapshot replaces it whole; both give a record the same key, so the hand-over re-keys nothing.
 * While only the page is held the set is not complete: the rows are the head, the count is not said as exact, nothing is offered on them, and the order is provisional. Measured and decided in docs/ui-next/status/1a.2.md.
 *
 * The namespaces are the person's choice (`scope`): see `readPlan`. When a choice is above the cap the one source reads every namespace and the rows are those of the namespaces chosen: the footer's count, the facets and the quick filters of the page are
 * derived from these rows, so they are those of what it shows. If the cluster refuses that read (the person may list in some namespaces and not in the cluster) the page reads the
 * namespaces chosen on their own instead, for that choice in that connection: one source more, opened after the refusal and not before, and a refusal of those is final for the choice (`narrowPlan`). `read` says which of these the page read.
 */
export function useKindRows<TRow extends KindRow>(
  kind: KindDefinition<TRow>,
  { pluginID = PLUGIN_ID, connectionID, sort = kind.list.defaultSort, scope = ALL_NAMESPACES, filterList = false, allowDelete = false, allowActions = false }: UseKindRowsOptions,
): KindReadView<TRow> {
  // The attempt whose wide read the cluster refused, which the page then reads on the namespaces chosen alone.
  const [narrowFor, setNarrowFor] = useState<string | undefined>(undefined);
  const { readiness, resourceTypes, served, namespaced, choice, attempt, widened, narrowed, plan, selectedScope, target, admission, binding, collection } = useKindSource(kind, { pluginID, connectionID, scope, narrowedFor: narrowFor });
  const { data, state: read, refresh: refreshCollection } = collection;
  // A binding that is not open (no binding yet) has no data.
  const everything = data ?? NO_RECORDS;

  const connected = readiness.phase === 'connected';
  const admitted = connected && served !== undefined ? admission : undefined;
  // What the reader holds: nothing, the early first page, or a snapshot. The rows of a binding are never of another binding than the one asked for, so only the admission of the target is awaited.
  const bindingKey = binding === undefined ? undefined : JSON.stringify(binding);
  const [told, setTold] = useState<Told>(UNTOLD);
  // What the last render was told of the binding that is asked for now.
  const lineage = told.key === bindingKey ? told : undefined;
  const held = admitted === undefined ? 'none' : heldBy(read, everything.length, lineage?.paged === true);
  // The host vouches for the rows now: the source follows its cluster or finished reading it, and no resynchronisation is under way.
  const readable = read.phase === 'ready';
  // A page is told once, before the first snapshot: it is remembered until a snapshot is ready, or the binding is another.
  const paged = held === 'page' || (lineage?.paged === true && !readable);
  const snapshotHeld = held === 'snapshot';
  // Which snapshot the rows are of is not the time the host confirmed it: that is the session's, and a view that is built again is told a snapshot at the time of the one before. The host tells no marker of its own publication (`DataState` and
  // `BindingResult` carry none: it would be the view's `readableGeneration`, which the store sets at an accepted snapshot and nothing else sets), so a snapshot is taken for published only where the host cannot have told it with a status: the host vouches
  // for records that are not the ones of the last render, and either held no snapshot in it or was awaiting one (`loading` is the state of a view that waits for the snapshot of a new generation, and drops the status and the changes until it comes).
  // A status that is `ready` again after a failure, with a change in the same frame, is a new array of records and no snapshot. The changes that follow a snapshot are of its publication.
  const published = readable && (lineage === undefined || (!lineage.ready && lineage.records !== everything && (lineage.held !== 'snapshot' || lineage.phase === 'loading')));
  const publication = snapshotHeld ? publicationOf(everything, published ? undefined : lineage?.publication) : undefined;
  const unvouched = readable ? undefined : everything;
  if (told.key !== bindingKey || told.paged !== paged || told.held !== held || told.phase !== read.phase || told.ready !== readable || told.records !== unvouched || told.publication !== publication) {
    setTold({ key: bindingKey, paged, held, phase: read.phase, ready: readable, records: unvouched, publication });
  }

  const snapshot: Reply | undefined = snapshotHeld
    ? { generation: read.asOf === undefined || publication === undefined ? undefined : `${read.asOf}|${publication}`, readable, enumeration: ENUMERATION[read.coverage] }
    : undefined;
  const page: Reply | undefined = held === 'page' ? { generation: undefined, readable: false, enumeration: 'partial' } : undefined;
  const sourceClosed = binding !== undefined && connected && read.phase === 'idle';
  const classify = filterList && connected;
  const failureOfRead = stateFailure(read);
  const issue = classify
    ? authorityIssue(resourceTypes.error) ?? authorityIssue(target.error) ?? failureIssue(failureOfRead)
    : undefined;
  const reads = {
    phase: readiness.phase,
    message: readiness.message,
    catalog: { loaded: resourceTypes.data !== undefined, offersType: served !== undefined, error: resourceTypes.error },
    target: { error: target.error },
    read: { failure: failureOfRead },
  };
  const problem = classify ? kindReadFailure(reads) : undefined;
  const unsupported = classify && (problem?.kind === 'unsupported' || (reads.catalog.loaded && !reads.catalog.offersType));
  const denied = readiness.phase === 'forbidden' || issue === 'denied';
  const connectionLost = readiness.phase === 'forbidden' || readiness.phase === 'unauthorized' || readiness.phase === 'not-found';
  const revoked = classify && issue !== undefined;
  // A snapshot that is awaited again may replay retained members. Its new generation alone is not a fresh read.
  const lostContinuity = filterList && snapshotHeld && read.phase === 'loading';
  let access: FilterEvidence['access'] = 'readable';
  if (denied) access = 'denied';
  // A view the host closed is unavailable until it is opened again: closing can mean a plugin restart, so it fences nothing, and what the reopened view tells is read as any other.
  else if (revoked || unsupported || connectionLost || (classify && sourceClosed)) access = 'unavailable';
  else if (lostContinuity) access = 'stale';
  else if (problem !== undefined || readiness.phase === 'error' || failureOfRead !== undefined) {
    access = held === 'none' ? 'unavailable' : 'stale';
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
  const members = filterList && held !== 'none' ? everything : undefined;
  const address = useMemo(() => members === undefined || admitted === undefined ? undefined : publicationAddress(members, admitted),
    [members, admitted]);
  const provider = address ? address.provider : undefined;
  const authority = address ? address.authority : undefined;
  const otherAuthority = address && (provider !== admitted?.target.provider || authority !== admitted?.target.authority);
  const recovered = snapshotHeld && otherAuthority;
  const recoveredBinding = useMemo(() => {
    if (!recovered || connectionKey === undefined || admitted === undefined) return undefined;
    // The record proves the new authority, but not its catalog revision. Never borrow the old revision.
    return JSON.stringify([connectionKey, kind.type, provider, authority, admitted.target.representation, admitted.target.scope, null]);
  }, [recovered, connectionKey, admitted, kind.type, provider, authority]);
  const generation = snapshot?.generation;
  const [witness, setWitness] = useState<SnapshotWitness>();
  const priorBinding = witness?.generation === generation && witness?.targetId === targetId
    && witness?.admissionBinding === admissionBinding ? witness?.binding : undefined;
  const publicationBinding = address && snapshotHeld ? recoveredBinding ?? admissionBinding : undefined;
  // Rows received under another authority than the one admitted are stale for good in their generation and are never kept on screen. The page keeps no other stale row (below).
  const misplaced = address === false || (!snapshotHeld && otherAuthority === true)
    || (priorBinding !== undefined && publicationBinding !== undefined && publicationBinding !== priorBinding);
  if (misplaced && access === 'readable') access = 'stale';
  const witnessed = access === 'readable' && readable && generation !== undefined && publicationBinding !== undefined;
  if (witnessed && priorBinding === undefined && admissionBinding !== undefined && targetId !== undefined) {
    setWitness({ admissionBinding, targetId, generation, binding: publicationBinding });
  }
  const empty = snapshotHeld && everything.length === 0;
  const evidenceBinding = useMemo(() => priorBinding ?? publicationBinding
    // An empty boundary cannot prove that a view kept its original authority.
    ?? (empty && generation !== undefined && admissionBinding !== undefined
      ? JSON.stringify(['empty-collection', admissionBinding, generation])
      : admissionBinding), [priorBinding, publicationBinding, empty, generation, admissionBinding]);
  const { filtering, identityFailure, retryIdentity } = useKindFilterEvidence({
    attempt: filterAttempt,
    route: connectionKey,
    kindType: kind.type,
    binding: evidenceBinding,
    supersededBinding: witnessed && recovered ? admissionBinding : undefined,
    targetId,
    access,
    misplaced,
    connection: connectionLost ? 'lost' : connected ? 'ready' : undefined,
    revoked,
    snapshot,
    page,
  });

  // The rows of a stale reply are the last ones received: a page keeps them on screen and acts on none of them. A refused reply, and rows that cannot be placed in the admitted context, have none.
  const canProject = !filterList || (filtering.received !== 'none' && (filtering.access === 'readable' || filtering.access === 'stale'));
  const records = canProject && held !== 'none' ? everything : undefined;
  // The read has answered: a snapshot is held, ready or not. An empty one is an empty set that is read again, never one that is awaited for the first time.
  const arrived = canProject && snapshotHeld;
  // A stale list is on screen to be read, not acted on.
  const settledSnapshot = arrived && readable;
  // The whole set is here only when the host vouches for the snapshot now and says that it is all of what the binding names: a snapshot of partial or unknown coverage, one that is read again and one whose read failed are rows, and no count.
  const exact = settledSnapshot && read.coverage === 'complete';
  // The row of a member that did not change keeps its object through the publication that made a new record of it, so that what the host holds of the row (an open menu, a selection) holds: the snapshot that replaces the page or the one before it is
  // compared with the rows that were shown, and a change is compared with nothing.
  const earlier = published && records !== undefined && lineage?.records !== undefined
    ? { rows: stableRows(kind.model.rows(lineage.records), lineage.records), records: lineage.records } : undefined;
  const unordered = records === undefined ? NO_ROWS : stableRows(kind.model.rows(records), records, earlier);
  const { keep } = plan;
  const kept = useMemo(() => keep === undefined || unordered.length === 0 ? unordered : unordered.filter((row) => keep.has(row.namespace)), [unordered, keep]);
  const { id, direction } = sort;
  const sortRows = useMemo(() => createRowSorter(kind.fields, { id, direction }), [kind.fields, id, direction]);
  const rows = useMemo(() => sortRows(canProject ? kept : NO_ROWS), [canProject, kept, sortRows]);
  // The rows of the early first page are some of the set. The host's own commands need a type to act on (`typeTarget`), which the page does not have; the host also adds other plugins' items to a row's menu from `rowOutlet`, and does not ask for one: the
  // outlet is withheld from these rows until the snapshot replaces them.
  const provisional = held === 'page' ? rows : undefined;
  useLayoutEffect(() => (provisional === undefined ? undefined : withhold(provisional)), [provisional]);
  const { state, failure } = readKindState({ ...reads, rows: rows.length, complete: arrived });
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
  const given = filterList && widened && !narrowed && snapshotHeld && !fallBack;
  useEffect(() => {
    if (given) allowWide(attempt);
  }, [given, attempt]);
  if (!filterList && fallBack) setNarrowFor(attempt);

  const { connect, retry: retryConnection } = readiness;
  const refetchCatalog = resourceTypes.refetch;
  const refetchTarget = target.refetch;
  const catalogFailed = resourceTypes.error !== null && resourceTypes.error !== undefined;
  const targetFailed = target.error !== null && target.error !== undefined;

  // The binding's own refresh admits a view that was closed or failed anew, and reads the upstream again otherwise.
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

      if (retryIdentity()) return;

      return refreshCollection();
    }),
    [connected, catalogFailed, targetFailed, retryIdentity, retryConnection, refetchCatalog, refetchTarget, refreshCollection],
  );
  // A refresh that the host could not take is in no state of the binding: the page is told by the promise, and says that the refresh did not finish.
  const refresh = refreshCollection;

  const live = snapshotHeld && readable && read.freshness === 'live';
  // The snapshot is read again behind the rows that are shown: a resynchronisation, or a refresh.
  const refreshing = arrived && read.phase === 'loading';
  const capabilities = served?.capabilities;
  // The rows of one view share the label the host opened it with (`HostRecord.targetId`): a reader of a binding holds no label of its own for the target it resolved, so that is the label of its acquisition.
  const label = everything[0]?.targetId;
  const acquired = useMemo<ResolvedResourceTarget | undefined>(
    () => target.data === undefined || label === undefined ? undefined : { ...target.data, targetId: label },
    [target.data, label],
  );
  const current = state.kind === 'loaded' && failure === undefined && (!filterList || filtering.access === 'readable') && settledSnapshot;
  // A type the host follows publishes a witness for each member it holds, and takes it back when the member leaves, before it says anything else. The state cannot tell a following source that degraded from one that finished (both are `ready` and stale), so a
  // type that is followed is asked for the witness whatever the freshness says: where there is none the member is not known to be there.
  const watchBacked = capabilities?.some((capability) => capability.operation === 'sourceUpdates') === true;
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
    settledSnapshot && !otherAuthority && generation !== undefined &&
    capabilities?.some((capability) => capability.operation === 'action');
  // A finished source (synced, not following) has no live witness: the page names no type to act on there, so the host offers it no row or bulk action. Its rows keep their displayed record, which Delete is built from.
  const typeTarget = useMemo<TypeActionTarget | undefined>(() => {
    if (!currentActionScope || !live || acquired === undefined) return undefined;
    const { provider, authority, type, scope } = acquired.target;
    // Action admission requires all declared dimensions. Narrow the widened namespace
    // read without dropping the other dimensions of the admitted target.
    const query = keep === undefined ? scope : scope.map((entry) => selectedScope?.find(({ dimension }) => dimension === entry.dimension) ?? entry);
    return { provider, authority, type, scope: query };
  }, [currentActionScope, live, acquired, selectedScope, keep]);
  // What the page vouches for a row with. The host reads the row's selection identity off this record whatever the page is doing, so a row keeps its identity while the list is read again; the host offers no action while the page has no type to act on (`typeTarget`).
  // With a type the host acts on the record, so it is then the original live evidence for the row: of a namespace shown and of this acquisition, and only while its live witness holds (read when asked, not at render).
  const record = useMemo(() => {
    if (recordOf === undefined || typeTarget === undefined) return recordOf;
    if (acquired === undefined) return undefined;
    const selected = selectedScope?.[0];
    return (row: TRow) => {
      if (selected?.match === 'oneOf' && !(keep?.has(row.namespace) ?? selected.values.includes(row.namespace))) return undefined;
      const host = recordOf(row);
      return host !== undefined && host.key === row.key && (host.record.reference === row.resourceReference || sameData(host.record.reference, row.resourceReference)) && matchesAcquisition(host, acquired)
        ? liveActionRecord(host, acquired.target.representation, row.name, namespaced ? row.namespace : undefined)
        : undefined;
    };
  }, [recordOf, typeTarget, acquired, selectedScope, keep, namespaced]);

  // The rows the host offers Delete for. The host builds the target from the row's `record`; this says what the record cannot: that the page is current and that this row can be deleted now. The host builds its bulk Delete command from `delete` being offered and
  // asks a row only when the command is pressed, so a page that is not current (the early first page, a snapshot that is read again, a read that failed) offers none.
  const deletable = useMemo(() => {
    if (!allowDelete || !current || capabilities === undefined || !capabilities.some((capability) => capability.operation === 'delete')) {
      return undefined;
    }

    return (row: TRow): boolean => {
      if (recordOf === undefined || acquired === undefined || acquired.target.route.connection !== connectionID ||
        acquired.target.type !== kind.type || (keep !== undefined && !keep.has(row.namespace))) {
        return false;
      }

      const host = recordOf(row);
      // A live source can revoke membership before it publishes new rows or status.
      return host !== undefined && (!watchBacked || extensionRootOf(host) !== undefined) &&
        canDelete(host, acquired, capabilities, row.name, kind.namespaced ? row.namespace : undefined);
    };
  }, [allowDelete, capabilities, current, recordOf, acquired, connectionID, kind, keep, watchBacked]);

  return {
    filtering,
    identityFailure,
    state,
    failure,
    rows,
    loaded: rows.length,
    complete: exact,
    // The count of the source view is not kept live (an object added after the snapshot left it one short), so a complete set is counted by its records. Rows that are not the whole set say no count: they are some of it.
    count: exact ? { kind: 'exact', value: String(rows.length) } : { kind: 'unknown', loaded: String(rows.length) },
    namespaced,
    read: plan.read,
    live,
    refreshing,
    connect,
    retry,
    refresh,
    delete: deletable,
    typeTarget,
    record,
  };
}
