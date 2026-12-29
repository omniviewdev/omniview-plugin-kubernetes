import { connectionIdentity } from '@omniviewdev/runtime/ui/v2';
import type { ConnectionStateV1, ConnectionV1, ConnectionsHostV1, ConnectionsViewV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { vi } from 'vitest';

import type { Folder } from './organization/folders';

// Test support only: nothing in the data layer imports this file. The window's side of the seam as a test holds it: the plugin's connections in the host's own words, and the handle a page and the sidebar's hook are given
// (`context.connections`), whose every call is a recorded stand-in that answers `{ ok: true }` until a test says otherwise.

/** The host's word and role for each state: one word for each state (`ui-next/plugins/host/connections/words.ts`). */
export const WORDS: Readonly<Record<ConnectionStateV1, readonly [word: string, role: ConnectionV1['role']]>> = {
  connected: ['Connected', 'healthy'],
  connecting: ['Connecting…', 'progress'],
  disconnected: ['Disconnected', 'stopped'],
  unauthorized: ['Needs sign-in', 'attention'],
  forbidden: ['Access denied', 'error'],
  certificate: ['Certificate problem', 'error'],
  unreachable: ['Not responding', 'error'],
  failed: ['Connection failed', 'error'],
};

/** A connection as the host tells it (`ConnectionV1`): the host's word and role for its state, and the labels the plugin's backend put on it. */
export function connectionOf(key: string, state: ConnectionStateV1, over: Partial<ConnectionV1> = {}): ConnectionV1 {
  const [word, role] = WORDS[state];
  return { key, name: key, identity: connectionIdentity({ plugin: 'kubernetes', key, name: over.name ?? key }), labels: {}, state, word, role, ...over };
}

export const viewOf = (...connections: readonly ConnectionV1[]): ConnectionsViewV1 => ({ loaded: true, failed: false, connections });

/** The handle of the plugin's connections, over a view that a test may change (`set`, which tells those that subscribed). Each call is a stand-in that records what it was asked. `renames` gives it `rename`, as a host that has it does (the stand-in is there either way, for a test to read). */
export function hostOf(first: ConnectionsViewV1, renames = false, credentials = false) {
  let view = first;
  const listeners = new Set<() => void>();
  const open = vi.fn<ConnectionsHostV1['open']>(() => Promise.resolve({ ok: true }));
  const connect = vi.fn<ConnectionsHostV1['connect']>(() => Promise.resolve({ ok: true }));
  const check = vi.fn<ConnectionsHostV1['check']>(() => Promise.resolve({ ok: true }));
  const disconnect = vi.fn<ConnectionsHostV1['disconnect']>(() => Promise.resolve({ ok: true }));
  const remove = vi.fn<ConnectionsHostV1['remove']>(() => Promise.resolve({ ok: true }));
  const refresh = vi.fn<ConnectionsHostV1['refresh']>(() => Promise.resolve());
  const rename = vi.fn<NonNullable<ConnectionsHostV1['rename']>>(() => Promise.resolve({ ok: true }));
  const editIdentity = vi.fn<NonNullable<ConnectionsHostV1['editIdentity']>>();
  const offerTone = vi.fn<NonNullable<ConnectionsHostV1['offerTone']>>(() => Promise.resolve({ ok: true }));
  const openCredentials = vi.fn<NonNullable<ConnectionsHostV1['openCredentials']>>();
  const connections: ConnectionsHostV1 = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => view,
    open,
    connect,
    check,
    disconnect,
    remove,
    refresh,
    editIdentity,
    offerTone,
    ...(renames ? { rename } : {}),
    ...(credentials ? { openCredentials } : {}),
  };
  const set = (next: ConnectionsViewV1) => {
    view = next;
    for (const listener of [...listeners]) {
      listener();
    }
  };
  return { connections, open, connect, check, disconnect, remove, refresh, rename, editIdentity, offerTone, openCredentials, set };
}

/** A folder as the folders are read (`organization/folders.ts`): its members, and the object it was read from. */
export const folderOf = (id: string, name: string, ...keys: readonly string[]): Folder => ({ id, name, members: new Set(keys), stored: { id, name, members: keys }, held: keys, rules: [] });
