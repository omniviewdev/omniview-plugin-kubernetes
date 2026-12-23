import { useSyncExternalStore } from 'react';

// What a test says of the graph reads a page follows (`useBinding({ source: 'graph' })`): how often each moved, and whether the host keeps them current. `test-setup.ts` gives `useBinding` this for a graph binding; every other binding is the runtime's.

export type FollowedStore = { info: number; changes: number; live: boolean; version: number; readonly listeners: Set<() => void> };

const stores = new Map<string, FollowedStore>();

/** The followed reads of one connection: a test makes one for each page it draws, under a connection of its own. */
export function followedOf(connection: string): FollowedStore {
  let store = stores.get(connection);
  if (store === undefined) {
    store = { info: 0, changes: 0, live: true, version: 0, listeners: new Set() };
    stores.set(connection, store);
  }

  return store;
}

type Bound = { readonly source?: string; readonly read?: string; readonly request?: { readonly route?: { readonly connection?: string }; readonly target?: { readonly route?: { readonly connection?: string } } } } | undefined;

export function useFollowed(binding: Bound) {
  const graph = binding?.source === 'graph';
  const connection = graph ? (binding.request?.route ?? binding.request?.target?.route)?.connection : undefined;
  const store = connection === undefined ? undefined : followedOf(connection);
  useSyncExternalStore(
    (listener) => {
      store?.listeners.add(listener);
      return () => {
        store?.listeners.delete(listener);
      };
    },
    () => store?.version ?? 0,
  );
  if (!graph || store === undefined) {
    return undefined;
  }

  return {
    data: {},
    state: { phase: 'ready', freshness: store.live ? 'live' : 'stale', coverage: 'complete' },
    generation: binding.read === 'info' ? store.info : store.changes,
    refresh: () => Promise.resolve(undefined),
  };
}

/** `useBinding` for a test that replaces the runtime's module itself: a graph binding is the followed reads above, and any other is answered as nothing. */
export function useFakeBinding(binding: Bound) {
  return useFollowed(binding) ?? { data: undefined, state: { phase: 'idle', freshness: 'stale', coverage: 'unknown' }, generation: 0, refresh: () => Promise.resolve(undefined) };
}
