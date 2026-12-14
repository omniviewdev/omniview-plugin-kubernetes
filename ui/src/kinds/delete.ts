import type { PageHeaderCommand, PageOperation } from '@omniviewdev/kit';
import type { ContextV1, ResourceDeleteTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord, ResolvedResourceTarget, ResourceCapability } from '@omniviewdev/runtime/ui/v2';

import { matchesAcquisition, matchesNativeIdentity } from './evidence';

export function deletionInProgress(host: HostRecord | undefined): boolean {
  const body = host?.record.body;
  const metadata = body?.kind === 'map' ? body.value.metadata : undefined;
  const timestamp = metadata?.kind === 'map' ? metadata.value.deletionTimestamp : undefined;
  return (timestamp?.kind === 'string' || timestamp?.kind === 'timestamp') && timestamp.value !== '';
}

export const DELETION_IN_PROGRESS: PageOperation = {
  title: 'Delete resource',
  state: 'running',
  text: 'Waiting for Kubernetes to remove this resource.',
  progress: 'indeterminate',
};

/**
 * Whether the record is the exact native resource of this acquisition, named `name` in `namespace`, and the connection may be asked to delete it now: it is not already terminating, and a Delete capability covers it.
 * The reference and its preconditions are the record's own, never reconstructed from display text.
 */
export function canDelete(
  host: HostRecord,
  acquired: ResolvedResourceTarget,
  capabilities: readonly ResourceCapability[],
  name: string,
  namespace: string | undefined,
): boolean {
  if (!matchesAcquisition(host, acquired) || !matchesNativeIdentity(host.record.reference, name, namespace) || deletionInProgress(host)) {
    return false;
  }

  // Native Kubernetes capabilities describe the allowed namespaces and the name query dimension.
  // Discovery advertises a verb; Kubernetes still decides whether the current user may call it.
  return capabilities.some((capability) => capability.operation === 'delete' && capability.scope.every((constraint) => {
    const value = constraint.dimension === 'name' ? name : constraint.dimension === 'namespace' ? namespace : undefined;
    return value !== undefined && (constraint.match === 'any' || constraint.values.includes(value));
  }));
}

/** Use the exact native reference and its preconditions, never reconstruct an address from display text. */
export function resourceDeleteTarget(
  host: HostRecord,
  acquired: ResolvedResourceTarget,
  capabilities: readonly ResourceCapability[],
  kind: string,
  name: string,
  namespace: string | undefined,
): ResourceDeleteTargetV1 | undefined {
  if (!canDelete(host, acquired, capabilities, name, namespace)) {
    return undefined;
  }

  const { reference, sourceRevision } = host.record;
  return { reference, name, kind, scope: namespace, expectedRevision: sourceRevision };
}

const ignore = (): void => undefined;

const DELETE = { id: 'delete', label: 'Delete' };
const TERMINATING: PageHeaderCommand = { ...DELETE, onSelect: ignore, disabledReason: 'This resource is already terminating.' };
const TARGET_UNAVAILABLE: PageHeaderCommand = { ...DELETE, onSelect: ignore, disabledReason: 'Delete is unavailable for this resource.' };

/** The detail page only requests confirmation. The host owns the mutation and its outcome. */
export function detailDeleteCommand(
  open: ContextV1['deleteResources'],
  resolve: (() => ResourceDeleteTargetV1 | undefined) | undefined,
  terminating: boolean,
): PageHeaderCommand | undefined {
  if (open === undefined) return undefined;
  if (terminating) return TERMINATING;
  if (resolve === undefined || resolve() === undefined) return TARGET_UNAVAILABLE;
  return {
    ...DELETE,
    onSelect: () => {
      // The displayed record may have lost its live witness since the last render.
      const target = resolve();
      if (target !== undefined) open([target]);
    },
  };
}
