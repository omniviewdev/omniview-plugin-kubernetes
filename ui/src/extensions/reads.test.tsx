import * as runtime from '@omniviewdev/runtime/ui/v1';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MetadataRead } from '../overview/facts';

import { readOf, usePublishRead } from './reads';

// A connection menu is made when it opens, outside React, so what the cluster last said of a connection is said to it by the rows that are mounted: held for as long as a row is, by connection, and the read that was said last is the menu's.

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

const older = { 'cloud.region': { state: 'stale' as const, value: 'eu-west-1', observedAt: '' } };
const newer = { 'cloud.region': { state: 'current' as const, value: 'us-east-1', observedAt: '' } };

describe('what a connection\'s menu reads', () => {
  it('is what a mounted row says of its connection, asked of the runtime for that connection and its own plugin, and nothing for a connection no row says anything of', () => {
    reads.read.mockReturnValue(said(newer));
    expect(readOf('west')).toBeUndefined();

    const west = row('west');
    expect(reads.read).toHaveBeenLastCalledWith({ pluginID: 'kubernetes', connectionID: 'west' });
    expect(entriesOf('west')).toEqual(newer);
    expect(readOf('east')).toBeUndefined();

    west.unmount();
    expect(readOf('west')).toBeUndefined();
  });

  it('is the read of the row that said it LAST, not the first row\'s: a tab of the landing that is hidden and holds an older read does not win over the tab on screen; when that tab goes the one before speaks, and when the last goes none does', () => {
    reads.read.mockReturnValue(said(older));
    const hidden = row('west');
    reads.read.mockReturnValue(said(newer));
    const shown = row('west');
    expect(entriesOf('west')).toEqual(newer);

    shown.unmount();
    expect(entriesOf('west')).toEqual(older);
    hidden.unmount();
    expect(readOf('west')).toBeUndefined();
  });

  it('follows a row whose read changes, which becomes the newest, and a row that moves to another connection', () => {
    reads.read.mockReturnValue(said({}));
    const first = row('west');
    const second = row('west');

    reads.read.mockReturnValue(said(newer));
    first.rerender({ connection: 'west' });
    expect(entriesOf('west')).toEqual(newer);

    first.rerender({ connection: 'east' });
    expect(entriesOf('east')).toEqual(newer);
    expect(entriesOf('west')).toEqual({});
    first.unmount();
    second.unmount();
    expect(readOf('east')).toBeUndefined();
    expect(readOf('west')).toBeUndefined();
  });
});
