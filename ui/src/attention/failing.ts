import type { ConnectionFindingV1, GraphResourceTarget } from '@omniviewdev/runtime/ui/v2';

// The objects that fail by the rules of the Overview's Workloads table (`../kinds/verdicts.ts`), and which of them no finding speaks of. Needs attention says that there are no findings only where there is none of these either, and
// names each of them in a row of its own beside what the checks found.

/** A kind's object that fails, as the lists of the kind say it. */
export type Failing = {
  /** The type, as the checks name it (`k8s:apps/statefulsets`), and the word for one of it. */
  readonly type: string;
  readonly noun: string;
  readonly name: string;
  readonly namespace: string;
  readonly word: string;
  readonly role: 'error' | 'attention';
  /** Of a Pod: what controls it. */
  readonly controller?: { readonly kind: string; readonly name: string } | undefined;
  readonly address?: { readonly provider: string; readonly type: string; readonly scope: ReadonlyArray<{ readonly dimension: string; readonly value: string }>; readonly id: string } | undefined;
};

/** An object that has muted findings (snoozed or suppressed), of which the host says nothing else. The runtime that this is built against has no type for it yet. */
export type MutedTarget = { readonly target: GraphResourceTarget; readonly count: number };

/** A row for objects that no finding speaks of: one object, or the Pods of one owner that say the same word. */
export type Uncovered = Failing & { readonly members: number };

const PODS = 'k8s:/pods';

const CONTROLLERS = new Map([
  ['ReplicaSet', 'k8s:apps/deployments'],
  ['StatefulSet', 'k8s:apps/statefulsets'],
  ['DaemonSet', 'k8s:apps/daemonsets'],
  ['Job', 'k8s:batch/jobs'],
]);

/** The workload of the Workloads table that a Pod is of; a Deployment's Pods are controlled by its ReplicaSet, which is named for it and a hash. */
function workloadOf({ controller }: Failing): { readonly type: string; readonly name: string } | undefined {
  const type = controller === undefined ? undefined : CONTROLLERS.get(controller.kind);
  return type === undefined ? undefined : { type, name: controller!.kind === 'ReplicaSet' ? controller!.name.replace(/-[^-]+$/u, '') : controller!.name };
}

const namespaceOf = (scope: ReadonlyArray<{ readonly dimension: string; readonly value: string }>): string => scope.find((part) => part.dimension === 'namespace')?.value ?? '';

/** The type of a Pod's owner: of the Workloads table where it has one, else the kind that the Pod names. */
const ownerKind = (pod: Failing): string | undefined => workloadOf(pod)?.type ?? pod.controller?.kind;

const keyOf = ({ reference: { address: { type, scope, id } } }: GraphResourceTarget): string => `${type} ${namespaceOf(scope)} ${id}`;

/**
 * The failing objects that none of `findings` speaks of and that have no muted finding (`muted`). A finding speaks of the object it is on, a row of several of the Pods of their owner too, and a finding on a Pod of the workload that the
 * Pod is of. A Pod of a workload that fails itself is said by that workload's row, and Pods of one owner that say one word are one row.
 */
export function uncovered(failing: readonly Failing[], findings: readonly ConnectionFindingV1[], muted: readonly MutedTarget[] = []): readonly Uncovered[] {
  if (failing.length === 0) {
    return [];
  }

  const on = new Set(muted.map(({ target }) => keyOf(target)));
  const failingPods = new Map(failing.filter((one) => one.type === PODS).map((pod) => [`${PODS} ${pod.namespace} ${pod.name}`, pod]));
  const owners = new Set<string>();
  for (const { target, name, members } of findings) {
    if (target !== undefined) {
      const key = keyOf(target);
      on.add(key);
      // A row of several names their owner and not its kind, which is that of the Pod it names. Where that Pod does not fail the kind is not known, and the owner speaks of none: two owners may have one name.
      const named = members > 1 ? failingPods.get(key) : undefined;
      const kind = named === undefined ? undefined : ownerKind(named);
      if (kind !== undefined) {
        owners.add(`${kind} ${namespaceOf(target.reference.address.scope)} ${name}`);
      }
    }
  }

  const spoken = ({ type, namespace, name }: { readonly type: string; readonly namespace: string; readonly name: string }): boolean => on.has(`${type} ${namespace} ${name}`);
  const coveredPod = (pod: Failing): boolean => {
    const workload = workloadOf(pod);
    const kind = ownerKind(pod);
    const owned = [pod.controller?.name, workload?.name].some((name) => name !== undefined && owners.has(`${kind!} ${pod.namespace} ${name}`));
    return spoken(pod) || owned || (workload !== undefined && spoken({ ...workload, namespace: pod.namespace }));
  };

  const pods: Failing[] = [];
  const workloads: Failing[] = [];
  // The workloads that a finding on one of their Pods speaks of.
  const through = new Set<string>();
  for (const one of failing) {
    if (one.type !== PODS) {
      workloads.push(one);
    } else if (coveredPod(one)) {
      const workload = workloadOf(one);
      if (workload !== undefined) {
        through.add(`${workload.type} ${one.namespace} ${workload.name}`);
      }
    } else {
      pods.push(one);
    }
  }

  const listed = new Set(failing.filter((one) => one.type !== PODS).map(({ type, namespace, name }) => `${type} ${namespace} ${name}`));
  const rows = new Map<string, Uncovered>();
  for (const one of workloads) {
    if (!spoken(one) && !through.has(`${one.type} ${one.namespace} ${one.name}`)) {
      rows.set(`${one.type} ${one.namespace} ${one.name}`, { ...one, members: 1 });
    }
  }

  for (const pod of pods) {
    const workload = workloadOf(pod);
    if (workload !== undefined && listed.has(`${workload.type} ${pod.namespace} ${workload.name}`)) {
      continue;
    }

    const owner = workload?.name ?? pod.controller?.name;
    const key = `${PODS} ${pod.namespace} ${owner ?? pod.name} ${pod.word}`;
    const held = rows.get(key);
    rows.set(key, held === undefined ? { ...pod, members: 1 } : { ...held, name: owner ?? held.name, members: held.members + 1 });
  }

  return [...rows.values()];
}
