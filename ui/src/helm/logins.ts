import type { ConnectionsHostV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { mayKeep } from './fleet/rows';

// When what this window remembers of a cluster has to go: with the login or the right to it, also while nothing of Helm is on screen. It listens to the window's own list of connections and asks nothing.

/** What each listed connection was last listed to reach: the cluster and the user of its context. */
const reached = new Map<string, string>();
/** Each with whether a disconnect ends what it remembers too. */
const forgetters = new Map<(connection: string) => void, boolean>();
let watched: { readonly connections: ConnectionsHostV1; readonly stop: () => void } | undefined;

/** `forget` is told each connection of which nothing may be remembered now. */
export const whenLoginGoes = (forget: (connection: string) => void, { orStopped = false } = {}) => { forgetters.set(forget, orStopped); };
const lose = (connection: string) => { for (const forget of forgetters.keys()) forget(connection); };

export function watchLogins(connections: ConnectionsHostV1) {
  const look = () => {
    const { connections: listed, loaded, failed } = connections.getSnapshot(), keys = new Set<string>();
    for (const connection of listed) {
      const { key, labels } = connection, target = JSON.stringify([labels?.['kubeconfig.cluster'], labels?.['kubeconfig.user']]);
      keys.add(key);
      if (connection.state === 'disconnected') for (const [forget, orStopped] of forgetters) if (orStopped) forget(key);
      if (!mayKeep(connection) || (reached.has(key) && reached.get(key) !== target)) lose(key);
      reached.set(key, target);
    }
    // An id comes back with the same path and context name, whatever it then points at.
    if (loaded && !failed) for (const key of reached.keys()) if (!keys.has(key)) { reached.delete(key); lose(key); }
  };
  look();
  if (watched?.connections === connections) return;
  watched?.stop();
  watched = { connections, stop: connections.subscribe(look) };
}
export const stopWatching = () => { reached.clear(); watched?.stop(); watched = undefined; };
