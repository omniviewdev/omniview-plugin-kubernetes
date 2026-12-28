import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useConnectionMetadata, useConnectionReadiness, useResourceTypes } from '@omniviewdev/runtime/ui/v2';
import { useMemo } from 'react';

import { useChosenConnection } from '../connection';

// What the Overview reads ahead of being opened (the contract's `usePrefetch`): the cheap part of its reads, the connection's readiness, its catalog and its facts, which `useOverviewPage` reads with the same arguments. Not the
// nine collections the page opens (`useOverviewPage`): that is a read of every Pod and Deployment of the cluster for a page that a person has not asked for yet. It never connects.
export function usePrefetchOverview({ plugin, route }: ContextV1): void {
  const connectionID = useChosenConnection(plugin, route.connection).chosen?.id;
  const reading = connectionID !== undefined;
  const catalogRoute = useMemo(() => ({ connection: connectionID ?? '' }), [connectionID]);
  const readiness = useConnectionReadiness({ pluginID: plugin, connectionID: catalogRoute.connection, enabled: reading });
  useResourceTypes({ pluginID: plugin, route: catalogRoute, enabled: reading });
  useConnectionMetadata({ pluginID: plugin, connectionID, enabled: reading && readiness.phase === 'connected' });
}
