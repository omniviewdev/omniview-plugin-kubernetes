import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MetadataRead } from '../overview/facts';

import { CAPABILITIES_KEY, capabilitiesFrom } from './capabilities';

// The connection's capabilities have the host's three states and no more: a list when they are known, `[]` when the cluster serves none of the notable groups, and nothing when they are not known. Not known is
// never `[]`, because a point that said "this cluster serves none" for what it had not read would be saying a thing it does not know.

const reads = vi.hoisted(() => ({ read: vi.fn<(options: unknown) => unknown>() }));
vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({
  ...(await load<typeof runtime>()),
  useConnectionMetadata: (options: unknown) => reads.read(options),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

type Entries = runtime.ConnectionMetadataSnapshot['entries'];
/** What `useConnectionMetadata` answers for a connection whose facts are `entries`: watched, unless the test says it is not. */
function read(entries: Entries, over: Partial<MetadataRead> = {}, active = true): MetadataRead {
  return {
    supported: true,
    transportAvailable: true,
    isLoading: false,
    error: undefined,
    snapshot: {
      connectionID: 'west',
      generation: 'g',
      revision: '1',
      active,
      refreshing: false,
      entries,
    },
    ...over,
  } as MetadataRead;
}
const current = (value: unknown): Entries => ({
  [CAPABILITIES_KEY]: {
    state: 'current',
    value: value as never,
    observedAt: '2026-11-29T20:00:00Z',
  },
});

describe('capabilitiesFrom', () => {
  it('is the short names of a current fact, cleaned: trimmed, the empty ones dropped, in the backend\'s order', () => {
    expect(capabilitiesFrom(read(current('argo, cert-manager,,metrics ')))).toEqual([
      'argo',
      'cert-manager',
      'metrics',
    ]);
    expect(capabilitiesFrom(read(current('')))).toEqual([]);
  });

  it('is `[]` for a watched connection whose facts do not have it, because the backend leaves out a fact that has no group to say', () => {
    expect(capabilitiesFrom(read({ 'kubernetes.server.version': { state: 'current', value: 'v1', observedAt: '' } }))).toEqual([]);
  });

  it('is not known for everything else: the facts are on their way, the value is the last one and not known to hold, it cannot be read, the connection is not watched, or the value is not text', () => {
    const lacking = {} as Entries;
    for (const unknown of [
      read(lacking, { snapshot: undefined }),
      read(lacking, { snapshot: undefined, supported: false }),
      read(lacking, { transportAvailable: false }),
      read(lacking, {}, false),
      read({ [CAPABILITIES_KEY]: { state: 'stale', value: 'argo', observedAt: '' } }),
      read({ [CAPABILITIES_KEY]: { state: 'unavailable', error: { code: 'x', message: '' } } }),
      read(current(['argo'])),
      read(current(7)),
      read(current(null)),
      read(current('argo'), { transportAvailable: false }),
      read(current('argo'), {}, false),
    ]) {
      expect(capabilitiesFrom(unknown)).toBeUndefined();
    }
    // A fresh connection's first observation publishes no entry yet and is on its way, not empty.
    expect(
      capabilitiesFrom({
        ...read(lacking),
        snapshot: { ...read(lacking).snapshot!, refreshing: true },
      }),
    ).toBeUndefined();
  });

  it('says no list the host would not take whole: 64 names are known, 65 are not, and a name of 257 units is not', () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `g${index}`).join(',');
    expect(capabilitiesFrom(read(current(names(64))))).toHaveLength(64);
    expect(capabilitiesFrom(read(current(names(65))))).toBeUndefined();
    expect(capabilitiesFrom(read(current('x'.repeat(257))))).toBeUndefined();
  });
});
