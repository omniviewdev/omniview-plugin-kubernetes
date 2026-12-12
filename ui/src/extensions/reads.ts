import { useConnectionMetadata } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo } from 'react';

import type { MetadataRead } from '../overview/facts';

// What the landing's connections have last said of their clusters, for the menu of a connection. A menu is made when it opens, outside React, from the host's connection alone, and what the cluster said (its version, what it serves) is not in the host's
// connection: it is what the runtime's metadata hook reads, which a hook can only do in a component. The row of a connection that is on screen reads it (the same read its cells make: one cache, one subscription) and says it here for as long as the row is mounted,
// by connection. Two tabs of the landing hold a row of the same connection each, and a tab that is hidden keeps the read it made earlier: the menu takes the read that was said LAST, which is the one a row that is on screen has just made (a row says its read again
// whenever it changes), and the one before it when that row goes. A connection no row says anything of has nothing here, which is a connection whose facts are not known.
type Holder = { readonly read: MetadataRead };
const holders = new Map<string, readonly Holder[]>();

/** What the row that said it last has read of the connection's facts, or undefined when no row of it is mounted. */
export function readOf(connection: string): MetadataRead | undefined {
  return holders.get(connection)?.at(-1)?.read;
}

/** Reads the connection's facts through the runtime's metadata hook (which subscribes and fetches and never connects), says them to `readOf` for as long as the caller (a row, or the quick view of the connection) is mounted, and gives them back. No connection: nothing is read or said. */
export function usePublishRead(plugin: string, connection: string | undefined): MetadataRead {
  const { snapshot, transportAvailable, supported, isLoading, error } = useConnectionMetadata({ pluginID: plugin, connectionID: connection });
  const read = useMemo<MetadataRead>(() => ({ snapshot, transportAvailable, supported, isLoading, error }), [snapshot, transportAvailable, supported, isLoading, error]);
  useEffect(() => {
    if (connection === undefined) {
      return undefined;
    }

    const holder: Holder = { read };
    holders.set(connection, [...(holders.get(connection) ?? []), holder]);
    return () => {
      const rest = (holders.get(connection) ?? []).filter((held) => held !== holder);
      if (rest.length === 0) {
        holders.delete(connection);
      } else {
        holders.set(connection, rest);
      }
    };
  }, [connection, read]);
  return read;
}
