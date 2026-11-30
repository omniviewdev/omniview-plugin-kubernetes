import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SidebarContextV1 } from '../contract/v1';
import { KINDS } from '../kinds';

import { fake } from './testing';
import { useSidebarFacts } from './useSidebarFacts';

// The facts of the sidebar's extension point have the host's three states and never more: KNOWN (an object: what the connection serves, `[]` when it serves none of the notable groups) or NOT KNOWN YET (`undefined`: the host keeps what it last
// knew and never takes unknown for true). A cluster whose facts are the last ones read, or that cannot be read, says nothing: a sidebar entry that tests `clusterCapabilities` is listed only for a cluster that is known to have it.
// The factory loads the fakes itself: `vi.mock` is hoisted above the imports of this file, which a static import of the fakes could not be seen from (as `overview/useOverviewPage.test.tsx` does).
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => ({ ...(await importActual<typeof runtime>()), ...(await import('./testing')).hooks }));

beforeEach(() => {
  fake.reset(KINDS);
});
afterEach(cleanup);

const entry = (state: 'current' | 'stale', value: string) => ({ state, value, observedAt: '2026-11-25T11:56:00.000Z' });
const facts = (entries: Record<string, unknown>, active = true) => {
  act(() => {
    fake.set({
      metadata: {
        supported: true,
        transportAvailable: true,
        isLoading: false,
        error: undefined,
        snapshot: { connectionID: 'kind-a', generation: 'g1', revision: '1', active, refreshing: false, entries },
      },
    });
  });
};
const context = (page = 'pods', connection: string | undefined = 'kind-a'): SidebarContextV1 =>
  ({ plugin: 'kubernetes', route: { page, connection, params: {} }, open: [] }) as unknown as SidebarContextV1;
const mount = (page?: string) => renderHook((props: SidebarContextV1) => useSidebarFacts(props), { initialProps: context(page) });

describe('the facts of the sidebar\'s extension point', () => {
  it('are what the connection serves once that is known: the names the backend says, `[]` for a watched cluster that serves none of the notable groups, and the same object while they do not change', () => {
    const { result, rerender } = mount();
    expect(result.current).toBeUndefined();

    facts({ 'kubernetes.capabilities': entry('current', 'argo,metrics') });
    expect(result.current).toEqual({ clusterCapabilities: ['argo', 'metrics'] });
    const known = result.current;
    rerender(context());
    expect(result.current).toBe(known);

    facts({ 'kubernetes.server.version': entry('current', 'v1.35.0') });
    expect(result.current).toEqual({ clusterCapabilities: [] });
  });

  it('are not known yet, which is `undefined` and never `[]`, while the facts are on their way, are the last ones read, cannot be read, or the page is the landing (read in no connection)', () => {
    const { result } = mount();
    expect(result.current).toBeUndefined();

    facts({ 'kubernetes.capabilities': entry('stale', 'argo') });
    expect(result.current).toBeUndefined();
    facts({ 'kubernetes.capabilities': entry('current', 'argo') }, false);
    expect(result.current).toBeUndefined();
    facts({ 'kubernetes.capabilities': { state: 'unavailable', error: { code: 'x', message: '' } } });
    expect(result.current).toBeUndefined();

    facts({ 'kubernetes.capabilities': entry('current', 'argo') });
    expect(result.current).toEqual({ clusterCapabilities: ['argo'] });
    const landing = mount('landing');
    expect(landing.result.current).toBeUndefined();
  });
});
