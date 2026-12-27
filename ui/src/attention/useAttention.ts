import { useConnectionFindings, type FindingsHostV1 } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { NAMESPACE_DIMENSION } from '../sidebar/scope';

import type { AttentionRead } from './model';

/**
 * The findings of the plugin's checks on a connection, in `namespaces` (none names all), followed while the page is up. A choice of namespaces leaves out what is in none (a Node), so with `clusterWide` the whole connection is read
 * beside it for those. `connection` is nothing while the page does not know it, which reads nothing and is loading.
 */
export function useAttentionRead(host: FindingsHostV1 | undefined, pluginID: string, connection: string | undefined, namespaces: readonly string[], clusterWide = false): AttentionRead {
  const narrowed = namespaces.length > 0;
  const findings = useConnectionFindings(host, connection === undefined ? undefined : { connection, ...(narrowed ? { scope: { dimension: NAMESPACE_DIMENSION, values: namespaces } } : {}) });
  const whole = useConnectionFindings(host, connection !== undefined && narrowed && clusterWide ? { connection } : undefined);
  const supported = host?.connection !== undefined;
  const cluster = narrowed && clusterWide ? whole : undefined;
  return useMemo(() => ({ supported, findings, cluster, at: connection === undefined ? undefined : { pluginID, connection } }), [supported, findings, cluster, pluginID, connection]);
}
