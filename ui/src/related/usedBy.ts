import type { GraphNeighbourhood } from '@omniviewdev/runtime/ui/v2';

// What uses an object, as the host's history of the connection says it: the neighbourhood of the object, read upwards along the relationships `uses` (a Pod or a workload that reads it) and `owns` (what makes a Pod), as one list of the
// things that use it with a Pod grouped under what makes it. The plugin reads nothing else: no list of Pods and no list of anything is held here, and the derivation is over the one answer the host gives, so that the day the history answers "who
// refers to this" in one call (backend catalog, UB1) this file is what is replaced. Pure.

/** The relationship that says an object reads another one: a Pod mounts a ConfigMap, an Ingress names a Secret. */
export const USES = 'uses';

/** The relationship that says an object makes another: a ReplicaSet makes a Pod. */
export const OWNS = 'owns';

/** The type of a Pod in the connection's catalog. */
export const POD_TYPE = 'k8s:/pods';

export const INGRESS_TYPE = 'k8s:networking.k8s.io/ingresses';
export const GATEWAY_TYPE = 'k8s:gateway.networking.k8s.io/gateways';

/** What is named as itself whoever made it: an Ingress an operator owns is still the Ingress that names the object, where a Pod is read as the workload that makes it. */
const OWN_NAME: readonly string[] = [INGRESS_TYPE, GATEWAY_TYPE];

/** How many steps up from the object the read follows: Pod, the ReplicaSet or Job that makes it, and the Deployment or CronJob that makes that. */
export const UP = 3;

/** The most resources the read holds: the host's own bound. */
export const MAX_NODES = 250;

/** What one row of the list names: a thing that uses the object, and the Pods of it that do. */
export type User = {
  /** The host's key of the resource, which names the row. */
  readonly id: string;
  /** The resource type token (`k8s:apps/deployments`). */
  readonly type: string;
  readonly name: string;
  /** Empty for a resource that lives in no namespace. */
  readonly namespace: string;
  /** How many Pods of it use the object. Zero for a workload that says so in its template and has none running, and for what is not a workload. */
  readonly pods: number;
  /** The resource itself says it uses the object (a workload's template, an Ingress), whether it has Pods or not. */
  readonly own: boolean;
  /** HOW it uses it, in the words its plugin declared for each relationship (`mounts`, `reads variables from`, `pulls images with`, `runs as`), once each and in the order a person reads them. Empty for a relationship declared with no word of its own. */
  readonly uses: readonly string[];
};

/** The words a plugin gives a use that says nothing more than that the object is used: they are not a way. */
const GENERIC = 'uses';

/** The order the ways of using an object are said in: what makes the Pod what it is, then what it reads. A way that is not here comes after them, in the order of its words. */
const WAYS: readonly string[] = ['runs as', 'takes its priority from', 'runs with', 'mounts', 'mounts with', 'reads variables from', 'pulls images with', 'lists as its token'];

const rank = (way: string): number => {
  const at = WAYS.indexOf(way);
  return at === -1 ? WAYS.length : at;
};

/** What the read says, and how far to trust it. */
export type UsedBy = {
  readonly users: readonly User[];
  /** Populations the host did not observe stand between this answer and the whole: a Pod that is not listed may exist. */
  readonly unobserved: boolean;
  /** A bound cut the answer: there are more than it names. */
  readonly cut: boolean;
};

const byName = (a: User, b: User): number => a.name.localeCompare(b.name, 'en') || a.type.localeCompare(b.type, 'en') || a.namespace.localeCompare(b.namespace, 'en');

/**
 * The things that use the object a read is of (its first node), each once, with the Pods that use it grouped under what makes them (a Deployment, a CronJob), as far up as the read went. A Pod whose owner the read does not hold is a row of its
 * own, and so is a resource that makes nothing the object is used through. An edge that does not end at the object, and a relationship that is neither of the two above, name nothing here.
 */
export function usedByOf(read: GraphNeighbourhood): UsedBy {
  const { nodes, edges } = read;
  const unobserved = read.coverage.partial;
  // The read is bounded in depth on purpose (the Ingresses of a Service are one step up): a read that stopped at the depth it was asked for is not cut. A bound on how many it holds is.
  const cut = read.truncation.truncated && read.truncation.causes.some((cause) => cause !== 'depth');
  if (nodes.length === 0) {
    return { users: [], unobserved, cut };
  }

  // Who makes whom, from the edges of `owns` (`source` makes `target`): the first maker the read names stands for a resource that has several.
  const maker = new Map<number, number>();
  for (const { source, target, type } of edges) {
    if (type === OWNS && source !== target && !maker.has(target)) {
      maker.set(target, source);
    }
  }

  const top = (index: number): number => {
    const seen = new Set<number>([index]);
    let at = index;
    for (let next = maker.get(at); next !== undefined && !seen.has(next); next = maker.get(at)) {
      seen.add(next);
      at = next;
    }

    return at;
  };

  // A resource may use the object in more than one way (a volume and a variable), and each way is an edge: the resource is one user, and each way is said once for it.
  const groups = new Map<number, { pods: number; own: boolean; ways: Set<string> }>();
  const counted = new Set<number>();
  for (const { source, target, type, label } of edges) {
    if (type !== USES || target !== 0 || source === 0) {
      continue;
    }

    const user = nodes[source];
    if (user === undefined) {
      continue;
    }

    const group = OWN_NAME.includes(user.resource.reference.address.type) ? source : top(source);
    const found = groups.get(group) ?? { pods: 0, own: false, ways: new Set<string>() };
    if (label !== '' && label !== GENERIC) {
      found.ways.add(label);
    }

    if (!counted.has(source)) {
      counted.add(source);
      if (group === source) {
        found.own = true;
      } else if (user.resource.reference.address.type === POD_TYPE) {
        found.pods += 1;
      }
    }

    groups.set(group, found);
  }

  const users: User[] = [];
  for (const [index, { pods, own, ways }] of groups) {
    const node = nodes[index];
    if (node === undefined) {
      continue;
    }

    const { address } = node.resource.reference;
    users.push({
      id: node.resource.addressKey,
      type: address.type,
      name: address.id,
      namespace: address.scope.find((entry) => entry.dimension === 'namespace')?.value ?? '',
      pods,
      own,
      uses: [...ways].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en')),
    });
  }

  return { users: users.sort(byName), unobserved, cut };
}
