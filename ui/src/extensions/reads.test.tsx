import * as runtime from '@omniviewdev/runtime/ui/v1';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MetadataRead } from '../overview/facts';

import { readOf, usePublishRead } from './reads';

// A connection menu is made when it opens, outside React, so what the cluster last said of a connection is said to it by the rows that are mounted: held for as long as a row is, by connection.

const reads = vi.hoisted(() => ({ read: vi.fn<(options: unknown) => unknown>() }));
vi.mock('@omniviewdev/runtime/ui/v1', async (load) => ({
  ...(await load<typeof runtime>()),
  useConnectionMetadata: (options: unknown) => reads.read(options),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** What the runtime's metadata hook answers while the connection's facts are `entries`. */
const said = (entries: runtime.ConnectionMetadataSnapshot['entries']) => ({
  supported: true,
  transportAvailable: true,
  isLoading: false,
  snapshot: { connectionID: 'west', generation: 'g', revision: '1', active: true, refreshing: false, entries },
  refresh: vi.fn(),
});
const row = (connection: string) => renderHook((props: { readonly connection: string }) => usePublishRead('kubernetes', props.connection), { initialProps: { connection } });
const entriesOf = (connection: string): unknown => (readOf(connection) as MetadataRead | undefined)?.snapshot?.entries;

describe('what a connection\'s menu reads', () => {
  it('is what a mounted row says of its connection, asked of the runtime for that connection and its own plugin, and nothing for a connection no row says anything of', () => {
    const entries = { 'kubernetes.server.version': { state: 'current' as const, value: 'v1.35.0', observedAt: '2026-11-29T20:00:00Z' } };
    reads.read.mockReturnValue(said(entries));
    expect(readOf('west')).toBeUndefined();

    const west = row('west');
    expect(reads.read).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'west' });
    expect(entriesOf('west')).toEqual(entries);
    expect(readOf('east')).toBeUndefined();

    west.unmount();
    expect(readOf('west')).toBeUndefined();
  });

  it('keeps what another row of the same connection says when one goes (two tabs of the landing), and follows the row when what it reads changes or it moves to another connection', () => {
    reads.read.mockReturnValue(said({}));
    const first = row('west');
    const second = row('west');
    first.unmount();
    expect(readOf('west')).toBeDefined();

    reads.read.mockReturnValue(said({ 'cloud.region': { state: 'stale' as const, value: 'eu-west-1', observedAt: '' } }));
    second.rerender({ connection: 'west' });
    expect(entriesOf('west')).toEqual({ 'cloud.region': { state: 'stale', value: 'eu-west-1', observedAt: '' } });

    second.rerender({ connection: 'east' });
    expect(readOf('west')).toBeUndefined();
    expect(readOf('east')).toBeDefined();
    second.unmount();
    expect(readOf('east')).toBeUndefined();
  });
});
