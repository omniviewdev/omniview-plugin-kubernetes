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
    case 'sign-in': return <EmptyState compact icon="lock" title="Sign-in needed" />;
    case 'changed': return <EmptyState compact icon="shield" title={workload ? 'Workload changed' : 'Rules changed'} hint="Refresh needed" />;
    case 'removed': return <EmptyState compact icon="shield" title="Resource no longer found" hint="Refresh needed" />;
    case 'limit': return <EmptyState compact icon="shield" title="Too many to show" />;
    case 'reset': return <EmptyState compact icon="refresh" title={workload ? 'Permission data changed' : 'API discovery changed'} action={{ label: 'Refresh results', onSelect: retry }} />;
    case 'failed': return <EmptyState compact icon="shield" title={partial ? 'Some permission targets could not be loaded' : workload ? 'RBAC data unavailable' : 'Rules unavailable'}
      hint={partial ? 'Partial result' : undefined} action={{ label: 'Retry', onSelect: retry }} />;
  }
}
