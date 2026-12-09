import type { HostRecord, Value } from '@omniviewdev/runtime/ui/v1';

// What a forward reads of a record, and what it sends the host of one. A page makes the reads on every render, so they are made on the record's own tree of values, with nothing converted or kept (the Logs command reads the counts of a status the same
// way, `../logs/workload/command.ts`): a few property reads. A record of an unknown shape says nothing, and is never an error.

type Members = Readonly<Partial<Record<string, Value>>>;

const NOTHING: Members = {};

/** The members of a value that is a map, and none of any other value. */
export const membersOf = (value: Value | undefined): Members => (value?.kind === 'map' ? value.value : NOTHING);

/** The members of the record's `spec`. */
export const specOf = ({ record }: HostRecord): Members => membersOf(membersOf(record.body).spec);

/** Whether a value is labels to find Pods by: a map with a label that has a text value, which is all the forwarder takes of one. A map with none would find every Pod of the namespace, and the forwarder would take any of them. */
const hasLabels = (value: Value | undefined): boolean => Object.values(membersOf(value)).some((label) => label?.kind === 'string');

/** Whether a workload's selector finds Pods by labels, where its forwarder reads them: `spec.selector.matchLabels`. A selector of `matchExpressions` alone is one the forwarder refuses. */
export const workloadSelects = (host: HostRecord): boolean => hasLabels(membersOf(specOf(host).selector).matchLabels);

/** Whether a Service's selector finds Pods by labels, where its forwarder reads them: `spec.selector` itself, a map of labels (a ReplicationController's is the same). A Service with none, an ExternalName one for instance, has no Pods to forward to. */
export const serviceSelects = (host: HostRecord): boolean => hasLabels(specOf(host).selector);

/** The members of `from` that are among `names`, as it holds them. */
function only(from: Members, names: readonly string[]): { readonly [name: string]: Value } {
  return Object.fromEntries(
    names.flatMap((name): Array<[string, Value]> => {
      const member = from[name];
      return member === undefined ? [] : [[name, member]];
    }),
  );
}

/**
 * The body a forward is sent for a workload or a Service, from its record: the identity the record names (`metadata.name` and `namespace`), the selector that finds the Pods (`spec.selector`) and the ports a Service maps (`spec.ports`), each
 * member as the record holds it, so that a number stays an exact `int64` and a named `targetPort` stays its name. Nothing else: the host takes at most 64 KiB of a body, which the template of a Deployment, its environment and its managed fields
 * can pass, and the forwarder reads no more than these. The body names no `uid`, `kind` or `apiVersion`: the forwarder takes the identity from the reference the request carries and checks a body against it, and a second claim of the identity is
 * one that could disagree.
 */
export function forwardBody({ record }: HostRecord): Value {
  const { metadata, spec } = membersOf(record.body);
  return {
    kind: 'map',
    value: {
      metadata: { kind: 'map', value: only(membersOf(metadata), ['name', 'namespace']) },
      spec: { kind: 'map', value: only(membersOf(spec), ['selector', 'ports']) },
    },
  };
}
