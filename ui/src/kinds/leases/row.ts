import type { KindRow } from '../definition';
import { timeOf } from '../fields';
import { identityOf, rowModel } from '../rows';

import { leaseObject } from './object';

/** What the list holds of one Lease. A field the object does not hold is undefined. */
export type LeaseRow = KindRow & {
  readonly holder: string | undefined;
  readonly duration: number | undefined;
  readonly transitions: number | undefined;
  readonly renewedAt: number | undefined;
  readonly acquiredAt: number | undefined;
};

export const { row: leaseRow, rows: leaseRows, searchText: leaseSearchText, record: leaseRecord } = rowModel(
  (host): LeaseRow => {
    const lease = leaseObject(host);
    return {
      ...identityOf(host, lease, false),
      holder: lease.holder,
      duration: lease.duration,
      transitions: lease.transitions,
      renewedAt: timeOf(lease.renewTime),
      acquiredAt: timeOf(lease.acquireTime),
    };
  },
  (row) => [row.name, row.namespace, row.holder],
  true,
);
