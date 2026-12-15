import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { bodyOf, isObject, metadataOf, text, type ObjectMeta } from '../object';

// The part of a RuntimeClass that the list reads: the handler the node's runtime runs its Pods with. A RuntimeClass has no spec and no status: the handler is at the top of the object, beside the overhead and the scheduling that the page reads
// (`./detail.ts`). Anything the object does not hold is absent here, and stays absent downstream (`../object.ts`).

export type RuntimeClassObject = {
  readonly metadata?: ObjectMeta;
  readonly handler?: string;
};

/** What the list reads of an object of unknown shape: each field kept only when it has the type the API gives it. */
function toRuntimeClass(value: unknown): RuntimeClassObject {
  return isObject(value) ? { metadata: metadataOf(value.metadata), handler: text(value.handler) } : {};
}

/** The RuntimeClass a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function runtimeClassObject(host: HostRecord): RuntimeClassObject {
  return toRuntimeClass(bodyOf(host));
}
