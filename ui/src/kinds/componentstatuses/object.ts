import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { isObject, metadataOf, objects, text, type ObjectMeta } from '../object';

// A ComponentStatus has no spec and no status: its `conditions` are at the top of the object, and the one that matters is `Healthy`.

export type ComponentStatusObject = {
  readonly metadata?: ObjectMeta;
  readonly healthy?: { readonly status?: string; readonly message?: string; readonly error?: string };
};

function toComponentStatus(value: unknown): ComponentStatusObject {
  if (!isObject(value)) {
    return {};
  }

  const found = objects(value.conditions)?.find((condition) => condition.type === 'Healthy');
  return {
    metadata: metadataOf(value.metadata),
    healthy: found === undefined ? undefined : { status: text(found.status), message: text(found.message) || undefined, error: text(found.error) || undefined },
  };
}

/** The ComponentStatus a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function componentStatusObject(host: HostRecord): ComponentStatusObject {
  return toComponentStatus(host.record.body);
}
