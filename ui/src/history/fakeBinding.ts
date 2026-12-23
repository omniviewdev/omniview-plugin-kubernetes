import type { GraphPageInfo } from '@omniviewdev/runtime/ui/v2';
import { useSyncExternalStore } from 'react';

// What a test says of the graph reads a page follows (`useBinding({ source: 'graph' })`): for each of `info` and `changes` how often it moved, whether the host keeps it current or refused its view, and how often it was asked again. `test-setup.ts` gives
// `useBinding` this for a graph binding; every other binding is the runtime's.

/** What the host has told of one followed read: a new value for each thing told. */
export type Told = {
  readonly moved: number;
  readonly live: boolean;
  /** The host follows no view of the read: it answered with an error, and holds it until it is asked again. */
  readonly refused: boolean;
  /** What the followed `info` holds: nothing until the host has answered, and nothing for `changes` that a page reads. */
  readonly data: GraphPageInfo | undefined;
};

export type FollowedSide = {
  told: Told;
  /** What the followed read was last asked. */
  request: unknown;
  refreshes: number;
  readonly refresh: () => Promise<undefined>;
  readonly listeners: Set<() => void>;
};

export type FollowedStore = { readonly info: FollowedSide; readonly changes: FollowedSide };

const stores = new Map<string, FollowedStore>();

function sideOf(): FollowedSide {
  const side: FollowedSide = {
    told: { moved: 0, live: true, refused: false, data: undefined },
    request: undefined,
    refreshes: 0,
    refresh: () => {
      side.refreshes += 1;
      return Promise.resolve(undefined);
    },
    listeners: new Set(),
  };
  return side;
}

/** The followed reads of one connection: a test makes one for each page it draws, under a connection of its own. */
export function followedOf(connection: string): FollowedStore {
  let store = stores.get(connection);
  if (store === undefined) {
    store = { info: sideOf(), changes: sideOf() };
    stores.set(connection, store);
  }

  return store;
}

/** The host tells `side` something: whoever follows it is told. */
export function tell(side: FollowedSide, said: Partial<Told>): void {
  side.told = { ...side.told, ...said };
  for (const listener of [...side.listeners]) {
    listener();
  }
}

/** Keeps what `side` was last asked, for a test to read. */
function heard(side: FollowedSide, request: unknown): void {
  side.request = request;
}

type Bound = { readonly source?: string; readonly read?: string; readonly request?: { readonly route?: { readonly connection?: string }; readonly target?: { readonly route?: { readonly connection?: string } } } } | undefined;

export function useFollowed(binding: Bound) {
  const graph = binding?.source === 'graph';
  const connection = graph ? (binding.request?.route ?? binding.request?.target?.route)?.connection : undefined;
  const store = connection === undefined ? undefined : followedOf(connection);
  const side = binding?.read === 'info' ? store?.info : store?.changes;
  const told = useSyncExternalStore(
    (listener) => {
      side?.listeners.add(listener);
      return () => {
        side?.listeners.delete(listener);
      };
    },
    () => side?.told,
  );
  if (!graph || side === undefined || told === undefined) {
    return undefined;
  }

  heard(side, binding.request);
  return {
    data: told.data,
    state: told.refused ? { phase: 'unavailable', freshness: 'stale', coverage: 'unknown' } : { phase: 'ready', freshness: told.live ? 'live' : 'stale', coverage: 'complete' },
    generation: told.moved,
    refresh: side.refresh,
  };
}

/** `useBinding` for a test that replaces the runtime's module itself: a graph binding is the followed reads above, and any other is answered as nothing. */
export function useFakeBinding(binding: Bound) {
  return useFollowed(binding) ?? { data: undefined, state: { phase: 'idle', freshness: 'stale', coverage: 'unknown' }, generation: 0, refresh: () => Promise.resolve(undefined) };
}
