import type { KindRow } from '../definition';
import { identityOf, rowModel } from '../rows';

import { priorityClassObject } from './object';

/** What the list holds of one PriorityClass. A field the object does not hold is undefined. */
export type PriorityClassRow = KindRow & {
  /** `value`: kubectl's VALUE. */
  readonly value: number | undefined;
  /** `globalDefault`: kubectl's GLOBAL-DEFAULT. False when the object states none (the API omits it when false). */
  readonly globalDefault: boolean | undefined;
  /** `preemptionPolicy`: kubectl's PREEMPTIONPOLICY (`PreemptLowerPriority` or `Never`). */
  readonly preemptionPolicy: string | undefined;
};

// The PriorityClasses' rows: one per record object, computed once (`../rows.ts`). A PriorityClass lives in no namespace, so its row has none, and it has no state word.
export const {
  row: priorityClassRow,
  rows: priorityClassRows,
  searchText: priorityClassSearchText,
  record: priorityClassRecord,
} = rowModel(
  (host): PriorityClassRow => {
    const priorityClass = priorityClassObject(host);
    return {
      ...identityOf(host, priorityClass, false),
      value: priorityClass.value,
      globalDefault: priorityClass.globalDefault,
      preemptionPolicy: priorityClass.preemptionPolicy === '' ? undefined : priorityClass.preemptionPolicy,
    };
  },
  (row) => [row.name, row.value?.toString(), row.preemptionPolicy],
  true,
);
