import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, isObject, member, metadataOf, objects, text, type ObjectMeta } from '../object';

// The part of a Service that the list reads: its type, its cluster address and its ports. A Service of type ExternalName has no cluster address and may have no ports, and the API omits what is empty.
// Anything the object does not hold is absent here, and stays absent downstream (`../object.ts`).

export type ServicePort = {
  readonly port?: number;
  readonly nodePort?: number;
  readonly protocol?: string;
};

export type ServiceObject = {
  readonly metadata?: ObjectMeta;
  readonly spec?: { readonly type?: string; readonly clusterIP?: string; readonly ports?: readonly ServicePort[]; readonly externalName?: string; readonly externalIPs: readonly string[] };
  /** The addresses and host names a load balancer was given. */
  readonly ingress: readonly string[];
};

/** What the list reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
function toService(value: unknown): ServiceObject {
  if (!isObject(value)) {
    return { ingress: [] };
  }

  const { metadata, spec, status } = value;
  return {
    metadata: metadataOf(metadata),
    spec: isObject(spec)
      ? {
        type: text(spec.type),
        clusterIP: text(spec.clusterIP),
        ports: objects(spec.ports)?.map((port) => ({ port: count(port.port), nodePort: count(port.nodePort), protocol: text(port.protocol) })),
        externalName: text(spec.externalName) || undefined,
        externalIPs: Array.isArray(spec.externalIPs) ? spec.externalIPs.filter((ip): ip is string => typeof ip === 'string') : [],
      }
      : undefined,
    ingress: (objects(member(member(status, 'loadBalancer'), 'ingress')) ?? []).flatMap((entry) => text(entry.ip) || text(entry.hostname) || []),
  };
}

/** The Service a record holds. A body that is not a Service gives an empty one, never an error: one odd object must not take the list down. */
export function serviceObject(host: HostRecord): ServiceObject {
  return toService(host.record.body);
}
