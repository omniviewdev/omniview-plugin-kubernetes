// The React Compiler compiles every module that is not a test file, and takes what a hook reads from a module-level variable for a constant: it would memoize the fakes below on their arguments and never see
// the world they read change. They read the world on purpose (that is what they fake), so this module is not compiled.
'use no memo';

import type {
  AccessRoute,
  Binding,
  PluginGraphBinding,
  ConnectionReadinessPhase,
  Count,
  DataState,
  GraphAnswers,
  HostRecord,
  HostSourceStatus,
  QueryScope,
  ResolvedResourceTarget,
  ResourceType,
  ResourceView,
  UseResourcesOptions,
} from '@omniviewdev/runtime/ui/v2';
import { useEffect, useSyncExternalStore } from 'react';
import { vi } from 'vitest';

// Test support only: nothing in the data layer imports this file. It imports nothing of the plugin's own, so that a test can mock the runtime's module with it (`vi.mock`'s factory imports it while that
// module is being replaced: an import of the plugin's code here would import the runtime's module back).
//
// A fake of the runtime's hooks, for the tests that count REAL reads. The runtime's `useResources` reads a page when a request key appears and drops the read when the last observer of the key goes
// (`gcTime: 0`: a read that is still in flight is cancelled with it, and the data of one that is not is gone). Here the same: a read STARTS when a component observes a request key nobody observes, it
// stays in flight until the test answers it, and it is DROPPED when its last observer leaves. Every read is kept, so a test can say how many were made, of what, and how many were in flight at once.

/** What a read answers: the page's count and records, or the error it failed with. The count is left out for a page that carries none. */
export type Outcome =
  | { readonly count?: Count | undefined; readonly records?: readonly HostRecord[]; readonly nextCursor?: string }
  | { readonly error: unknown };

export type FakeRead = {
  readonly id: number;
  readonly key: string;
  readonly targetId: string;
  /** The type of the target the read was asked of. */
  readonly type: string;
  readonly pageSize: number;
  readonly collection: boolean;
  /** The connection the read was asked in. */
  readonly connection: string;
  /** The namespaces the read's target was resolved for: the values of a oneOf constraint on the namespace dimension, none for every namespace. */
  readonly namespaces: readonly string[] | undefined;
  /** How many components observe the read. It is dropped when the last one leaves. */
  observers: number;
  /** `cancelled`: it was dropped while it was in flight. */
  state: 'pending' | 'answered' | 'failed' | 'cancelled';
  page: ResourceView | undefined;
  error: unknown;
  /** The early first page a binding's read was told while its snapshot is still read (`fake.page`): some of the rows, in the order the source gave them. */
  early: readonly HostRecord[] | undefined;
};

const NAME = { name: 'name', allowEmpty: false };
const NAMESPACE = { name: 'namespace', allowEmpty: false };

/** What the backend answers a read that asks a namespace of a type that lives in none, in the runtime's own error shape (`pkg/plugin/resource/native_read.go`, `nativeQuerySelection`). */
const NAMESPACE_REFUSED = { code: 'INVALID_REQUEST', title: '', message: 'Cluster-scoped Kubernetes queries must not have a namespace dimension' };

type CatalogKind = { readonly type: string; readonly kind: string; readonly namespaced: boolean; readonly identity?: { readonly group: string; readonly version: string } };

/** What the plugin's catalog says of a kind it serves (`native_catalog.go`): a namespaced type has the namespace and the name for query dimensions, a cluster-scoped one the name. */
export function catalogType(kind: CatalogKind): ResourceType {
  const { group, version } = kind.identity ?? { group: kind.type.slice(4, kind.type.indexOf('/')), version: 'v1' };
  const id = `kubernetes.object.v1/${group === '' ? version : `${group}/${version}`}`;
  return {
    type: kind.type,
    displayName: kind.kind,
    identityDimensions: kind.namespaced ? [NAMESPACE] : [],
    queryDimensions: kind.namespaced ? [NAMESPACE, NAME] : [NAME],
    representations: [{ id, revision: id }],
    capabilities: [{ operation: 'enumerate', scope: [] }],
  };
}

/** The kinds the fake catalog serves to begin with. `fake.reset` is given them. */
let everything: readonly ResourceType[] = [];

/** What `useConnectionMetadata` answers (the runtime's own shape, `connection/metadata.ts`), with the snapshot left as the test writes it. Nothing read: the runtime's own first state. */
type Metadata = {
  supported: boolean | undefined;
  transportAvailable: boolean;
  snapshot: unknown;
  isLoading: boolean;
  error: unknown;
};

const NO_METADATA: Metadata = {
  supported: undefined,
  transportAvailable: false,
  snapshot: undefined,
  isLoading: false,
  error: undefined,
};

type World = {
  phase: ConnectionReadinessPhase;
  /** What the readiness says beside the phase (`useConnectionReadiness().message`). */
  message: string | undefined;
  connections: readonly { readonly id: string; readonly name?: string; readonly labels?: Readonly<Record<string, unknown>> }[];
  connectionsPending: boolean;
  /** The catalog; undefined while it has not answered. */
  types: readonly ResourceType[] | undefined;
  metadata: Metadata;
};

const initial = (): World => ({
  phase: 'connected',
  message: undefined,
  connections: [{ id: 'kind-a' }],
  connectionsPending: false,
  types: everything,
  metadata: NO_METADATA,
});

let world = initial();
let version = 0;
const listeners = new Set<() => void>();

let reads: FakeRead[] = [];
/** The reads that have an observer, by request key. */
let live = new Map<string, FakeRead>();
let sequence = 0;
const targets = new Map<string, ResolvedResourceTarget>();

const connect = vi.fn(() => Promise.resolve());
const retry = vi.fn(() => Promise.resolve());
const refetch = vi.fn(() => Promise.resolve());
const metadataRefresh = vi.fn(() => Promise.resolve());

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getVersion = (): number => version;

function notify(): void {
  version += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

const inFlight = (): readonly FakeRead[] =>
  reads.filter((read) => read.state === 'pending' && read.observers > 0);

/** What a request key says: the key is the JSON of the request and whether it is a collection (a read of the same key is one read). */
type ReadKey = {
  readonly request: {
    readonly targetId: string;
    readonly request: {
      readonly pageSize: number;
      readonly target: { readonly type: string; readonly route: { readonly connection: string }; readonly scope: QueryScope };
    };
  };
  readonly collection: boolean;
};

/** The namespaces a target was resolved for: the values of a oneOf constraint on the namespace dimension, none for any. */
function namespacesOf(scope: QueryScope): readonly string[] | undefined {
  const entry = scope.find((constraint) => constraint.dimension === 'namespace');
  return entry?.match === 'oneOf' ? entry.values : undefined;
}

/** What a binding's key says: the key is the JSON of the binding, which a read of the collection of one type is. */
type BindingKey = { readonly binding: { readonly plugin: string; readonly connection: string; readonly type: string; readonly scope?: QueryScope }; readonly collection: true };

/** The page that a binding's reader is told early is at most this many records (the host's own cap). */
const BINDING_PAGE = 256;

function start(key: string): FakeRead {
  // The key is made by `useFakeResources` or `useFakeBinding` below; parsing it back is how a read knows what it was asked.
  const parsed = JSON.parse(key) as ReadKey | BindingKey;
  sequence += 1;
  const read: FakeRead = 'binding' in parsed
    ? {
      id: sequence,
      key,
      // The target the fake resolves for the same type and scope (`useFakeTarget`): its label is how the read stamps the rows it answers.
      targetId: JSON.stringify([parsed.binding.connection, parsed.binding.type, parsed.binding.scope ?? null]),
      type: parsed.binding.type,
      pageSize: BINDING_PAGE,
      collection: true,
      connection: parsed.binding.connection,
      namespaces: namespacesOf(parsed.binding.scope ?? []),
      observers: 0,
      state: 'pending',
      page: undefined,
      error: undefined,
      early: undefined,
    }
    : {
      id: sequence,
      key,
      targetId: parsed.request.targetId,
      type: parsed.request.request.target.type,
      pageSize: parsed.request.request.pageSize,
      collection: parsed.collection,
      connection: parsed.request.request.target.route.connection,
      namespaces: namespacesOf(parsed.request.request.target.scope),
      observers: 0,
      state: 'pending',
      page: undefined,
      error: undefined,
      early: undefined,
    };
  reads.push(read);
  live.set(key, read);
  return read;
}

/** A component observes a request key. The first observer starts the read; the last one to leave drops it. */
function observe(key: string): () => void {
  const read = live.get(key) ?? start(key);
  read.observers += 1;
  return () => {
    read.observers -= 1;
    if (read.observers === 0) {
      live.delete(key);
      if (read.state === 'pending') {
        read.state = 'cancelled';
      }
    }
  };
}

function useWorld(): void {
  useSyncExternalStore(subscribe, getVersion);
}

function useFakeConnections(_options: { readonly plugin: string }) {
  useWorld();
  return {
    connections: {
      data: world.connectionsPending ? undefined : world.connections,
      isPending: world.connectionsPending,
    },
  };
}

function useFakeReadiness({
  enabled = true,
}: {
  readonly pluginID?: string;
  readonly connectionID: string;
  readonly enabled?: boolean;
}) {
  useWorld();
  return { phase: enabled ? world.phase : 'checking', message: world.message, connect, retry };
}

/** The facts of a connection, as the runtime's hook answers them: nothing for a connection it is not asked about. */
function useFakeMetadata({
  connectionID,
  enabled = true,
}: {
  readonly pluginID?: string;
  readonly connectionID: string | undefined;
  readonly enabled?: boolean;
}) {
  useWorld();
  return {
    ...(connectionID === undefined || !enabled ? NO_METADATA : world.metadata),
    refresh: metadataRefresh,
  };
}

function useFakeResourceTypes({
  enabled = true,
}: {
  readonly pluginID?: string;
  readonly route: AccessRoute;
  readonly enabled?: boolean;
}) {
  useWorld();
  return { resourceTypes: { data: enabled ? world.types : undefined, error: null, refetch } };
}

function useFakeTarget({
  route,
  type,
  scope,
  enabled = true,
}: {
  readonly pluginID?: string;
  readonly route: AccessRoute;
  readonly type: string;
  readonly scope?: QueryScope;
  readonly enabled?: boolean;
}) {
  useWorld();
  // The backend refuses a namespace for a type that lives in none (INVALID_REQUEST): a hook that asks for one gets an error and no target.
  const known = enabled ? (world.types ?? []).find((candidate) => candidate.type === type) : undefined;
  const refused = known !== undefined && (scope?.some(({ dimension }) => dimension === 'namespace') ?? false) && !known.queryDimensions.some(({ name }) => name === 'namespace');
  const error = refused ? NAMESPACE_REFUSED : null;
  const representation = known?.representations[0]?.id;
  const isFetching = false;
  const served = enabled && !refused && world.phase === 'connected' && representation !== undefined;
  if (!served) {
    return { data: undefined, error, isFetching, refetch };
  }

  const targetId = JSON.stringify([route.connection, type, scope ?? null]);
  const target = targets.get(targetId) ?? {
    targetId,
    target: {
      route,
      provider: 'kubernetes',
      authority: 'local:test',
      type,
      scope: scope ?? [{ dimension: 'namespace', match: 'any' }],
      representation,
    },
    authority: { continuity: 'connectionLocal', limitations: [] },
    catalogRevision: 'revision-1',
  };
  targets.set(targetId, target);
  return { data: target, error, isFetching, refetch };
}

function useFakeResources({ request, collection = false }: UseResourcesOptions) {
  useWorld();
  const key = request === undefined ? undefined : JSON.stringify({ request, collection });
  useEffect(() => {
    if (key === undefined) {
      return undefined;
    }

    return observe(key);
  }, [key]);

  const read = key === undefined ? undefined : live.get(key);
  const view = read?.state === 'answered' ? read.page?.view : undefined;
  const source: HostSourceStatus | undefined = view === undefined ? undefined : {
    state: 'finished',
    mode: 'snapshot',
    count: view.count,
    coverage: view.coverage,
    continuity: view.continuity,
  };
  return {
    resources: {
      data: read?.state === 'answered' ? read.page : undefined,
      error: read?.error ?? null,
      isPending: read === undefined || read.state === 'pending',
      isFetching: false,
      refetch,
    },
    view: undefined,
    source,
    isLive: false,
    isSyncing: false,
  };
}

const SOURCE = { owner: 'sessions', key: 'audience:digest' } as const;
const REFUSED = { code: 'FORBIDDEN', message: 'Access to this data was refused.' } as const;

/**
 * The state a binding's reader has, in the words the host tells (`DataState`; docs/views/MIGRATING.md, "The early first page"): the shapes of one reader of a source session, by what the source says. A test says what the
 * source says and reads what the reader holds; the plugin reads these and no other words.
 */
export const dataStates = {
  /** The first answer is on its way: nothing is held. */
  loading: (): DataState => ({ phase: 'loading', freshness: 'stale', coverage: 'unknown', source: SOURCE }),
  /** The early first page is held, and the snapshot is still being read: some of the rows, never all of them (`truncated: 'limit'` when the source offered more). */
  page: (truncated = true): DataState => ({ phase: 'loading', freshness: 'stale', coverage: 'partial', ...(truncated ? { truncated: 'limit' as const } : {}), asOf: '2026-12-20T10:00:00.000Z', source: SOURCE }),
  /** The snapshot is read and the source follows its cluster (`live`) or finished. `asOf` is when the host confirmed it: it changes with each snapshot. */
  ready: ({ coverage = 'complete', live = true, asOf = '2026-12-20T10:00:01.000Z' }: { readonly coverage?: DataState['coverage']; readonly live?: boolean; readonly asOf?: string } = {}): DataState => ({ phase: 'ready', freshness: live ? 'live' : 'stale', coverage, asOf, source: SOURCE }),
  /** A snapshot that is awaited again, over the rows the view holds. */
  resync: (asOf = '2026-12-20T10:00:01.000Z'): DataState => ({ phase: 'loading', freshness: 'stale', coverage: 'unknown', asOf, source: SOURCE }),
  denied: (code = 'FORBIDDEN'): DataState => ({ phase: 'denied', freshness: 'stale', coverage: 'unknown', source: SOURCE, error: { code, message: code === REFUSED.code ? REFUSED.message : 'Access to this data was refused.' } }),
  unavailable: (asOf?: string): DataState => ({ phase: 'unavailable', freshness: 'stale', coverage: 'unknown', ...(asOf === undefined ? {} : { asOf }), source: SOURCE, error: { code: 'UNAVAILABLE', message: 'This data cannot be reached right now.' } }),
  failed: (asOf?: string): DataState => ({ phase: 'failed', freshness: 'stale', coverage: 'unknown', ...(asOf === undefined ? {} : { asOf }), source: SOURCE, error: { code: 'INTERNAL', message: 'This data could not be read.' } }),
  /** The view was closed: the host's reset that says closed, or a binding that is not open. */
  idle: (): DataState => ({ phase: 'idle', freshness: 'stale', coverage: 'unknown', source: SOURCE }),
};

/** What an error of a read says, filed as the runtime files the same codes (`failedState`): a denial, a source that cannot be reached, or a failure. */
export function failureState(error: unknown, asOf?: string): DataState {
  const { code, status } = error as { readonly code?: string; readonly status?: number };
  if (status === 401 || code === 'UNAUTHORIZED') return dataStates.denied('UNAUTHORIZED');
  if (code === 'FORBIDDEN' || status === 403) return dataStates.denied();
  if (code === 'UNAVAILABLE' || status === 502 || status === 503 || status === 504) return dataStates.unavailable(asOf);
  return dataStates.failed(asOf);
}

const NO_RECORDS: readonly HostRecord[] = [];

/** What a binding's reader holds, by the read behind it: its rows and its state. */
function heldBy(read: FakeRead | undefined): { readonly data: readonly HostRecord[]; readonly state: DataState } {
  if (read === undefined || read.state === 'cancelled') return { data: NO_RECORDS, state: dataStates.loading() };
  const asOf = new Date(Date.UTC(2026, 11, 20, 10, 0, 0) + read.id * 1000).toISOString();
  if (read.state === 'failed') return { data: NO_RECORDS, state: failureState(read.error) };
  if (read.state === 'answered') {
    const records = read.page?.records ?? NO_RECORDS;
    return read.error === undefined || read.error === null
      ? { data: records, state: dataStates.ready({ asOf, live: false }) }
      : { data: records, state: failureState(read.error, asOf) };
  }

  return read.early === undefined ? { data: NO_RECORDS, state: dataStates.loading() } : { data: read.early, state: dataStates.page() };
}

/** What the graph says of one type in a count: a number, a number that a bound stopped, or the reason the host has none. */
export type CountSpec = { readonly n: number; readonly atLeast?: boolean } | { readonly reason: 'pending' | 'refused' | 'neverRecorded' | 'notCounted' };

/** A graph binding a component holds open, as the host would hold its upstream. */
export type FakeGraph = {
  /** The namespace the find counts in; none for every namespace and for the kinds that live in none. */
  readonly namespace: string | undefined;
  readonly connection: string;
  readonly types: readonly string[];
  observers: number;
};

type GraphFind = Extract<PluginGraphBinding, { readonly read: 'find' }>;

/** The state of a binding that is not open: the same object, as the host's. */
const IDLE_GRAPH: DataState = dataStates.idle();

/** What the graph counts, by type and namespace (`fake.count`): the row of a type that no one scripted is `neverRecorded`. */
let counted = new Map<string, CountSpec>();
/** The state every graph binding is in: ready and followed unless a test says otherwise (`fake.graphState`). */
let graphStanding: DataState = dataStates.ready();
let graphs: FakeGraph[] = [];
let graphLive = new Map<string, FakeGraph>();
let graphPeak = 0;
/** The answer of a binding for one version of the world, so that a render that changed nothing is told the same object. */
let graphAnswers = new Map<string, { readonly version: number; readonly answer: GraphAnswers['find'] }>();

function observeGraph(key: string, binding: GraphFind): () => void {
  let graph = graphLive.get(key);
  if (graph === undefined) {
    const { request } = binding;
    graph = { namespace: request.scope?.[0]?.value, connection: request.target.route.connection, types: request.count?.types ?? [], observers: 0 };
    graphs.push(graph);
    graphLive.set(key, graph);
  }

  const held = graph;
  held.observers += 1;
  graphPeak = Math.max(graphPeak, graphLive.size);
  return () => {
    held.observers -= 1;
    if (held.observers === 0) {
      graphLive.delete(key);
    }
  };
}

function findAnswer(key: string, binding: GraphFind): GraphAnswers['find'] {
  const held = graphAnswers.get(key);
  if (held?.version === version) {
    return held.answer;
  }

  const { request } = binding;
  const namespace = request.scope?.[0]?.value ?? '';
  const rows = (request.count?.types ?? []).map((type) => {
    const spec = counted.get(`${type}|${namespace}`) ?? counted.get(`${type}|`) ?? { reason: 'neverRecorded' as const };
    return { plugin: 'kubernetes', connection: request.target.route.connection, type, ...('reason' in spec ? { reason: spec.reason } : { count: { n: spec.n, atLeast: spec.atLeast ?? false } }) };
  });
  const answer = { matches: [], counts: rows, next: '' } as unknown as GraphAnswers['find'];
  graphAnswers.set(key, { version, answer });
  return answer;
}

/**
 * The runtime's `useBinding`, for the sources the plugin reads: a `resources` binding, whose read starts when a binding key appears, as a collection's does, and answers as the test says (`fake.page`, `fake.answer`); and a page's `graph` binding of a find
 * that counts, whose answer is what the test says the graph counts (`fake.count`) in the state it says (`fake.graphState`).
 */
function useFakeBinding(binding: Binding | PluginGraphBinding | undefined) {
  useWorld();
  const graph = binding?.source === 'graph' ? (binding as GraphFind) : undefined;
  const graphKey = graph === undefined || world.phase !== 'connected' ? undefined : JSON.stringify(graph);
  useEffect(() => {
    if (graph === undefined || graphKey === undefined) {
      return undefined;
    }

    return observeGraph(graphKey, graph);
    // The key names the binding: a new object that says the same is no new binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphKey]);
  const key = binding === undefined || binding.source === 'graph' || world.phase !== 'connected' ? undefined : JSON.stringify({ binding, collection: true });
  useEffect(() => {
    if (key === undefined) {
      return undefined;
    }

    return observe(key);
  }, [key]);

  if (graph !== undefined) {
    if (graphKey === undefined) {
      return { data: undefined, state: IDLE_GRAPH, refresh: refetch };
    }

    return { data: graphStanding.phase === 'ready' ? findAnswer(graphKey, graph) : undefined, state: graphStanding, refresh: refetch };
  }

  const read = key === undefined ? undefined : live.get(key);
  // A binding that is not open holds nothing: no data for no binding, and no rows for one that waits for its connection.
  const { data, state } = key === undefined ? { data: binding === undefined ? undefined : NO_RECORDS, state: IDLE_GRAPH } : heldBy(read);
  return { data, state, refresh: refetch };
}

/** The runtime's hooks, as fakes of one world. A test mocks `@omniviewdev/runtime/ui/v2` with them (`vi.mock`, spreading the actual module first) and reads their calls like any other mock's. */
export const hooks = {
  useBinding: vi.fn(useFakeBinding),
  useConnections: vi.fn(useFakeConnections),
  useConnectionReadiness: vi.fn(useFakeReadiness),
  useResourceTypes: vi.fn(useFakeResourceTypes),
  useResolvedResourceTarget: vi.fn(useFakeTarget),
  useResources: vi.fn(useFakeResources),
  useConnectionMetadata: vi.fn(useFakeMetadata),
};

/** The records a read answers, as the host's records of the target the read was resolved for. */
function stamped(records: readonly HostRecord[], read: FakeRead): readonly HostRecord[] {
  const target = targets.get(read.targetId)?.target;
  if (target === undefined) throw new Error('The fixture received a page for a target it never resolved.');
  return records.map((row) => ({
    ...row, targetId: read.targetId, route: target.route,
    record: {
      ...row.record,
      reference: { ...row.record.reference, address: { ...row.record.reference.address, provider: target.provider, authority: target.authority, type: target.type } },
      representation: { id: target.representation, revision: target.representation },
    },
  }));
}

function pageOf(outcome: Exclude<Outcome, { readonly error: unknown }>, read: FakeRead): ResourceView {
  const target = targets.get(read.targetId)?.target;
  if (target === undefined) throw new Error('The fixture received a page for a target it never resolved.');
  return {
    records: stamped(outcome.records ?? [], read),
    sourcePage: {
      ...(outcome.count === undefined ? {} : { count: outcome.count }),
      nextCursor: outcome.nextCursor,
      coverage: { kind: 'complete', paths: [] },
      consistency: 'snapshot',
    },
    view: read.collection ? {
      viewGeneration: String(read.id),
      readableGeneration: String(read.id),
      continuity: 'bestEffort',
      coverage: { enumeration: 'exhausted', consistency: 'bestEffort', limitations: [] },
      count: outcome.count ?? { kind: 'unknown' },
    } : undefined,
  } as ResourceView;
}

/** The world the fake runtime holds, and the reads it has seen. */
export const fake = {
  /** Back to a connected connection, `kind-a`, that serves every kind it is given, with no read ever made. Call it before each test. */
  reset(kinds: readonly CatalogKind[]): void {
    everything = kinds.map(catalogType);
    world = initial();
    reads = [];
    live = new Map();
    sequence = 0;
    counted = new Map();
    graphStanding = dataStates.ready();
    graphs = [];
    graphLive = new Map();
    graphPeak = 0;
    graphAnswers = new Map();
    targets.clear();
    version = 0;
    for (const mock of [connect, retry, refetch, metadataRefresh, ...Object.values(hooks)]) {
      mock.mockClear();
    }
  },

  /** The connection's `retry` of a failed check and the collections' `refetch`, which a Retry and a Refresh ask for; and the facts' `refresh`. */
  connectionRetry: retry,
  refetch,
  metadataRefresh,

  /** Changes the world, and tells every component that reads it. Call it inside `act`. */
  set(patch: Partial<World>): void {
    world = { ...world, ...patch };
    notify();
  },

  /** The kinds the catalog serves, from now on. */
  serve(kinds: readonly CatalogKind[]): void {
    fake.set({ types: kinds.map(catalogType) });
  },

  /** What the graph counts of a type, in a namespace or (with none) in every namespace and for a type that lives in none, until the test says otherwise. Call it inside `act` once components are mounted. */
  count(type: string, spec: CountSpec, namespace?: string): void {
    counted.set(`${type}|${namespace ?? ''}`, spec);
    notify();
  },

  /** The state every graph binding is in from now on (`dataStates`): ready and followed to begin with. Call it inside `act` once components are mounted. */
  graphState(state: DataState): void {
    graphStanding = state;
    notify();
  },

  /** Every graph binding that was opened, in the order they opened. */
  get graphs(): readonly FakeGraph[] {
    return graphs;
  },

  /** The graph bindings that are held open now. */
  openGraphs(): readonly FakeGraph[] {
    return [...graphLive.values()];
  },

  /** The most graph bindings that were held open at once. */
  get graphPeak(): number {
    return graphPeak;
  },

  /** Every read that was started, in the order they started. */
  get reads(): readonly FakeRead[] {
    return reads;
  },

  /** The reads that are in flight now (observed and not answered), in the order they started. */
  pending(filter: (read: FakeRead) => boolean = () => true): readonly FakeRead[] {
    return inFlight().filter(filter);
  },

  /** The reads that were dropped while they were in flight. */
  cancelled(): readonly FakeRead[] {
    return reads.filter((read) => read.state === 'cancelled');
  },

  /** The connection's `connect`: a read never calls it. */
  connect,

  /** Answers one read, from outside React: call it inside `act`. */
  answer(read: FakeRead, outcome: Outcome = { count: { kind: 'exact', value: '1' } }): void {
    if (read.state !== 'pending') {
      throw new Error(`The read of ${read.type} is ${read.state}: it cannot be answered`);
    }

    if ('error' in outcome) {
      read.state = 'failed';
      read.error = outcome.error;
    } else {
      read.state = 'answered';
      read.page = pageOf(outcome, read);
    }

    notify();
  },

  /**
   * A read that answered and then failed to refresh, as a control plane that stops answering under an open page does: the page it held stays, with the failure beside it, as the runtime's query keeps the data of a
   * refetch that failed. Call it inside `act`.
   */
  degrade(read: FakeRead, error: unknown): void {
    if (read.state !== 'answered') {
      throw new Error(`The read of ${read.type} is ${read.state}: it holds no page to keep`);
    }

    read.error = error;
    notify();
  },

  /** Tells a binding's read the early first page of its snapshot (`first: 'page'`): some of the rows, while the snapshot is still being read. Call it inside `act`. */
  page(read: FakeRead, records: readonly HostRecord[]): void {
    if (read.state !== 'pending') {
      throw new Error(`The read of ${read.type} is ${read.state}: it cannot be told a page`);
    }

    read.early = stamped(records.slice(0, BINDING_PAGE), read);
    notify();
  },
};
