import { isObject, type Json } from '../../object';

// What may be written of an object, from what the object says of itself: one rule for the Editor and the Data tab, of every kind. What a controller or the cluster writes is only read; what an installer or the control plane keeps may be changed (repairing it is a normal job), with a warning that says what may happen to the change.

/** What only a kind knows of which of its objects are not a person's to write: the words why, by the object's name. */
export type KindReadOnly = (name: string) => string | undefined;

export type WriteRule = {
  /** Why the object is only read. */
  readonly locked?: string;
  /** What a person who changes it should know first. Never set beside `locked`. */
  readonly warning?: string;
};

const CONTROL_PLANE_NAMESPACES: ReadonlySet<string> = new Set(['kube-system', 'kube-node-lease']);
/** The ClusterRoles the cluster makes for people to bind; it gathers their rules from other ClusterRoles. */
const ROLES_FOR_PEOPLE: ReadonlySet<string> = new Set(['admin', 'edit', 'view']);
const SERVICE_KEPT = ['endpoints.kubernetes.io/managed-by', 'endpointslice.kubernetes.io/managed-by'];

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Json => (isObject(value) ? value : {});

function lockedBy(metadata: Json, immutable: boolean, kindRule: KindReadOnly | undefined): string | undefined {
  const name = text(metadata.name);
  const own = kindRule?.(name);
  if (own !== undefined) return own;
  if (immutable) return 'This object is immutable: it cannot be changed after it is made.';

  const owners = Array.isArray(metadata.ownerReferences) ? metadata.ownerReferences : [];
  const owner = owners.filter(isObject).find(({ controller }) => controller === true);
  if (owner !== undefined) {
    const kind = text(owner.kind);
    // A Node controls only the Pods it runs from its own files, and changing the Node changes none of them.
    return kind === 'Node'
      ? `This is a static Pod, made from a file on Node ${text(owner.name)}. Change that file instead.`
      : `${kind} ${text(owner.name)} controls this object. Change that ${kind} instead.`;
  }

  const labels = record(metadata.labels);
  const bootstrapped = labels['kubernetes.io/bootstrapping'] === 'rbac-defaults';
  if (bootstrapped && metadata.namespace === undefined && ROLES_FOR_PEOPLE.has(name)) {
    return `Kubernetes made this role for people to use and writes its rules itself. To add to it, make a ClusterRole with the label rbac.authorization.k8s.io/aggregate-to-${name}: "true".`;
  }
  // Only the names of access control may hold a colon, and `system:` there is reserved for the cluster.
  if (bootstrapped || name.startsWith('system:')) return 'Kubernetes made this object and keeps it.';

  // A person may name their own keeper on an EndpointSlice; a controller of the cluster says it is one.
  return SERVICE_KEPT.some((label) => text(labels[label]).includes('controller')) ? 'The cluster writes this object from its Service.' : undefined;
}

/** The tool that says it keeps the object, and what it does that may undo a change. Flux runs Helm, so it is asked first. */
function installerOf(metadata: Json): { readonly name: string; readonly next: string } | undefined {
  const labels = record(metadata.labels);
  const annotations = record(metadata.annotations);
  const managedBy = text(labels['app.kubernetes.io/managed-by']).toLowerCase();
  if (managedBy.startsWith('argo') || labels['argocd.argoproj.io/instance'] !== undefined || annotations['argocd.argoproj.io/tracking-id'] !== undefined) {
    return { name: 'Argo CD', next: 'Argo CD sync' };
  }
  if (managedBy.startsWith('flux') || labels['kustomize.toolkit.fluxcd.io/name'] !== undefined || labels['helm.toolkit.fluxcd.io/name'] !== undefined) {
    return { name: 'Flux', next: 'Flux sync' };
  }
  return managedBy === 'helm' || annotations['meta.helm.sh/release-name'] !== undefined ? { name: 'Helm', next: 'Helm upgrade' } : undefined;
}

function warningOf(metadata: Json): string | undefined {
  const installer = installerOf(metadata);
  const namespace = text(metadata.namespace);
  const said = [
    installer === undefined ? undefined : `${installer.name} manages this object. The next ${installer.next} may undo your change.`,
    CONTROL_PLANE_NAMESPACES.has(namespace) ? `This object is in ${namespace}, a namespace of the control plane. A wrong change here can break the cluster.` : undefined,
  ].filter((part) => part !== undefined);
  return said.length === 0 ? undefined : said.join(' ');
}

/** What may be written of the object whose record body is `body`. */
export function writeRule(body: unknown, kindRule?: KindReadOnly): WriteRule {
  const object = record(body);
  const metadata = record(object.metadata);
  const locked = lockedBy(metadata, object.immutable === true, kindRule);
  if (locked !== undefined) return { locked };

  const warning = warningOf(metadata);
  return warning === undefined ? {} : { warning };
}
