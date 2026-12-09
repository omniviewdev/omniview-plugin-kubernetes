import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { useKindFilterEvidence } from './useKindFilterEvidence';

type Input = Parameters<typeof useKindFilterEvidence>[0];
const input: Input = {
  attempt: JSON.stringify([JSON.stringify(['team-a', 'team-b']), false]),
  route: 'kubernetes/reload-test',
  kindType: 'core/v1/Pod',
  binding: 'kubernetes/reload-test/pods/representation/epoch-1',
  targetId: 'old-admission',
  access: 'readable',
  misplaced: false,
  connection: 'ready',
  revoked: false,
  healthySource: false,
  snapshot: undefined,
  page: {
    records: [],
    sourcePage: { count: { kind: 'unknown' }, coverage: { kind: 'complete', paths: [] }, consistency: 'bestEffort' },
  },
};

async function initialize(props: Input) {
  // Simulate bundle reevaluation without replacing the host window that owns tab memory.
  vi.resetModules();
  const { useKindFilterEvidence: useEvidence } = await import('./useKindFilterEvidence');
  return renderHook(useEvidence, { initialProps: props });
}

it('restores a compatible reinitialized module, but never restores a retired binding revision', async () => {
  const first = await initialize(input);
  await waitFor(() => expect(first.result.current.filtering.received).toBe('page'));
  const original = first.result.current.filtering.contextKey;
  first.unmount();

  const same = await initialize({ ...input, targetId: 'equivalent-admission' });
  await waitFor(() => expect(same.result.current.filtering.received).toBe('page'));
  expect(same.result.current.filtering.contextKey).toBe(original);

  same.rerender({ ...input, targetId: 'equivalent-admission', access: 'denied', revoked: true });
  const retired = same.result.current.filtering.contextKey;
  expect(retired).not.toBe(original);
  same.unmount();

  const current = await initialize({ ...input, targetId: 'equivalent-admission' });
  await waitFor(() => expect(current.result.current.filtering.contextKey).toBe(retired));
  expect(current.result.current.filtering).toMatchObject({ access: 'stale', received: 'none', enumeration: 'unknown' });

  current.rerender({ ...input, targetId: 'fresh-admission' });
  expect(current.result.current.filtering.received).toBe('page');
  expect(current.result.current.filtering.contextKey).toBe(retired);
});

it('keeps unsupported kinds and unbound refusals local to their kind and scope', async () => {
  const refusedScope = { ...input, route: 'kubernetes/local-refusal', binding: 'local-refusal/pods' };
  const sameKind = { ...refusedScope, attempt: JSON.stringify([JSON.stringify(['other']), false]), binding: 'local-refusal/other-pods' };
  const otherKind = { ...refusedScope, kindType: 'core/v1/Service', binding: 'local-refusal/services' };
  const original = await initialize(refusedScope);
  const namespace = await initialize(sameKind);
  const services = await initialize(otherKind);
  await waitFor(() => {
    for (const read of [original, namespace, services]) expect(read.result.current.filtering.received).toBe('page');
  });
  const originalKey = original.result.current.filtering.contextKey;
  const siblingKeys = [namespace, services].map(({ result }) => result.current.filtering.contextKey);
  original.unmount();

  const noAdmission = { ...refusedScope, binding: undefined, targetId: undefined, page: undefined };
  const refused = await initialize({ ...noAdmission, access: 'unavailable' });
  expect(refused.result.current.filtering.received).toBe('none');
  for (const [index, read] of [namespace, services].entries()) expect(read.result.current.filtering.contextKey).toBe(siblingKeys[index]);

  refused.rerender({ ...noAdmission, access: 'denied', revoked: true });
  expect(refused.result.current.filtering).toMatchObject({ access: 'denied', received: 'none' });
  refused.unmount();

  const recovered = await initialize({ ...refusedScope, targetId: 'readmitted' });
  await waitFor(() => expect(recovered.result.current.filtering.received).toBe('page'));
  expect(recovered.result.current.filtering.contextKey).not.toBe(originalKey);
  for (const [index, read] of [namespace, services].entries()) {
    expect(read.result.current.filtering).toMatchObject({ contextKey: siblingKeys[index], received: 'page' });
  }
});

it('withholds sibling lists only on the lost connection and rotates their scopes on recovery', async () => {
  const sameRoute = { ...input, route: 'kubernetes/lost-route', binding: 'lost-route/services', kindType: 'core/v1/Service' };
  const otherRoute = { ...input, route: 'kubernetes/ready-route', binding: 'ready-route/services', kindType: 'core/v1/Service' };
  const sibling = await initialize(sameRoute);
  const other = await initialize(otherRoute);
  await waitFor(() => {
    expect(sibling.result.current.filtering.received).toBe('page');
    expect(other.result.current.filtering.received).toBe('page');
  });
  const oldSibling = sibling.result.current.filtering.contextKey;
  const oldOther = other.result.current.filtering.contextKey;

  const loss = await initialize({ ...input, route: sameRoute.route, binding: undefined, targetId: undefined,
    page: undefined, access: 'unavailable', connection: 'lost', revoked: true });
  expect(sibling.result.current.filtering).toMatchObject({ access: 'unavailable', received: 'none', enumeration: 'unknown' });
  expect(other.result.current.filtering).toMatchObject({ contextKey: oldOther, received: 'page' });

  loss.rerender({ ...sameRoute, targetId: 'readmitted' });
  sibling.rerender({ ...sameRoute, targetId: 'readmitted' });
  await waitFor(() => expect(sibling.result.current.filtering.received).toBe('page'));
  expect(sibling.result.current.filtering.contextKey).not.toBe(oldSibling);
  expect(other.result.current.filtering).toMatchObject({ contextKey: oldOther, received: 'page' });
});

it('retires a refusal observed before its digest, even after the refusing page unmounts', async () => {
  const binding = 'kubernetes/deferred-refusal/pods/representation/epoch-1';
  const originalInput = { ...input, route: 'kubernetes/deferred-refusal', binding };
  const first = await initialize(originalInput);
  await waitFor(() => expect(first.result.current.filtering.received).toBe('page'));
  const original = first.result.current.filtering.contextKey;
  first.unmount();

  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(binding));
  const deferred = Promise.withResolvers<ArrayBuffer>();
  const delayed = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(() => deferred.promise);
  try {
    const refused = await initialize({ ...originalInput, access: 'denied', revoked: true });
    refused.unmount();

    const fresh = await initialize({ ...originalInput, targetId: 'fresh-admission' });
    expect(fresh.result.current.filtering.received).toBe('none');
    await act(async () => { deferred.resolve(hash); });
    await waitFor(() => expect(fresh.result.current.filtering.received).toBe('page'));
    expect(fresh.result.current.filtering.contextKey).not.toBe(original);
  } finally {
    deferred.resolve(hash);
    delayed.mockRestore();
  }
});

it('retires a bound refusal even after its original digest has resolved null', async () => {
  const props = { ...input, route: 'kubernetes/settled-digest', binding: 'settled-digest/pods' };
  const first = await initialize(props);
  await waitFor(() => expect(first.result.current.filtering.received).toBe('page'));
  const original = first.result.current.filtering.contextKey;
  first.unmount();

  const failed = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('Digest unavailable'));
  try {
    const refused = await initialize(props);
    await waitFor(() => expect(refused.result.current.filtering.access).toBe('unavailable'));
    refused.rerender({ ...props, access: 'denied', revoked: true });
    refused.unmount();

    const restored = await initialize(props);
    await waitFor(() => expect(restored.result.current.filtering).toMatchObject({ access: 'stale', received: 'none' }));
    restored.rerender({ ...props, targetId: 'readmitted' });
    expect(restored.result.current.filtering.received).toBe('page');
    expect(restored.result.current.filtering.contextKey).not.toBe(original);
  } finally {
    failed.mockRestore();
  }
});

it('retains no finite-page fence after a temporary failure and a successful reread on the same target', async () => {
  const props = { ...input, route: 'kubernetes/retry-finite', binding: 'retry-finite/pods' };
  const source = await initialize(props);
  await waitFor(() => expect(source.result.current.filtering.received).toBe('page'));
  const original = source.result.current.filtering.contextKey;
  source.rerender({ ...props, access: 'stale' });
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', enumeration: 'unknown' });
  source.rerender(props);
  expect(source.result.current.filtering).toMatchObject({ access: 'readable', contextKey: original, received: 'page' });
});

it('rejects a following replay until a new snapshot carries its own readable generation', async () => {
  const replay = {
    records: [],
    sourcePage: { count: { kind: 'unknown' }, coverage: { kind: 'complete', paths: [] }, consistency: 'bestEffort' },
    view: {
      viewGeneration: 'retained',
      continuity: 'gapFree',
      coverage: { enumeration: 'exhausted', consistency: 'bestEffort', limitations: [] },
      count: { kind: 'exact', value: '0' },
    },
  } satisfies NonNullable<Input['snapshot']>;
  const props = { ...input, route: 'kubernetes/following-replay', binding: 'following-replay/pods',
    healthySource: true, page: undefined, snapshot: replay };
  const source = await initialize(props);
  // Nothing ever vouched for these rows: they are not kept on screen, however they are labelled.
  await waitFor(() => expect(source.result.current.filtering.contextKey).not.toBe('pending'));
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'none', enumeration: 'unknown' });

  const fresh = {
    ...replay,
    view: { ...replay.view, viewGeneration: 'fresh', readableGeneration: 'fresh' },
  };
  source.rerender({ ...props, snapshot: fresh });
  expect(source.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot', enumeration: 'exhausted' });
});

const vouched = {
  records: [],
  sourcePage: { count: { kind: 'unknown' }, coverage: { kind: 'complete', paths: [] }, consistency: 'bestEffort' },
  view: {
    viewGeneration: 'g1',
    readableGeneration: 'g1',
    continuity: 'gapFree',
    coverage: { enumeration: 'exhausted', consistency: 'bestEffort', limitations: [] },
    count: { kind: 'exact', value: '0' },
  },
} satisfies NonNullable<Input['snapshot']>;
/** The same rows once nothing vouches for them: the live feed is opening again, so the snapshot's receipt is retired. */
const retired = (generation = 'g1') => ({ ...vouched, view: { ...vouched.view, viewGeneration: generation, readableGeneration: undefined } });

it('keeps the rows a context held readable while they are stale, through a remount, and none that were never vouched for', async () => {
  const props = { ...input, route: 'kubernetes/keeps-stale', binding: 'keeps-stale/pods', healthySource: true, page: undefined, snapshot: vouched };
  const first = await initialize(props);
  await waitFor(() => expect(first.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot' }));
  const original = first.result.current.filtering.contextKey;

  // A Refresh or a reconnect: the feed opens again and replays under a generation of its own.
  first.rerender({ ...props, healthySource: false, snapshot: retired() });
  expect(first.result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot', enumeration: 'unknown', contextKey: original });
  first.rerender({ ...props, healthySource: false, snapshot: retired('g2') });
  expect(first.result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot', contextKey: original });
  first.unmount();

  // The proof is the context's, not the observer's: a page opened again meets the same rows while the source is not attached yet.
  const again = await initialize({ ...props, healthySource: false, snapshot: retired() });
  await waitFor(() => expect(again.result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot', contextKey: original }));
  again.rerender({ ...props, snapshot: vouched });
  expect(again.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot', contextKey: original });

  // Another context that never held a readable reply keeps nothing.
  const other = await initialize({ ...props, route: 'kubernetes/never-vouched', binding: 'never-vouched/pods', healthySource: false, snapshot: retired() });
  await waitFor(() => expect(other.result.current.filtering).toMatchObject({ access: 'stale', received: 'none' }));
});

it('keeps no rows for a connection that was signed out and in while no list was mounted: the target is admitted again, under an ID of its own', async () => {
  const props = { ...input, route: 'kubernetes/reconnected-unmounted', binding: 'reconnected-unmounted/pods', healthySource: true, page: undefined, snapshot: vouched };
  const first = await initialize(props);
  await waitFor(() => expect(first.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot' }));
  first.unmount();

  // Nothing observed the sign-out and the sign-in, so no epoch moved. The runtime admits the target again for the connection's new generation and always under a new ID (RTM-10), and a context is certified by its target.
  const again = await initialize({ ...props, targetId: 'readmitted', healthySource: false, snapshot: retired() });
  await waitFor(() => expect(again.result.current.filtering.contextKey).not.toBe('pending'));
  expect(again.result.current.filtering).toMatchObject({ access: 'stale', received: 'none' });
  again.rerender({ ...props, targetId: 'readmitted' });
  expect(again.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot' });
});

it('keeps no stale rows after a refusal until the context holds a readable reply again', async () => {
  const props = { ...input, route: 'kubernetes/refused-then-stale', binding: 'refused-then-stale/pods', healthySource: true, page: undefined, snapshot: vouched };
  const source = await initialize(props);
  await waitFor(() => expect(source.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot' }));
  const original = source.result.current.filtering.contextKey;

  source.rerender({ ...props, access: 'denied', revoked: true, snapshot: retired() });
  expect(source.result.current.filtering).toMatchObject({ access: 'denied', received: 'none' });
  const refused = source.result.current.filtering.contextKey;
  expect(refused).not.toBe(original);

  // What is replayed after a refusal was received before it: never kept, stale or not.
  source.rerender({ ...props, healthySource: false, snapshot: retired('replayed') });
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'none', contextKey: refused });
  source.rerender({ ...props, healthySource: false, snapshot: retired('g1') });
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'none', contextKey: refused });

  // A reply the source vouches for after it makes the context readable, and its rows are kept again from then on.
  const regained = { ...vouched, view: { ...vouched.view, viewGeneration: 'g3', readableGeneration: 'g3' } };
  source.rerender({ ...props, snapshot: regained });
  expect(source.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot', contextKey: refused });
  source.rerender({ ...props, healthySource: false, snapshot: retired('g3') });
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot', contextKey: refused });
});

it('never keeps rows received under another authority, however long the context held a readable reply', async () => {
  const props = { ...input, route: 'kubernetes/misplaced', binding: 'misplaced/pods', healthySource: true, page: undefined, snapshot: vouched };
  const source = await initialize({ ...props, misplaced: false });
  await waitFor(() => expect(source.result.current.filtering).toMatchObject({ access: 'readable', received: 'snapshot' }));
  source.rerender({ ...props, healthySource: false, snapshot: retired(), access: 'stale', misplaced: true });
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'none' });
  source.rerender({ ...props, healthySource: false, snapshot: retired(), access: 'stale', misplaced: false });
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'snapshot' });
});

it('retires the superseded authority without barring publications under the recovered authority', async () => {
  const old = { ...input, route: 'kubernetes/superseded', binding: 'superseded/pods/epoch-a' };
  const source = await initialize(old);
  await waitFor(() => expect(source.result.current.filtering.received).toBe('page'));
  const original = source.result.current.filtering.contextKey;
  const recovered = await initialize({ ...old, binding: 'superseded/pods/epoch-b', supersededBinding: old.binding });
  await waitFor(() => expect(recovered.result.current.filtering.received).toBe('page'));
  expect(recovered.result.current.filtering.contextKey).not.toBe(original);
  expect(source.result.current.filtering).toMatchObject({ access: 'stale', received: 'none' });
  expect(source.result.current.filtering.contextKey).not.toBe(original);
});

it('does not restore a previously readable scope on an origin without SubtleCrypto', async () => {
  const names = Array.from({ length: 256 }, (_, index) => `ns-${index.toString().padStart(3, '0')}-${'a'.repeat(56)}`);
  const props: Input = {
    ...input,
    route: 'kubernetes/no-subtle-crypto',
    binding: 'authority-é',
    attempt: JSON.stringify([JSON.stringify(names), false]),
  };
  const native = await initialize(props);
  await waitFor(() => expect(native.result.current.filtering.received).toBe('page'));
  native.unmount();

  const crypto = globalThis.crypto;
  try {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const unsupported = await initialize(props);
    await waitFor(() => expect(unsupported.result.current).toMatchObject({
      filtering: { access: 'unavailable', received: 'none', enumeration: 'unknown' },
      identityFailure: 'unavailable',
    }));
  } finally {
    vi.stubGlobal('crypto', crypto);
  }
});

it('withholds a received page on digest failure and reads it after retrying its identity', async () => {
  const failed = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('Digest unavailable'));
  try {
    const source = await initialize({ ...input, route: 'kubernetes/digest-error', binding: 'digest-error/pods' });
    await waitFor(() => expect(source.result.current).toMatchObject({
      filtering: { access: 'unavailable', received: 'none', enumeration: 'unknown' },
      identityFailure: 'retry',
    }));
    act(() => { source.result.current.retryIdentity(); });
    await waitFor(() => expect(source.result.current.filtering).toMatchObject({ access: 'readable', received: 'page' }));
  } finally {
    failed.mockRestore();
  }
});

it('reads a remount whose identities were digested before in its first render, with no new digest', async () => {
  vi.resetModules();
  const { useKindFilterEvidence: useEvidence } = await import('./useKindFilterEvidence');
  const props: Input = { ...input, route: 'kubernetes/digest-cache', binding: 'digest-cache/pods' };
  const first = renderHook(useEvidence, { initialProps: props });
  expect(first.result.current.filtering.received).toBe('none');
  await waitFor(() => expect(first.result.current.filtering.received).toBe('page'));
  const settled = first.result.current.filtering;
  first.unmount();

  const digest = vi.spyOn(crypto.subtle, 'digest');
  try {
    const seen: string[] = [];
    const remount = renderHook((current: Input) => {
      const evidence = useEvidence(current);
      seen.push(evidence.filtering.received);
      return evidence;
    }, { initialProps: props });
    expect(seen[0]).toBe('page');
    expect(remount.result.current.filtering).toEqual(settled);
    await act(async () => { await Promise.resolve(); });
    expect(digest).not.toHaveBeenCalled();
  } finally {
    digest.mockRestore();
  }
});

it('does not cache a digest that failed: the next mount computes it again', async () => {
  vi.resetModules();
  const { useKindFilterEvidence: useEvidence } = await import('./useKindFilterEvidence');
  const props: Input = { ...input, route: 'kubernetes/digest-failure-cache', binding: 'digest-failure-cache/pods' };
  const failed = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('Digest unavailable'));
  try {
    const broken = renderHook(useEvidence, { initialProps: props });
    await waitFor(() => expect(broken.result.current.identityFailure).toBe('retry'));
    broken.unmount();
  } finally {
    failed.mockRestore();
  }
  const again = renderHook(useEvidence, { initialProps: props });
  expect(again.result.current.filtering.received).toBe('none');
  await waitFor(() => expect(again.result.current.filtering.received).toBe('page'));
});
