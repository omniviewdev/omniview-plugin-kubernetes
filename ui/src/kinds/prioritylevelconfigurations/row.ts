import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { priorityLevelConfigurationObject } from './object';

/** What the list holds of one PriorityLevelConfiguration. A field the object does not hold is undefined. */
export type PriorityLevelConfigurationRow = KindRow & {
  readonly type: string | undefined;
  /** kubectl's NOMINALCONCURRENCYSHARES, which it prints for a Limited level. */
  readonly shares: number | undefined;
  readonly exemptShares: number | undefined;
  readonly lendable: number | undefined;
  readonly borrowing: number | undefined;
  readonly limitResponse: string | undefined;
  readonly queues: number | undefined;
  readonly handSize: number | undefined;
  readonly queueLength: number | undefined;
};

export const {
  row: priorityLevelConfigurationRow,
  rows: priorityLevelConfigurationRows,
  searchText: priorityLevelConfigurationSearchText,
  record: priorityLevelConfigurationRecord,
} = rowModel(
  (host): PriorityLevelConfigurationRow => {
    const level = priorityLevelConfigurationObject(host);
    const { limited, exempt } = level;
    return {
      ...identityOf(host, level, false),
      type: level.type,
      shares: limited?.shares,
      exemptShares: exempt?.shares,
      lendable: limited?.lendable ?? exempt?.lendable,
      borrowing: limited?.borrowing,
      limitResponse: limited?.limitResponse,
      queues: limited?.queues,
      handSize: limited?.handSize,
      queueLength: limited?.queueLength,
    };
  },
  (row) => [row.name, row.type, row.limitResponse],
  true,
);
