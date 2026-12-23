import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MetadataRead } from '../overview/facts';

import {
  CAPABILITIES_KEY,
  capabilitiesFrom,
  capabilitiesOf,
  useRowCapabilities,
} from './capabilities';

// The connection's capabilities have the host's three states and no more: a list when they are known, `[]` when the cluster serves none of the notable groups, and nothing when they are not known. Not known is
// never `[]`, because a Pod point that said "this cluster serves none" for what it had not read would be saying a thing it does not know.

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

describe('what a row\'s menu reads', () => {
  const page = (connection: string | undefined, value: Entries, over: Partial<MetadataRead> = {}) => {
    reads.read.mockReturnValue({ ...read(value, over), refresh: vi.fn() });
    return renderHook(
      (props: { readonly connection: string | undefined }) =>
        useRowCapabilities({ plugin: 'kubernetes', connection: props.connection, ready: true }),
      { initialProps: { connection } },
    );
  };

  it('is what a mounted page says of the connection it reads, and nothing for a connection no page reads', () => {
    expect(capabilitiesOf('west')).toBeUndefined();
    const west = page('west', current('argo'));
    expect(capabilitiesOf('west')).toEqual(['argo']);
    expect(capabilitiesOf('east')).toBeUndefined();
    west.unmount();
    expect(capabilitiesOf('west')).toBeUndefined();
  });

  it('keeps what another page of the same connection says when one page goes: two tabs of a connection, one closed', () => {
    const first = page('west', current('argo'));
    const second = page('west', current('argo'));
    first.unmount();
    expect(capabilitiesOf('west')).toEqual(['argo']);
    second.unmount();
    expect(capabilitiesOf('west')).toBeUndefined();
  });

  it('prefers what one page of the connection knows to what another does not know yet', () => {
    const unknown = page('west', {} as Entries, { snapshot: undefined });
    const known = page('west', current('argo'));
    expect(capabilitiesOf('west')).toEqual(['argo']);
    known.unmount();
    expect(capabilitiesOf('west')).toBeUndefined();
    unknown.unmount();
  });

  it('follows the page: not known after it is known says nothing, and another connection moves it', () => {
    const mounted = page('west', current('argo'));
    expect(capabilitiesOf('west')).toEqual(['argo']);
    reads.read.mockReturnValue({ ...read({}, { snapshot: undefined }), refresh: vi.fn() });
    mounted.rerender({ connection: 'west' });
    expect(capabilitiesOf('west')).toBeUndefined();
    reads.read.mockReturnValue({ ...read(current('istio')), refresh: vi.fn() });
    mounted.rerender({ connection: 'east' });
    expect(capabilitiesOf('west')).toBeUndefined();
    expect(capabilitiesOf('east')).toEqual(['istio']);
  });

  it('reads nothing until the list is connected, and for a page with no connection', () => {
    page(undefined, current('argo'));
    expect(reads.read).toHaveBeenLastCalledWith(
      expect.objectContaining({ connectionID: undefined }),
    );
    expect(capabilitiesOf('west')).toBeUndefined();
    reads.read.mockReturnValue({ ...read(current('argo')), refresh: vi.fn() });
    renderHook(() =>
      useRowCapabilities({ plugin: 'kubernetes', connection: 'west', ready: false }),
    );
    expect(reads.read).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });
});
