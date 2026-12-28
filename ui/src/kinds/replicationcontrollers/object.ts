import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { strings } from '../detail/object';
import { count, isObject, member, metadataOf, objects, text, type ObjectMeta } from '../object';

// The part of a ReplicationController that the list reads. The API omits a count that is zero (`omitempty`), so a count the status does not carry is the API's zero; that is read in `row.ts`, where it is
// known whether the object has a status at all. Anything else the object does not hold is absent here, and stays absent downstream (`../object.ts`).

export type ReplicationControllerObject = {
  readonly metadata?: ObjectMeta;
  readonly spec?: {
    readonly replicas?: number;
    /** The labels of the Pods it keeps: a plain map, not a LabelSelector. */
    readonly selector: Readonly<Record<string, string>>;
    readonly containers: ReadonlyArray<{ readonly name?: string; readonly image?: string }>;
  };
  readonly status?: {
    readonly replicas?: number;
    readonly readyReplicas?: number;
    readonly availableReplicas?: number;
    readonly conditions: ReadonlyArray<{ readonly type?: string; readonly status?: string }>;
  };
};

function toReplicationController(value: unknown): ReplicationControllerObject {
  if (!isObject(value)) {
    return {};
  }

  const { metadata, spec, status } = value;
  return {
    metadata: metadataOf(metadata),
    spec: isObject(spec)
      ? {
        replicas: count(spec.replicas),
        selector: strings(spec.selector),
        containers: (objects(member(member(spec.template, 'spec'), 'containers')) ?? []).map((container) => ({ name: text(container.name), image: text(container.image) })),
      }
      : undefined,
    status: isObject(status)
      ? {
        replicas: count(status.replicas),
        readyReplicas: count(status.readyReplicas),
        availableReplicas: count(status.availableReplicas),
        conditions: (objects(status.conditions) ?? []).map((condition) => ({ type: text(condition.type), status: text(condition.status) })),
      }
      : undefined,
  };
}

/** The ReplicationController a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function replicationControllerObject(host: HostRecord): ReplicationControllerObject {
  return toReplicationController(host.record.body);
}
