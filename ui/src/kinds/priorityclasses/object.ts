import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { bodyOf, flag, isObject, metadataOf, text, type ObjectMeta } from '../object';

// The part of a PriorityClass that the list reads: the priority it gives, whether it is the one Pods without a class get, and whether it may preempt. A PriorityClass has no spec and no status: these fields are at the top of the
// object. Anything the object does not hold is absent here, and stays absent downstream (`../object.ts`).

export type PriorityClassObject = {
  readonly metadata?: ObjectMeta;
  /** `value`: the priority, a 32-bit integer. Absent for a value that is not a whole number. */
  readonly value?: number;
  readonly globalDefault?: boolean;
  readonly preemptionPolicy?: string;
  readonly description?: string;
};

/** What the list reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
function toPriorityClass(value: unknown): PriorityClassObject {
  if (!isObject(value)) {
    return {};
  }

  return {
    metadata: metadataOf(value.metadata),
    value: typeof value.value === 'number' && Number.isSafeInteger(value.value) ? value.value : undefined,
    // The API omits a `globalDefault` that is false.
    globalDefault: value.globalDefault === undefined ? false : flag(value.globalDefault),
    preemptionPolicy: text(value.preemptionPolicy),
    description: text(value.description),
  };
}

/** The PriorityClass a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function priorityClassObject(host: HostRecord): PriorityClassObject {
  return toPriorityClass(bodyOf(host));
}
