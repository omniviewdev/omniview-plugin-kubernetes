import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v2';

type ValueMap = Extract<Value, { kind: 'map' }>['value'];

/** Owner-only. These values never become extension props. Keep the original record for native attestation. */
export type LocatedObject = {
  readonly record: HostRecord;
  readonly uid: string;
  readonly kind: string;
  readonly metadata: ValueMap;
};

/** Cross-check both native identity and Kubernetes metadata against the explicitly selected owner location. `namespace` is undefined for a cluster-scoped kind, which then has none.
 * `current` must come from the healthy source's current acquisition, not from its retained presentation. */
export function locateObject(
  current: HostRecord | undefined,
  connection: string | undefined,
  namespace: string | undefined,
  name: string,
  resourceType: string,
  resourceKind: string,
): LocatedObject | undefined {
  if (!current || !connection || namespace === '' || !name || current.route.connection !== connection)
    return;
  const { address, incarnation } = current.record.reference;
  if (
    address.provider !== 'kubernetes' ||
    !address.authority ||
    address.type !== resourceType ||
    address.id !== name ||
    (namespace === undefined
      ? address.scope.length !== 0
      : address.scope.length !== 1 || address.scope[0]?.dimension !== 'namespace' || address.scope[0].value !== namespace) ||
    !incarnation ||
    incarnation.length > 256
  )
    return;
  const body = current.record.body;
  if (body.kind !== 'map') return;
  const { kind, metadata } = body.value;
  if (kind?.kind !== 'string' || kind.value !== resourceKind || metadata?.kind !== 'map') return;
  const { name: actualName, namespace: actualNamespace, uid } = metadata.value;
  if (
    actualName?.kind !== 'string' ||
    actualName.value !== name ||
    (namespace === undefined
      ? actualNamespace !== undefined
      : actualNamespace?.kind !== 'string' || actualNamespace.value !== namespace) ||
    uid?.kind !== 'string' ||
    uid.value !== incarnation
  )
    return;
  return { record: current, uid: incarnation, kind: kind.value, metadata: metadata.value };
}

/** The one label of an object that says which extension manages it. Only this key of the object's own labels (never a template's) participates: the Pod, Deployment, Service and terminal points publish its value as `managedBy` (`facts.ts`, `managerOf`). */
export const MANAGED_BY_LABEL = 'extensions.omniview.dev/managed-by';

/** The object's own labels (`metadata.labels`), those whose value is text: what the facts of its labels are made from (`facts.ts`). */
export function ownLabels(metadata: LocatedObject['metadata']): Readonly<Record<string, string>> {
  const labels = metadata.labels;
  return Object.fromEntries(
    Object.entries(labels?.kind === 'map' ? labels.value : {}).flatMap(([key, value]) =>
      value.kind === 'string' ? [[key, value.value] as const] : [],
    ),
  );
}
