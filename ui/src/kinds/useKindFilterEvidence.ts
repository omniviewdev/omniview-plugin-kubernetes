import type { ListFilterSource } from '@omniviewdev/runtime/ui/pages/v1';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { KindRow } from './definition';

export type FilterEvidence = ListFilterSource<KindRow>['filtering'];

/**
 * What a list holds of the host's reply, in the words the evidence needs: the rows are the early first page, or a committed snapshot.
 */
export type Reply = {
  /**
   * Which snapshot: the time the host last confirmed it (`DataState.asOf`) and the publication it was told in (`publicationOf`). The time is the session's and does not move when a view is built again and told the same snapshot anew, so it is the
   * publication that is new for each snapshot the host publishes, and for no change that follows it. A page is no snapshot and has none.
   */
  readonly generation: string | undefined;
  /** The host vouches for the reply now: its binding is `ready`. A snapshot that is read again, and a page, are not. */
  readonly readable: boolean;
  /** What the reply says of the set it is a part of. */
  readonly enumeration: 'unknown' | 'partial' | 'exhausted';
};
type ConnectionObservation = 'lost' | 'ready';
type ConnectionFence = { readonly revision: number; readonly lost: boolean };
const ALL_GENERATIONS = Symbol.for('omniview.kubernetes.filter-retired-target');
type Generation = string | undefined | typeof ALL_GENERATIONS;
type Receipts = ReadonlyMap<Generation, boolean>; // true for revocation, false for lost freshness
// A target entry bars its old finite page too, which has no snapshot generation.
type ReadFence = { readonly revision: number; readonly targets: ReadonlyMap<string, Receipts> };

type AuthorityLedger = {
  readonly observers: Set<() => void>;
  readonly connections: Map<string, ConnectionFence>;
  readonly reads: Map<string, ReadFence>;
  attempts?: Map<string, number>;
  /** The epoch (`<connection revision>:<read revision>`) at which a context (binding, scope and target) last held a readable reply: what a stale reply may keep on screen. */
  certified?: Map<string, string>;
  fenceCount?: number;
  pending: number;
  unverifiable: boolean;
};

// Tab memory and its retirement proofs share a window lifetime, including a compatible bundle reload.
// Keep retirement proofs, not visited scopes or filter operands. Do not evict and expose a retired receipt.
const MAX_FENCES = 4096;
const LEDGER = Symbol.for('omniview.kubernetes.filter-authority.v1');
const owner = globalThis as typeof globalThis & { [LEDGER]?: AuthorityLedger };
const ledger: AuthorityLedger = owner[LEDGER] ??= { observers: new Set(), connections: new Map(), reads: new Map(), pending: 0, unverifiable: false };
const attempts = ledger.attempts ??= new Map<string, number>();
const certified = ledger.certified ??= new Map<string, string>();
const subscribeIdle = () => () => {};

function subscribe(observer: () => void): () => void {
  ledger.observers.add(observer);
  return () => { ledger.observers.delete(observer); };
}

function publishAuthority(): void {
  for (const observer of ledger.observers) observer();
}

function reserveFence(): boolean {
  let count = ledger.fenceCount;
  if (count === undefined) {
    count = ledger.connections.size + attempts.size;
    for (const read of ledger.reads.values()) {
      for (const receipts of read.targets.values()) count += receipts.size;
    }
  }
  if (count >= MAX_FENCES) {
    ledger.unverifiable = true;
    return false;
  }
  ledger.fenceCount = count + 1;
  return true;
}

// A digest is a pure function of its descriptor, so a settled one is kept for every mount of the window: a page that opens again meets its identities in its first render and starts no job.
// Only a digest that succeeded is kept. The least recently used goes first.
const MAX_DIGESTS = 512;
const digests = new Map<string, string>();

function cachedDigest(descriptor: string): string | undefined {
  const digest = digests.get(descriptor);
  if (digest !== undefined) {
    digests.delete(descriptor);
    digests.set(descriptor, digest);
  }
  return digest;
}

function rememberDigest(descriptor: string, digest: string): void {
  digests.delete(descriptor);
  digests.set(descriptor, digest);
  if (digests.size > MAX_DIGESTS) digests.delete(digests.keys().next().value!);
}

async function digestIdentity(descriptor: string): Promise<string | null> {
  const known = cachedDigest(descriptor);
  if (known !== undefined) return known;
  try {
    const bytes = new TextEncoder().encode(descriptor);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    rememberDigest(descriptor, hex);
    return hex;
  } catch {
    return null;
  }
}

type DigestJob = { readonly descriptor: string; readonly promise: Promise<string | null> };

/** A completed digest from an earlier descriptor never supplies identity. */
function useIdentityDigest(descriptor: string | undefined) {
  const job = useRef<DigestJob | undefined>(undefined);
  const [result, setResult] = useState<{ readonly descriptor: string; readonly digest: string | null }>();
  const start = useCallback((descriptor: string) => {
    const promise = digestIdentity(descriptor);
    const current = { descriptor, promise };
    job.current = current;
    void promise.then((digest) => {
      if (job.current === current) setResult({ descriptor, digest });
    });
  }, []);
  const known = descriptor === undefined ? undefined : cachedDigest(descriptor);
  useLayoutEffect(() => {
    if (descriptor === undefined || known !== undefined) return;
    start(descriptor);
    return () => { job.current = undefined; };
  }, [descriptor, known, start]);
  const digest = known ?? (result?.descriptor === descriptor ? result?.digest : undefined);
  const retry = useCallback(() => {
    if (descriptor === undefined || digest !== null) return;
    setResult(undefined);
    start(descriptor);
  }, [descriptor, digest, start]);
  return { job, digest, retry };
}

function observeConnection(route: string, observation: ConnectionObservation | undefined): boolean {
  if (observation === undefined || ledger.unverifiable) return false;
  const previous = ledger.connections.get(route);
  if (observation === 'lost' && previous?.lost !== true) {
    if (previous === undefined && !reserveFence()) return true;
    ledger.connections.set(route, { revision: (previous?.revision ?? 0) + 1, lost: true });
    return true;
  }
  if (observation === 'ready' && previous?.lost === true) {
    ledger.connections.set(route, { revision: previous.revision, lost: false });
    return true;
  }
  return false;
}

/** Keep unsafe receipts across tabs and remounts, even after a different receipt becomes readable. */
function fenceRead(binding: string, targetId: string, generation: Generation, revoked: boolean): boolean {
  if (ledger.unverifiable) return false;
  const previous = ledger.reads.get(binding);
  const previousTarget = previous?.targets.get(targetId);
  const previousReceipt = previousTarget?.get(generation);
  if (previousTarget?.get(ALL_GENERATIONS) === true || previousReceipt === true || previousReceipt === revoked) return false;
  if (previousReceipt === undefined && !reserveFence()) return true;

  const receipts = new Map<Generation, boolean>(previousTarget);
  receipts.set(generation, revoked);
  const targets = new Map<string, Receipts>(previous?.targets);
  targets.set(targetId, receipts);
  ledger.reads.set(binding, { revision: (previous?.revision ?? 0) + (revoked ? 1 : 0), targets });
  return true;
}

const attemptKey = (route: string, kindType: string, scopeHash: string): string => JSON.stringify([route, kindType, scopeHash]);

function retireAttempt(key: string): void {
  if (ledger.unverifiable) return;
  const revision = attempts.get(key);
  if (revision === undefined && !reserveFence()) return;
  attempts.set(key, (revision ?? 0) + 1);
}

// Finish a retirement proof even if its initial digest failed or the refusing view has unmounted.
function fenceWhenHashed(descriptor: string, promise: Promise<string | null> | undefined, fence: (hash: string) => void): void {
  if (ledger.unverifiable) return;
  if (++ledger.pending === 1) publishAuthority();
  void (async () => {
    const initial = promise === undefined ? undefined : await promise;
    const hash = initial ?? await digestIdentity(descriptor);
    if (hash === null) ledger.unverifiable = true;
    else fence(hash);
    ledger.pending--;
    publishAuthority();
  })();
}

type EvidenceInput = {
  readonly attempt: string;
  readonly route: string | undefined;
  readonly kindType: string;
  readonly binding: string | undefined;
  readonly targetId: string | undefined;
  readonly supersededBinding?: string | undefined;
  readonly access: FilterEvidence['access'];
  /** The rows were received under another authority or target than the one admitted. They are stale (never fresh again in their generation) but are never kept on screen: no receipt names them. */
  readonly misplaced: boolean;
  readonly connection: ConnectionObservation | undefined;
  readonly revoked: boolean;
  readonly snapshot: Reply | undefined;
  readonly page: Reply | undefined;
};

type Receipt = Pick<EvidenceInput, 'route' | 'kindType' | 'attempt' | 'binding' | 'targetId'> & { readonly generation: string | undefined };

export function useKindFilterEvidence({
  attempt, route, kindType, binding, targetId, supersededBinding, access: observed, misplaced, connection, revoked, snapshot, page,
}: EvidenceInput) {
  const [previous, setReceipt] = useState<Receipt>();
  const before = previous?.route === route && previous?.kindType === kindType && previous?.attempt === attempt ? previous : undefined;
  const context = binding ?? before?.binding;
  const target = targetId ?? before?.targetId;
  const generation = snapshot?.generation;
  const lastGeneration = generation ?? (context === before?.binding && target === before?.targetId ? before?.generation : undefined);
  if (route !== undefined && (context !== before?.binding || target !== before?.targetId || lastGeneration !== before?.generation)) {
    setReceipt({ route, kindType, attempt, binding: context, targetId: target, generation: lastGeneration });
  }

  const { job: bindingJob, digest: bindingHash, retry: retryBinding } = useIdentityDigest(context);
  const { job: scopeJob, digest: scopeHash, retry: retryScope } = useIdentityDigest(route === undefined ? undefined : attempt);
  const scopeKey = useMemo(() => route !== undefined && typeof scopeHash === 'string' ? attemptKey(route, kindType, scopeHash) : undefined,
    [route, kindType, scopeHash]);
  const observe = route === undefined ? subscribeIdle : subscribe;
  const read = useSyncExternalStore(observe, () => typeof bindingHash === 'string' ? ledger.reads.get(bindingHash) : undefined);
  const connectionFence = useSyncExternalStore(observe, () => route === undefined ? undefined : ledger.connections.get(route));
  const attemptRevision = useSyncExternalStore(observe, () => scopeKey === undefined ? 0 : attempts.get(scopeKey) ?? 0);
  const authority = useSyncExternalStore(observe, () => ledger.unverifiable ? 'unverifiable' : ledger.pending > 0 ? 'pending' : 'verified');
  const readRevision = (read?.revision ?? 0) + attemptRevision;
  const connectionRevision = connectionFence?.revision ?? 0;
  // Every refusal and every lost connection moves the epoch on. A context that held a readable reply in the current epoch has not been withdrawn since. The two counters are compared as a pair, as the context key
  // does: a sum of them could meet a value an earlier pair had.
  const epoch = `${String(connectionRevision)}:${String(readRevision)}`;
  const certifiedKey = useMemo(() => typeof bindingHash === 'string' && typeof scopeHash === 'string' && targetId !== undefined
    ? JSON.stringify([bindingHash, scopeHash, targetId]) : undefined, [bindingHash, scopeHash, targetId]);
  const certifiedEpoch = useSyncExternalStore(observe, () => certifiedKey === undefined ? undefined : certified.get(certifiedKey));

  useLayoutEffect(() => {
    if (route !== undefined && observeConnection(route, connection)) publishAuthority();
  }, [route, connection]);
  const unboundRefusal = revoked && connection !== 'lost' && (context === undefined || target === undefined);
  useLayoutEffect(() => {
    // An unbound refusal knows the kind and requested scope, not the whole connection. A cached digest has no job: the proof then takes it from the cache.
    const job = scopeJob.current;
    if (unboundRefusal && route !== undefined) {
      fenceWhenHashed(attempt, job?.descriptor === attempt ? job.promise : undefined, (hash) => retireAttempt(attemptKey(route, kindType, hash)));
    }
  }, [unboundRefusal, route, kindType, attempt, scopeJob]);
  useLayoutEffect(() => {
    if (connection === 'lost' || context === undefined || target === undefined) return;
    // A successful finite refetch can reuse its target ID. Only a refusal retires that finite receipt.
    if (!revoked && (observed !== 'stale' || lastGeneration === undefined)) return;
    if (typeof bindingHash === 'string') {
      if (fenceRead(bindingHash, target, lastGeneration, revoked)) publishAuthority();
    } else {
      const job = bindingJob.current;
      fenceWhenHashed(context, job?.descriptor === context ? job.promise : undefined,
        (hash) => fenceRead(hash, target, lastGeneration, revoked));
    }
  }, [connection, revoked, observed, context, target, lastGeneration, bindingHash, bindingJob]);
  useLayoutEffect(() => {
    if (supersededBinding !== undefined && targetId !== undefined) {
      fenceWhenHashed(supersededBinding, undefined, (hash) => fenceRead(hash, targetId, ALL_GENERATIONS, true));
    }
  }, [supersededBinding, targetId]);

  const receipts = targetId === undefined ? undefined : read?.targets.get(targetId);
  // The host must vouch for the snapshot now, and this exact one must not have been fenced.
  const targetRetired = receipts?.get(ALL_GENERATIONS) === true;
  const fresh = !targetRetired && (snapshot !== undefined
    ? snapshot.readable && generation !== undefined && !receipts?.has(generation)
    : receipts === undefined);
  const deniedReceipt = targetRetired || receipts?.get(generation) === true;
  const failedDigest = bindingHash === null || scopeHash === null;
  const canRetryIdentity = authority !== 'unverifiable' && failedDigest && typeof globalThis.crypto?.subtle?.digest === 'function';
  const identityFailure: 'retry' | 'unavailable' | undefined = canRetryIdentity ? 'retry' : failedDigest || authority === 'unverifiable' ? 'unavailable' : undefined;
  const retryIdentity = useCallback(() => {
    if (!canRetryIdentity) return false;
    retryBinding();
    retryScope();
    return true;
  }, [canRetryIdentity, retryBinding, retryScope]);
  const unavailable = identityFailure !== undefined || connection === 'lost' || connectionFence?.lost;
  const access = observed === 'denied' ? observed : unavailable ? 'unavailable' : observed !== 'readable' ? observed
    : (snapshot !== undefined || page !== undefined) && !fresh ? 'stale' : 'readable';
  const bound = typeof bindingHash === 'string' && typeof scopeHash === 'string' && authority === 'verified';
  useLayoutEffect(() => {
    // A reply this context held readable is what a stale one may keep on screen, until a refusal or a lost connection moves the epoch on. A stale reply of a context that never held one, or rows
    // received under another authority, are never kept: they were never vouched for.
    if (certifiedKey !== undefined && bound && access === 'readable' && fresh && certifiedEpoch !== epoch && (certifiedEpoch !== undefined || certified.size < MAX_FENCES)) {
      certified.set(certifiedKey, epoch);
      // Other observers of the ledger, and a memoised snapshot of this one, learn of the receipt now and not by chance of a later render.
      publishAuthority();
    }
  }, [certifiedKey, bound, access, fresh, certifiedEpoch, epoch]);
  const kept = access === 'stale' && certifiedEpoch === epoch;
  const showReceipt = bound && !deniedReceipt && !misplaced && ((access === 'readable' && fresh) || kept);
  const received = !showReceipt ? 'none' : snapshot !== undefined ? 'snapshot' : page !== undefined ? 'page' : 'none';
  const enumeration = access !== 'readable' ? 'unknown'
    : received === 'snapshot' ? snapshot?.enumeration ?? 'unknown'
      : received === 'page' ? page?.enumeration ?? 'unknown' : 'unknown';
  return useMemo(() => ({
    filtering: {
      contextKey: bound ? `sha256-v1:${bindingHash}:${scopeHash}:${connectionRevision}:${readRevision}` : 'pending',
      access,
      received,
      enumeration,
    } satisfies FilterEvidence,
    identityFailure,
    retryIdentity,
  }), [bound, bindingHash, scopeHash, connectionRevision, readRevision, access, received, enumeration, identityFailure, retryIdentity]);
}
