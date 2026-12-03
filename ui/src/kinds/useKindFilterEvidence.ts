import type { ResourceView } from '@omniviewdev/runtime/ui/v1';
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { ListFilterSource } from '../contract/page';

import type { KindRow } from './definition';

export type FilterEvidence = ListFilterSource<KindRow>['filtering'];
type ConnectionObservation = 'lost' | 'ready';
type ConnectionFence = { readonly revision: number; readonly lost: boolean };
type Receipts = ReadonlyMap<string | undefined, boolean>; // true for revocation, false for lost freshness
// A target entry bars its old finite page too, which has no snapshot generation.
type ReadFence = { readonly revision: number; readonly targets: ReadonlyMap<string, Receipts> };

type AuthorityLedger = {
  readonly observers: Set<() => void>;
  readonly connections: Map<string, ConnectionFence>;
  readonly reads: Map<string, ReadFence>;
  pending: number;
  unverifiable: boolean;
};

// Tab memory and its retirement proofs share a window lifetime, including a compatible bundle reload.
// Only opaque binding digests with observed losses are retained here, not visited scopes.
const LEDGER = Symbol.for('omniview.kubernetes.filter-authority.v1');
const owner = globalThis as typeof globalThis & { [LEDGER]?: AuthorityLedger };
const ledger: AuthorityLedger = owner[LEDGER] ??= { observers: new Set(), connections: new Map(), reads: new Map(), pending: 0, unverifiable: false };
const subscribeIdle = () => () => {};

function subscribe(observer: () => void): () => void {
  ledger.observers.add(observer);
  return () => { ledger.observers.delete(observer); };
}

function publishAuthority(): void {
  for (const observer of ledger.observers) observer();
}

async function digestIdentity(descriptor: string): Promise<string | null> {
  try {
    const bytes = new TextEncoder().encode(descriptor);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

type DigestJob = { readonly descriptor: string; readonly promise: Promise<string | null> };

/** A completed digest from an earlier descriptor never supplies identity. */
function useIdentityDigest(descriptor: string | undefined) {
  const job = useRef<DigestJob | undefined>(undefined);
  const [result, setResult] = useState<{ readonly descriptor: string; readonly digest: string | null }>();
  useLayoutEffect(() => {
    if (descriptor === undefined) return;
    const promise = digestIdentity(descriptor);
    const current = { descriptor, promise };
    job.current = current;
    void promise.then((digest) => {
      if (job.current === current) setResult({ descriptor, digest });
    });
    return () => { job.current = undefined; };
  }, [descriptor]);
  return { job, digest: result?.descriptor === descriptor ? result?.digest : undefined };
}

function observeConnection(route: string, observation: ConnectionObservation | undefined): boolean {
  if (observation === undefined) return false;
  const previous = ledger.connections.get(route);
  if (observation === 'lost' && previous?.lost !== true) {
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
function fenceRead(binding: string, targetId: string, generation: string | undefined, revoked: boolean): boolean {
  const previous = ledger.reads.get(binding);
  const previousTarget = previous?.targets.get(targetId);
  const previousReceipt = previousTarget?.get(generation);
  if (previousReceipt === true || previousReceipt === revoked) return false;

  const receipts = new Map<string | undefined, boolean>(previousTarget);
  receipts.set(generation, revoked);
  const targets = new Map<string, Receipts>(previous?.targets);
  targets.set(targetId, receipts);
  ledger.reads.set(binding, { revision: (previous?.revision ?? 0) + (revoked ? 1 : 0), targets });
  return true;
}

// A refusal can arrive before its digest, then unmount the wide view. Retire it anyway.
function fenceWhenHashed(job: DigestJob, target: string, generation: string | undefined, revoked: boolean): void {
  if (++ledger.pending === 1) publishAuthority();
  void job.promise.then((hash) => {
    if (hash === null) ledger.unverifiable = true;
    else fenceRead(hash, target, generation, revoked);
    ledger.pending--;
    publishAuthority();
  });
}

type EvidenceInput = {
  readonly attempt: string;
  readonly route: string | undefined;
  readonly binding: string | undefined;
  readonly targetId: string | undefined;
  readonly access: FilterEvidence['access'];
  readonly connection: ConnectionObservation | undefined;
  readonly revoked: boolean;
  readonly healthySource: boolean;
  readonly snapshot: ResourceView | undefined;
  readonly page: ResourceView | undefined;
};

type Receipt = Pick<EvidenceInput, 'route' | 'attempt' | 'binding' | 'targetId'> & { readonly generation: string | undefined };

export function useKindFilterEvidence({ attempt, route, binding, targetId, access: observed, connection, revoked, healthySource, snapshot, page }: EvidenceInput): FilterEvidence {
  const [previous, setReceipt] = useState<Receipt>();
  const before = previous?.route === route && previous?.attempt === attempt ? previous : undefined;
  const context = binding ?? before?.binding;
  const target = targetId ?? before?.targetId;
  const generation = snapshot?.view?.viewGeneration;
  const lastGeneration = generation ?? (target === before?.targetId ? before?.generation : undefined);
  if (route !== undefined && (context !== before?.binding || target !== before?.targetId || lastGeneration !== before?.generation)) {
    setReceipt({ route, attempt, binding: context, targetId: target, generation: lastGeneration });
  }

  const { job, digest: bindingHash } = useIdentityDigest(context);
  const { digest: scopeHash } = useIdentityDigest(route === undefined ? undefined : attempt);
  const observe = route === undefined ? subscribeIdle : subscribe;
  const read = useSyncExternalStore(observe, () => typeof bindingHash === 'string' ? ledger.reads.get(bindingHash) : undefined);
  const connectionFence = useSyncExternalStore(observe, () => route === undefined ? undefined : ledger.connections.get(route));
  const authority = useSyncExternalStore(observe, () => ledger.unverifiable ? 'unverifiable' : ledger.pending > 0 ? 'pending' : 'verified');

  // If the runtime refuses a target before exposing its binding, retire the route rather than guessing a scope.
  const connectionObservation = revoked && context === undefined ? 'lost' : connection;
  useLayoutEffect(() => {
    if (route !== undefined && observeConnection(route, connectionObservation)) publishAuthority();
  }, [route, connectionObservation]);
  useLayoutEffect(() => {
    if (!(revoked || observed === 'stale') || context === undefined || target === undefined) return;
    if (typeof bindingHash === 'string') {
      if (fenceRead(bindingHash, target, lastGeneration, revoked)) publishAuthority();
    } else if (bindingHash === undefined && job.current?.descriptor === context) {
      fenceWhenHashed(job.current, target, lastGeneration, revoked);
    }
  }, [revoked, observed, context, target, lastGeneration, bindingHash, job]);

  const receipts = targetId === undefined ? undefined : read?.targets.get(targetId);
  // Both the active source and this exact publication must be readable. A following status alone can describe a newer read.
  const fresh = snapshot !== undefined
    ? healthySource && generation !== undefined && snapshot.view?.readableGeneration === generation && !receipts?.has(generation)
    : receipts === undefined;
  const deniedReceipt = receipts?.get(generation) === true;
  const unavailable = bindingHash === null || scopeHash === null || authority === 'unverifiable' || connectionFence?.lost;
  const access = observed !== 'readable' ? observed : unavailable ? 'unavailable'
    : snapshot !== undefined && !fresh && !deniedReceipt ? 'stale' : 'readable';
  const bound = typeof bindingHash === 'string' && typeof scopeHash === 'string' && authority === 'verified';
  const showReceipt = bound && !deniedReceipt && ((access === 'readable' && fresh) || access === 'stale');
  const received = !showReceipt ? 'none' : snapshot !== undefined ? 'snapshot' : page !== undefined ? 'page' : 'none';
  const enumeration = access !== 'readable' ? 'unknown'
    : received === 'snapshot' ? snapshot?.view?.coverage?.enumeration ?? 'unknown'
      : received === 'page' && page?.sourcePage.nextCursor ? 'partial' : 'unknown';
  const readRevision = read?.revision ?? 0;
  const connectionRevision = connectionFence?.revision ?? 0;
  return useMemo(() => ({
    contextKey: bound ? `sha256-v1:${bindingHash}:${scopeHash}:${connectionRevision}:${readRevision}` : 'pending',
    access,
    received,
    enumeration,
  }), [bound, bindingHash, scopeHash, connectionRevision, readRevision, access, received, enumeration]);
}
