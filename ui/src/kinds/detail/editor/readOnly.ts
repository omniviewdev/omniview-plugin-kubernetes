import { valueToJSON, type Value } from '@omniviewdev/runtime/ui/v2';

import { isObject } from '../../object';

// Which objects are only read, from what the object says of itself (the policy of the YAML editor up to 0.21): what a controller, an installer or the control plane writes is changed there, not here.

/** What only a kind knows of which of its objects are not a person's to write: the words why, by the object's name. */
export type KindReadOnly = (name: string) => string | undefined;

const CONTROL_PLANE_NAMESPACES: ReadonlySet<string> = new Set(['kube-system', 'kube-node-lease']);
const INSTALLERS = /^(?:helm|argocd|flux|fluxcd)$/i;
const SERVICE_KEPT = ['endpoints.kubernetes.io/managed-by', 'endpointslice.kubernetes.io/managed-by'];

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The words why the object of `body` is read-only, or undefined for one a person may edit. */
export function readOnlyReason(body: Value, kindRule?: KindReadOnly): string | undefined {
  const fields = body.kind === 'map' ? body.value.metadata : undefined;
  const metadata = fields === undefined ? undefined : valueToJSON(fields);
  if (!isObject(metadata)) return undefined;

  const name = text(metadata.name);
  const own = kindRule?.(name);
  if (own !== undefined) return own;

  const owners = Array.isArray(metadata.ownerReferences) ? metadata.ownerReferences : [];
  const owner = owners.filter(isObject).find(({ controller }) => controller === true);
  if (owner !== undefined) {
    return `${text(owner.kind)} ${text(owner.name)} controls this object. Change that ${text(owner.kind)} instead.`;
  }
  const namespace = text(metadata.namespace);
  if (CONTROL_PLANE_NAMESPACES.has(namespace)) return `This object is in ${namespace}, a namespace of the control plane.`;

  const labels = isObject(metadata.labels) ? metadata.labels : {};
  // Only the names of access control may hold a colon, and `system:` there is reserved for the cluster.
  if (name.startsWith('system:') || labels['kubernetes.io/bootstrapping'] === 'rbac-defaults') return 'Kubernetes made this object for its own parts.';

  const installer = text(labels['app.kubernetes.io/managed-by']);
  if (INSTALLERS.test(installer)) return `${installer} manages this object. Change it there.`;
  // A person may name their own keeper on an EndpointSlice; a controller of the cluster says it is one.
  if (SERVICE_KEPT.some((label) => text(labels[label]).includes('controller'))) return 'The cluster writes this object from its Service.';
  return undefined;
}
