import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { flag, isObject, metadataOf, objects, text, type ObjectMeta } from '../object';

// The part of a CSIDriver that the list reads: what the cluster must do for the volumes of the driver. The server fills the ones a driver leaves out.

export type CSIDriverObject = {
  readonly metadata?: ObjectMeta;
  readonly attachRequired?: boolean;
  readonly podInfoOnMount?: boolean;
  readonly storageCapacity?: boolean;
  readonly requiresRepublish?: boolean;
  readonly fsGroupPolicy?: string;
  readonly modes: readonly string[];
  readonly audiences: readonly string[];
};

function toCSIDriver(value: unknown): CSIDriverObject {
  if (!isObject(value)) {
    return { modes: [], audiences: [] };
  }

  const spec = isObject(value.spec) ? value.spec : {};
  return {
    metadata: metadataOf(value.metadata),
    attachRequired: flag(spec.attachRequired),
    podInfoOnMount: flag(spec.podInfoOnMount),
    storageCapacity: flag(spec.storageCapacity),
    requiresRepublish: flag(spec.requiresRepublish),
    fsGroupPolicy: text(spec.fsGroupPolicy),
    modes: Array.isArray(spec.volumeLifecycleModes) ? spec.volumeLifecycleModes.filter((mode): mode is string => typeof mode === 'string') : [],
    audiences: (objects(spec.tokenRequests) ?? []).map((request) => text(request.audience) ?? ''),
  };
}

/** The CSIDriver a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function csiDriverObject(host: HostRecord): CSIDriverObject {
  return toCSIDriver(host.record.body);
}
