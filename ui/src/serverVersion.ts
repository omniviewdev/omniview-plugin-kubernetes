import { useConnectionMetadata } from '@omniviewdev/runtime/ui/v2';

import { KEYS, readFact } from './overview/facts';

/** The version of Kubernetes that a cluster last said, whole (`v1.31.4-eks-aeac579`), from what the host already knows of the connection. It asks the cluster nothing. */
export function useServerVersion(plugin: string, connection: string | undefined): string | undefined {
  const fact = readFact(useConnectionMetadata({ pluginID: plugin, connectionID: connection }), KEYS.version);
  return (fact.state === 'current' || fact.state === 'stale') && typeof fact.value === 'string' ? fact.value : undefined;
}
