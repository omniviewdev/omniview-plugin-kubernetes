import { EmptyState } from '@omniviewdev/kit';

import type { Failure } from './usePermissionWindow';

export function PermissionProblem({ problem, partial, retry, workload = false }: {
  readonly problem: Failure;
  readonly partial: boolean;
  readonly retry: () => void;
  readonly workload?: boolean;
}) {
  switch (problem) {
    case 'denied': return <EmptyState compact icon="lock" title={workload ? 'Permission to read RBAC data denied' : 'Permission to read rules denied'} />;
    case 'sign-in': return <EmptyState compact icon="lock" title="Sign in to this connection" />;
    case 'changed': return <EmptyState compact icon="shield" title={workload ? 'Workload changed' : 'Rules changed'} hint="Refresh this resource." />;
    case 'removed': return <EmptyState compact icon="shield" title="Resource no longer found" hint="Refresh this resource." />;
    case 'limit': return <EmptyState compact icon="shield" title="Permission grid exceeds the result limit" />;
    case 'reset': return <EmptyState compact icon="refresh" title={workload ? 'Permission data changed' : 'API discovery changed'} action={{ label: 'Refresh results', onSelect: retry }} />;
    case 'failed': return <EmptyState compact icon="shield" title={partial ? 'Some permission targets could not be loaded' : workload ? 'RBAC data unavailable' : 'Rules unavailable'}
      hint={partial ? 'Showing only the targets read so far.' : undefined} action={{ label: 'Retry', onSelect: retry }} />;
  }
}
