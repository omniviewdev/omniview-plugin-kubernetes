import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { useKindFilterEvidence } from './useKindFilterEvidence';

type Input = Parameters<typeof useKindFilterEvidence>[0];
const input: Input = {
  attempt: JSON.stringify([JSON.stringify(['team-a', 'team-b']), false]),
  route: 'kubernetes/reload-test',
  binding: 'kubernetes/reload-test/pods/representation/epoch-1',
  targetId: 'old-admission',
  access: 'readable',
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
  await waitFor(() => expect(first.result.current.received).toBe('page'));
  const original = first.result.current.contextKey;
  first.unmount();

  const same = await initialize({ ...input, targetId: 'equivalent-admission' });
  await waitFor(() => expect(same.result.current.received).toBe('page'));
  expect(same.result.current.contextKey).toBe(original);

  same.rerender({ ...input, targetId: 'equivalent-admission', access: 'denied', revoked: true });
  const retired = same.result.current.contextKey;
  expect(retired).not.toBe(original);
  same.unmount();

  const current = await initialize({ ...input, targetId: 'equivalent-admission' });
  await waitFor(() => expect(current.result.current.contextKey).toBe(retired));
  expect(current.result.current.received).toBe('none');

  current.rerender({ ...input, targetId: 'fresh-admission' });
  expect(current.result.current.received).toBe('page');
  expect(current.result.current.contextKey).toBe(retired);
});

it('retires only the newly selected connection when it refuses before resolving a binding', async () => {
  const a = { ...input, route: 'kubernetes/route-a', binding: 'route-a/pods/epoch-1', targetId: 'a-admission' };
  const b = { ...input, route: 'kubernetes/route-b', binding: 'route-b/pods/epoch-1', targetId: 'b-admission' };
  const source = await initialize(b);
  await waitFor(() => expect(source.result.current.received).toBe('page'));
  const originalB = source.result.current.contextKey;

  source.rerender(a);
  await waitFor(() => expect(source.result.current.received).toBe('page'));
  const originalA = source.result.current.contextKey;

  source.rerender({ ...b, binding: undefined, targetId: undefined, page: undefined, access: 'denied', revoked: true });
  expect(source.result.current).toMatchObject({ access: 'denied', received: 'none' });

  source.rerender({ ...b, targetId: 'b-readmitted' });
  await waitFor(() => expect(source.result.current.received).toBe('page'));
  expect(source.result.current.contextKey).not.toBe(originalB);

  source.rerender(a);
  await waitFor(() => expect(source.result.current.received).toBe('page'));
  expect(source.result.current.contextKey).toBe(originalA);
});

it('retires a refusal observed before its digest, even after the refusing page unmounts', async () => {
  const binding = 'kubernetes/deferred-refusal/pods/representation/epoch-1';
  const originalInput = { ...input, route: 'kubernetes/deferred-refusal', binding };
  const first = await initialize(originalInput);
  await waitFor(() => expect(first.result.current.received).toBe('page'));
  const original = first.result.current.contextKey;
  first.unmount();

  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(binding));
  const deferred = Promise.withResolvers<ArrayBuffer>();
  const delayed = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(() => deferred.promise);
  try {
    const refused = await initialize({ ...originalInput, access: 'denied', revoked: true });
    refused.unmount();

    const fresh = await initialize({ ...originalInput, targetId: 'fresh-admission' });
    expect(fresh.result.current.received).toBe('none');
    await act(async () => { deferred.resolve(hash); });
    await waitFor(() => expect(fresh.result.current.received).toBe('page'));
    expect(fresh.result.current.contextKey).not.toBe(original);
  } finally {
    deferred.resolve(hash);
    delayed.mockRestore();
  }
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
  await waitFor(() => expect(native.result.current.received).toBe('page'));
  native.unmount();

  const crypto = globalThis.crypto;
  try {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const unsupported = await initialize(props);
    await waitFor(() => expect(unsupported.result.current).toMatchObject({ access: 'unavailable', received: 'none', enumeration: 'unknown' }));
  } finally {
    vi.stubGlobal('crypto', crypto);
  }
});

it('withholds a received page when its authority digest cannot be verified', async () => {
  const failed = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('Digest unavailable'));
  try {
    const source = await initialize({ ...input, route: 'kubernetes/digest-error', binding: 'digest-error/pods' });
    await waitFor(() => expect(source.result.current).toMatchObject({ access: 'unavailable', received: 'none', enumeration: 'unknown' }));
  } finally {
    failed.mockRestore();
  }
});
