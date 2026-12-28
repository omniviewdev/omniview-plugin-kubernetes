import { exactAt, type HostRecord, type Value } from '@omniviewdev/runtime/ui/v2';

import { isObject, member } from '../kinds/object';

// What a forward reads of a record, and what it sends the host of one. A record of an unknown shape says nothing, and is never an error.

/** A member of the record's `spec`. */
export const specMember = ({ record }: HostRecord, name: string): unknown => member(member(record.body, 'spec'), name);

/** Whether a value is labels to find Pods by: a map with a label that has a text value, which is all the forwarder takes of one. A map with none would find every Pod of the namespace, and the forwarder would take any of them. */
const hasLabels = (value: unknown): boolean => isObject(value) && Object.values(value).some((label) => typeof label === 'string');

/** Whether a workload's selector finds Pods by labels, where its forwarder reads them: `spec.selector.matchLabels`. A selector of `matchExpressions` alone is one the forwarder refuses. */
export const workloadSelects = (host: HostRecord): boolean => hasLabels(member(specMember(host, 'selector'), 'matchLabels'));

/** Whether a Service's selector finds Pods by labels, where its forwarder reads them: `spec.selector` itself, a map of labels (a ReplicationController's is the same). A Service with none, an ExternalName one for instance, has no Pods to forward to. */
export const serviceSelects = (host: HostRecord): boolean => hasLabels(specMember(host, 'selector'));

/**
 * The body a forward is sent for a workload or a Service, from its record: the identity the record names (`metadata.name` and `namespace`), the selector that finds the Pods (`spec.selector`) and the ports a Service maps (`spec.ports`), each
 * member as the record holds it, so that a number stays an exact `int64` and a named `targetPort` stays its name. Nothing else: the host takes at most 64 KiB of a body, which the template of a Deployment, its environment and its managed fields
 * can pass, and the forwarder reads no more than these. The body names no `uid`, `kind` or `apiVersion`: the forwarder takes the identity from the reference the request carries and checks a body against it, and a second claim of the identity is
 * one that could disagree.
 */
export function forwardBody({ record }: HostRecord): Value {
  const part = (of: string, names: readonly string[]): Value => ({
    kind: 'map',
    value: Object.fromEntries(names.flatMap((name): Array<[string, Value]> => {
      const value = exactAt(record, [of, name]);
      return value === undefined ? [] : [[name, value]];
    })),
  });
  return { kind: 'map', value: { metadata: part('metadata', ['name', 'namespace']), spec: part('spec', ['selector', 'ports']) } };
}
