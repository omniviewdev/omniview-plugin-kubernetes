import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, isObject, metadataOf, text, type ObjectMeta } from '../object';

// The part of a Lease that the list reads: who holds it and how it is renewed. Anything the object does not hold is absent here, and stays absent downstream (`../object.ts`).

export type LeaseObject = {
  readonly metadata?: ObjectMeta;
  readonly holder?: string;
  readonly duration?: number;
  readonly transitions?: number;
  readonly renewTime?: string;
  readonly acquireTime?: string;
};

function toLease(value: unknown): LeaseObject {
  if (!isObject(value)) {
    return {};
  }

  const spec = isObject(value.spec) ? value.spec : {};
  return {
    metadata: metadataOf(value.metadata),
    holder: text(spec.holderIdentity) || undefined,
    duration: count(spec.leaseDurationSeconds),
    transitions: count(spec.leaseTransitions),
    renewTime: text(spec.renewTime),
    acquireTime: text(spec.acquireTime),
  };
}

/** The Lease a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function leaseObject(host: HostRecord): LeaseObject {
  return toLease(host.record.body);
}
