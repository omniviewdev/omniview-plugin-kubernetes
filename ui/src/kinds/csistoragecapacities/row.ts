import type { KindRow } from '../definition';
import { quantityOf } from '../quantity';
import { identityOf, rowModel } from '../rows';

import { csiStorageCapacityObject } from './object';

/** What the list holds of one CSIStorageCapacity. A field the object does not hold is undefined. */
export type CSIStorageCapacityRow = KindRow & {
  readonly storageClass: string | undefined;
  /** Bytes. Undefined is not zero: the driver did not say. */
  readonly capacity: number | undefined;
};

export const {
  row: csiStorageCapacityRow,
  rows: csiStorageCapacityRows,
  searchText: csiStorageCapacitySearchText,
  record: csiStorageCapacityRecord,
} = rowModel(
  (host): CSIStorageCapacityRow => {
    const capacity = csiStorageCapacityObject(host);
    return {
      ...identityOf(host, capacity, false),
      storageClass: capacity.storageClassName,
      capacity: quantityOf(capacity.capacity),
    };
  },
  (row) => [row.name, row.namespace, row.storageClass],
  true,
);
