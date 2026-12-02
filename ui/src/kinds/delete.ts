import type { PageOperation } from '@omniviewdev/kit';
import type { HostRecord, ResolvedResourceTarget, ResourceCapability } from '@omniviewdev/runtime/ui/v1';

import type { ContextV1, ResourceDeleteTargetV1 } from '../contract/v1';

import type { KindActions } from './definition';

/** A retained record can still be displayed, but only its own acquisition may supply an action. */
export function matchesAcquisition(host: HostRecord, { targetId, target }: ResolvedResourceTarget): boolean {
  const { address } = host.record.reference;
  return host.targetId === targetId && host.route.connection === target.route.connection &&
    address.provider === target.provider && address.authority === target.authority && address.type === target.type;
}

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

/** Use the exact native reference and its preconditions, never reconstruct an address from display text. */
export function resourceDeleteTarget(
  host: HostRecord,
  acquired: ResolvedResourceTarget,
  capabilities: readonly ResourceCapability[],
  kind: string,
  name: string,
  namespace: string | undefined,
): ResourceDeleteTargetV1 | undefined {
  const { reference, sourceRevision } = host.record;
  const { address, incarnation } = reference;
  if (!matchesAcquisition(host, acquired) || address.provider !== 'kubernetes' || !address.authority ||
    !incarnation || !name || address.id !== name || deletionInProgress(host)) {
    return undefined;
  }

  const [scope] = address.scope;
  if (namespace === undefined ? address.scope.length !== 0 :
    !namespace || address.scope.length !== 1 || scope?.dimension !== 'namespace' || scope.value !== namespace) {
    return undefined;
  }

  // Native Kubernetes capabilities describe the allowed namespaces and the name query dimension.
  // Discovery advertises a verb; Kubernetes still decides whether the current user may call it.
  if (!capabilities.some((capability) => capability.operation === 'delete' && capability.scope.every((constraint) => {
    const value = constraint.dimension === 'name' ? name : constraint.dimension === 'namespace' ? namespace : undefined;
    return value !== undefined && (constraint.match === 'any' || constraint.values.includes(value));
  }))) {
    return undefined;
  }

  return { reference, name, kind, scope: namespace, expectedRevision: sourceRevision };
}

const ignore = (): void => undefined;

export type DeleteAction = KindActions[string];

const TERMINATING: DeleteAction = { onSelect: ignore, disabledReason: 'This resource is already terminating.' };
const HOST_UNAVAILABLE: DeleteAction = { onSelect: ignore, disabledReason: 'This version of Omniview cannot delete resources here.' };
const TARGET_UNAVAILABLE: DeleteAction = { onSelect: ignore, disabledReason: 'Delete is unavailable for this resource.' };

/** The detail page only requests confirmation. The host owns the mutation and its outcome. */
export function detailDeleteAction(
  open: ContextV1['deleteResources'],
  resolve: (() => ResourceDeleteTargetV1 | undefined) | undefined,
  terminating: boolean,
): DeleteAction {
  if (terminating) return TERMINATING;
  if (open === undefined) return HOST_UNAVAILABLE;
  if (resolve === undefined || resolve() === undefined) return TARGET_UNAVAILABLE;
  return {
    onSelect: () => {
      // The displayed record may have lost its live witness since the last render.
      const target = resolve();
      if (target !== undefined) open([target]);
    },
  };
}
