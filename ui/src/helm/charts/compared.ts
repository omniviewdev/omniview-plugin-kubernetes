import type { IdentityRef } from '@omniviewdev/kit';
import type { CustomPageContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo, useSyncExternalStore } from 'react';

import { connectionName } from '../host';

import type { Where } from './model';

/** The cluster that the pages about charts say something of: which of them it has, and which it takes. Charts are read without one too. */
export type Compared = {
  /** Undefined: none is chosen, or the one that the address names is not connected. */
  readonly id: string | undefined; readonly name: string | undefined; readonly identity: IdentityRef | undefined;
  /** Where the page stands, for the links that it leads on with. */
  readonly where: Where;
  /** The connected clusters, to choose one. */
  readonly choices: readonly { readonly id: string; readonly name: string; readonly identity: IdentityRef | undefined }[];
  /** The connections are on their way, or that of the page is. */
  readonly pending: boolean;
};

/** The cluster of the tab, else the one that the address names, and no other in its place. Without a name it is the only connection there is: with several the person chooses. None is connected for this. */
export function useCompared({ connections, route: { connection: own, params: { cluster } } }: CustomPageContextV1): Compared {
  const { connections: all, loaded } = useSyncExternalStore(connections.subscribe, connections.getSnapshot);
  return useMemo(() => {
    const choices = all.filter(({ state }) => state === 'connected').map(connection => ({ id: connection.key, name: connectionName(connection, all), identity: connection.identity }));
    const wanted = own ?? cluster ?? (all.length === 1 ? all[0].key : undefined), chosen = choices.find(({ id }) => id === wanted);
    // A page of a cluster may ask nobody but it, so it waits.
    return { id: chosen?.id, name: chosen?.name, identity: chosen?.identity, where: own === undefined ? { cluster } : { here: true }, choices, pending: !loaded || (own !== undefined && !chosen) };
  }, [all, loaded, own, cluster]);
}
