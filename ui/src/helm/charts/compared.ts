import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useSyncExternalStore } from 'react';

import { connectionName } from '../host';

/** The cluster that the pages about charts say something of: which of them it has, and which it takes. Charts are read without one too. */
export type Compared = {
  /** Undefined: none is chosen, or the one that the address names is not connected. */
  readonly id: string | undefined; readonly name: string | undefined;
  /** The connected clusters, to choose one. */
  readonly choices: readonly { readonly id: string; readonly name: string }[];
  /** The connections are on their way. */
  readonly pending: boolean;
};

/** The cluster that the address names, and no other in its place. Without a name it is the only connection there is: with several the person chooses. None is connected for this. */
export function useCompared({ connections, route: { params: { cluster } } }: CustomPageContextV1): Compared {
  const { connections: all, loaded } = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  return useMemo(() => {
    const choices = all.filter(({ state }) => state === 'connected').map(connection => ({ id: connection.key, name: connectionName(connection, all) }));
    const wanted = cluster ?? (all.length === 1 ? all[0].key : undefined), chosen = choices.find(({ id }) => id === wanted);
    return { id: chosen?.id, name: chosen?.name, choices, pending: !loaded };
  }, [all, loaded, cluster]);
}
