import { useConnectionMetadata } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useMemo } from 'react';

import type { MetadataRead } from '../overview/facts';

// What the landing's connections have last said of their clusters, for the menu of a connection. A menu is made when it opens, outside React, from the host's connection alone, and what the cluster said (its version, what it serves) is not in the host's
// connection: it is what the runtime's metadata hook reads, which a hook can only do in a component. The row of a connection that is on screen reads it (the same read its cells make: one cache, one subscription) and says it here for as long as the row
// is mounted, by connection: one holder for each mounted row (two tabs of the landing hold the same answer, and one that closes takes only its own). A menu takes what the row said when it opens; a connection no row says anything of has nothing here, which
// is a connection whose facts are not known.
type Holder = { readonly read: MetadataRead };
const holders = new Map<string, Set<Holder>>();

/** What a mounted row has last read of the connection's facts, or undefined when no row of it is mounted. */
export function readOf(connection: string): MetadataRead | undefined {
  const [first] = holders.get(connection) ?? [];
  return first?.read;
}

/** Reads the connection's facts through the runtime's metadata hook (which subscribes and fetches and never connects) and says them to `readOf` for as long as the row is mounted. */
export function usePublishRead(plugin: string, connection: string): void {
  const { snapshot, transportAvailable, supported, isLoading, error } = useConnectionMetadata({ pluginID: plugin, connectionID: connection });
  const read = useMemo<MetadataRead>(() => ({ snapshot, transportAvailable, supported, isLoading, error }), [snapshot, transportAvailable, supported, isLoading, error]);
  useEffect(() => {
    const holder: Holder = { read };
    const held = holders.get(connection) ?? new Set<Holder>();
    held.add(holder);
    holders.set(connection, held);
    return () => {
      held.delete(holder);
      if (held.size === 0 && holders.get(connection) === held) {
        holders.delete(connection);
      }
    };
  }, [connection, read]);
}
