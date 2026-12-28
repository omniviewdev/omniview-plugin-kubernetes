import type { SidebarContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSidebarFacts } from './useSidebarFacts';

// The facts of the sidebar's extension point have the host's three states and never more: KNOWN (an object: what the route's connection serves, in the contract's names, `[]` when it serves none of the notable groups) or NOT KNOWN YET (`undefined`: the host
// keeps what it last knew and never takes unknown for true). A cluster whose facts are the last ones read, or that cannot be read, says nothing: a sidebar entry that tests `clusterCapabilities` is listed only for a cluster that is known to have it. The runtime's
// read of a connection's facts is a fake that keeps one world for each connection and records which connection was asked.
const world = vi.hoisted(() => ({
  /** The snapshot the runtime holds for each connection (the same object until a test changes it, as the runtime keeps it). A connection that is not here has none. */
  snapshots: {} as Record<string, unknown>,
  /** The connections whose facts were read, and none the sidebar did not read. */
  asked: [] as Array<string | undefined>,
}));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useConnectionMetadata: ({ connectionID, enabled }: { connectionID: string | undefined; enabled?: boolean }) => {
    if (enabled !== false) {
      world.asked.push(connectionID);
    }

    return { supported: true, transportAvailable: true, isLoading: false, error: undefined, snapshot: enabled !== false && connectionID !== undefined ? world.snapshots[connectionID] : undefined, refresh: () => Promise.resolve() };
  },
}));

beforeEach(() => {
  world.snapshots = {};
  world.asked = [];
});
afterEach(cleanup);

const entry = (state: 'current' | 'stale', value: string) => ({ state, value, observedAt: '2026-11-25T11:56:00.000Z' });
const say = (connection: string, entries: Record<string, unknown>, active = true) => {
  world.snapshots[connection] = { connectionID: connection, generation: 'g1', revision: '1', active, refreshing: false, entries };
};
const context = (connection: string | undefined, page = 'pods'): SidebarContextV1 => ({ plugin: 'kubernetes', route: { page, connection, params: {} }, open: [] }) as unknown as SidebarContextV1;
const mount = (connection: string | undefined, page?: string) => renderHook((props: SidebarContextV1) => useSidebarFacts(props), { initialProps: context(connection, page) });

describe('the facts of the sidebar\'s extension point', () => {
  it('are what the ROUTE\'s connection serves, in the contract\'s names, and never another connection\'s: for the second of two connections the first (the plugin\'s first) is not read, and the same object is answered while nothing changes', () => {
    say('a', { 'kubernetes.capabilities': entry('current', 'argo') });
    say('b', { 'kubernetes.capabilities': entry('current', 'metrics,istio,planted-group') });
    const { result, rerender } = mount('b');

    expect(result.current).toEqual({ clusterCapabilities: ['istio', 'metrics'] });
    expect(new Set(world.asked)).toEqual(new Set(['b']));
    const known = result.current;
    rerender(context('b'));
    expect(result.current).toBe(known);
    rerender(context('a'));
    expect(result.current).toEqual({ clusterCapabilities: ['argo'] });
  });

  it('are `[]` for a watched cluster that serves none of the names, and not known yet, which is `undefined` and never `[]`, while the facts are on their way, are the last ones read, cannot be read, or the page is the landing (read in no connection) or names no connection', () => {
    const { result, rerender } = mount('b');
    expect(result.current).toBeUndefined();

    say('b', { 'kubernetes.capabilities': entry('stale', 'argo') });
    rerender(context('b'));
    expect(result.current).toBeUndefined();
    say('b', { 'kubernetes.capabilities': entry('current', 'argo') }, false);
    rerender(context('b'));
    expect(result.current).toBeUndefined();
    say('b', { 'kubernetes.capabilities': { state: 'unavailable', error: { code: 'x', message: '' } } });
    rerender(context('b'));
    expect(result.current).toBeUndefined();

    say('b', { 'kubernetes.server.version': entry('current', 'v1.35.0') });
    rerender(context('b'));
    expect(result.current).toEqual({ clusterCapabilities: [] });

    world.asked = [];
    expect(mount('b', 'landing').result.current).toBeUndefined();
    expect(mount('b', 'connection-settings').result.current).toBeUndefined();
    expect(mount(undefined).result.current).toBeUndefined();
    expect(world.asked).toEqual([]);
  });
});
