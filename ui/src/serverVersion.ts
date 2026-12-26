import { useConnectionMetadata } from '@omniviewdev/runtime/ui/v2';

import { KEYS, readFact } from './overview/facts';

/** The fact that the backend publishes the identity under (`FactClusterUID`). */
const CLUSTER_UID = 'kubernetes.cluster.uid';
/** Which cluster a connection reaches, as the cluster itself says it: the same for every context and login, and another one for another cluster. `current`: it was read from what the connection reaches now. A login that may not see it has none. */
export type ClusterIdentity = { readonly state: 'loading' | 'none' } | { readonly state: 'current' | 'last'; readonly id: string };
export function useClusterIdentity(plugin: string, connection: string | undefined): ClusterIdentity {
  const fact = readFact(useConnectionMetadata({ pluginID: plugin, connectionID: connection }), CLUSTER_UID);
  return (fact.state === 'current' || fact.state === 'stale') && typeof fact.value === 'string' && fact.value ? { state: fact.state === 'current' ? 'current' : 'last', id: fact.value } : { state: fact.state === 'loading' ? 'loading' : 'none' };
}

/** The version of Kubernetes that a cluster last said, whole (`v1.31.4-eks-aeac579`), from what the host already knows of the connection. It asks the cluster nothing. */
export function useServerVersion(plugin: string, connection: string | undefined): string | undefined {
  const fact = readFact(useConnectionMetadata({ pluginID: plugin, connectionID: connection }), KEYS.version);
  return (fact.state === 'current' || fact.state === 'stale') && typeof fact.value === 'string' ? fact.value : undefined;
}
