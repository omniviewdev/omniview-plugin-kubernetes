import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { csiNodeObject } from './object';

/** What the list holds of one CSINode. A field the object does not hold is undefined. */
export type CSINodeRow = KindRow & {
  /** kubectl's DRIVERS. */
  readonly drivers: number | undefined;
  readonly driverNames: readonly string[] | undefined;
  /** The drivers that state what the node takes of them. */
  readonly allocatable: number | undefined;
  readonly topology: readonly string[] | undefined;
};

export const { row: csiNodeRow, rows: csiNodeRows, searchText: csiNodeSearchText, record: csiNodeRecord } = rowModel(
  (host): CSINodeRow => {
    const node = csiNodeObject(host);
    const { drivers } = node;
    const names = drivers?.flatMap(({ name }) => (name === undefined ? [] : [name])) ?? [];
    const keys = [...new Set(drivers?.flatMap(({ topologyKeys }) => topologyKeys) ?? [])];
    return {
      ...identityOf(host, node, false),
      drivers: drivers?.length,
      driverNames: names.length === 0 ? undefined : names,
      allocatable: drivers?.filter(({ allocatable }) => allocatable).length,
      topology: keys.length === 0 ? undefined : keys,
    };
  },
  (row) => [row.name, ...(row.driverNames ?? [])],
  true,
);
