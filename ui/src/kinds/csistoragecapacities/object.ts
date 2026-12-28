import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { isObject, metadataOf, text, type ObjectMeta } from '../object';

// A CSIStorageCapacity is what a driver says is free for one StorageClass in one part of the cluster. Its fields are at the top of the object.

export type CSIStorageCapacityObject = {
  readonly metadata?: ObjectMeta;
  readonly storageClassName?: string;
  readonly capacity?: string;
  readonly maximumVolumeSize?: string;
};

function toCSIStorageCapacity(value: unknown): CSIStorageCapacityObject {
  if (!isObject(value)) {
    return {};
  }

  return {
    metadata: metadataOf(value.metadata),
    storageClassName: text(value.storageClassName) || undefined,
    capacity: text(value.capacity),
    maximumVolumeSize: text(value.maximumVolumeSize),
  };
}

/** The CSIStorageCapacity a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function csiStorageCapacityObject(host: HostRecord): CSIStorageCapacityObject {
  return toCSIStorageCapacity(host.record.body);
}
