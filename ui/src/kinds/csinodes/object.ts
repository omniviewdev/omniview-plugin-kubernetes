import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

import { count, isObject, member, metadataOf, objects, text, type ObjectMeta } from '../object';

// A CSINode says which CSI drivers run on the Node of its name, and what each may be asked there.

export type CSINodeDriver = {
  readonly name?: string;
  readonly nodeID?: string;
  /** How many volumes of the driver the node takes; absent for a driver that states no limit. */
  readonly volumes?: number;
  readonly allocatable: boolean;
  readonly topologyKeys: readonly string[];
};

export type CSINodeObject = {
  readonly metadata?: ObjectMeta;
  readonly drivers?: readonly CSINodeDriver[];
};

function toCSINode(value: unknown): CSINodeObject {
  if (!isObject(value)) {
    return {};
  }

  return {
    metadata: metadataOf(value.metadata),
    // A node with no driver has `drivers: null`.
    drivers: isObject(value.spec) ? (objects(value.spec.drivers) ?? []).map((driver) => ({
      name: text(driver.name),
      nodeID: text(driver.nodeID),
      volumes: count(member(driver.allocatable, 'count')),
      allocatable: isObject(driver.allocatable),
      topologyKeys: Array.isArray(driver.topologyKeys) ? driver.topologyKeys.filter((key): key is string => typeof key === 'string') : [],
    })) : undefined,
  };
}

/** The CSINode a record holds. A body that is not one gives an empty one, never an error: one odd object must not take the list down. */
export function csiNodeObject(host: HostRecord): CSINodeObject {
  return toCSINode(host.record.body);
}
