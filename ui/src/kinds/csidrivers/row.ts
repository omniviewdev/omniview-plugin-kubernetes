import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { csiDriverObject } from './object';

/** What the list holds of one CSIDriver. A field the object does not hold is undefined. */
export type CSIDriverRow = KindRow & {
  readonly attach: boolean | undefined;
  readonly podInfo: boolean | undefined;
  readonly storageCapacity: boolean | undefined;
  readonly republish: boolean | undefined;
  readonly fsGroup: string | undefined;
  readonly modes: readonly string[] | undefined;
  /** How many audiences the driver asks a ServiceAccount token for. */
  readonly tokenRequests: number;
};

export const { row: csiDriverRow, rows: csiDriverRows, searchText: csiDriverSearchText, record: csiDriverRecord } = rowModel(
  (host): CSIDriverRow => {
    const driver = csiDriverObject(host);
    return {
      ...identityOf(host, driver, false),
      attach: driver.attachRequired,
      podInfo: driver.podInfoOnMount,
      storageCapacity: driver.storageCapacity,
      republish: driver.requiresRepublish,
      fsGroup: driver.fsGroupPolicy,
      modes: driver.modes.length === 0 ? undefined : driver.modes,
      tokenRequests: driver.audiences.length,
    };
  },
  (row) => [row.name, row.fsGroup, ...(row.modes ?? [])],
  true,
);
