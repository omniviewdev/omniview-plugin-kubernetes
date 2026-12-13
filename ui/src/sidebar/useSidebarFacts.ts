import type { SidebarContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useMemo } from 'react';

import { documentedCapabilities, useCapabilities } from '../extensions/capabilities';
import { isLandingPage } from '../landing/entry';

/** The facts of the sidebar's extension point (`kubernetes/sidebar-tools`, protocol `sidebar-view@1`): what the connection the sidebar is for serves, in the names of the contract. */
export type SidebarFacts = { readonly clusterCapabilities: readonly string[] };

/**
 * The sidebar's facts for its extension point (the contribution contract's `useOutletContext`), for the connection the sidebar is for: the ROUTE's, exactly, and not the plugin's first when the route names none or one the plugin does not know. The host's three states,
 * never confused: the facts are KNOWN when the connection's capabilities are (`useCapabilities`: only a CURRENT observation of a watched connection says anything, and `[]` is said only for a watched cluster that serves none of the notable groups), and `undefined`,
 * which is NOT KNOWN YET, otherwise: the facts are on their way, are the last ones read and not known to still hold, cannot be read, or the page is the landing, which is read in no connection. The host then keeps what it last knew for this connection, lists no
 * entry with a condition before the first answer and never takes unknown for true; the facts of another connection are never carried over. The capabilities are read when the connection starts, so a group installed or removed later shows after it is started again.
 * The same object until the capabilities change, which spares the host testing every condition again.
 */
export function useSidebarFacts({ plugin, route }: SidebarContextV1): SidebarFacts | undefined {
  const connection = isLandingPage(route.page) ? undefined : route.connection;
  const capabilities = useCapabilities(plugin, connection, connection !== undefined);
  return useMemo(() => (capabilities === undefined ? undefined : { clusterCapabilities: documentedCapabilities(capabilities) }), [capabilities]);
}
